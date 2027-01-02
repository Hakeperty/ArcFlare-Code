"""The voice of a real phone call (lib/hub/livecall.js starts one per call): hears, thinks and talks until one side hangs up.

  the phone's microphone -> Silero VAD -> Parakeet -> the local model (OpenAI API, streamed) -> Pocket TTS -> the phone

Speech runs on the processor; only the model behind "brain" uses the graphics card. It stops talking as soon as the
person speaks, and the model is told only the sentences that were said out loud.

stdin and stdout carry messages: one byte of type, four bytes of length (big endian), the data.
  in:  c config (JSON, first), g the person picked up, a their voice (16 kHz, 16-bit mono),
       v what their camera shows now (JPEG), or nothing: the camera is off,
       q what the web says (JSON {words, text})
  out: r ready (the first line is made), a speech (24 kHz, 16-bit mono, sent a second ahead), f drop what is not played yet,
       s a sentence begins (JSON text), t a turn (JSON {who, text}), l a line for the log (JSON text),
       v the model can see, q search the web (JSON text), h hang up (JSON {why})
"""
import base64
import json
import queue
import os
import re
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import wave
import zlib

import numpy as np

MIC, OUT = 16000, 24000     # what the recogniser wants, what the voice makes
QUIET_S = 45
NODS = set("a ah alright aha cool fine good great hello hey hi hm hmm huh i mhm mm mmm nice oh ok okay right see sure uh uhhuh um yeah yep yes you".split())
HANG = "[hang up]"
RULES = """You are on a phone call with the owner of this computer. %s called %s. Everything you write is read out loud.
Talk like a person on the phone: one to three short sentences, no lists, no markdown, no symbols, no emojis. Ask one thing at a time.
Their words come from speech recognition and can be wrong, above all names: if something important is unclear, ask. When you hear a name that you do not know, say which one you think they mean, and ask.
Behind their words, (or: ...) is how a second recogniser heard the same sentence. Take what makes more sense, or the best parts of both, and answer that without a word about it. Ask when the two mean different things and neither is clearly right.
Answer general questions from what you know. About ArcFlare, this computer and the owner's work you know only what is written below: if it is not there, say that you do not know.
Search only for what changes, such as news, weather, prices and results, or when they ask you to look something up. Never search for what stays the same, such as capitals, science or history, and never for ArcFlare, its next version or the owner's tasks: the web does not know them.
To search, write only [search: a few words] and nothing else, for example [search: weather Oslo]. Leave the year out unless they said one. You then get what was found. You can do nothing else on the computer: never claim that you did something, or offer it, except what the text below says that you can do after the call.
While they have their camera on, you see what it shows with their words.
A spoken yes is never an approval for spending money or for deleting. Say that they have to confirm it with a tap. For anything else, go by what is written below about a yes; do not ask for a tap by yourself.
When the talk is finished, or they say goodbye or ask you to end the call, say only a short goodbye and end with """ + HANG


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def rms(a):
    return float(np.sqrt(np.mean(a * a)))


def red():
    """A red picture (PNG), to find out whether the model can see."""
    def part(kind, d):
        return struct.pack(">I", len(d)) + kind + d + struct.pack(">I", zlib.crc32(kind + d))
    return (b"\x89PNG\r\n\x1a\n" + part(b"IHDR", struct.pack(">IIBBBBB", 224, 224, 8, 2, 0, 0, 0))
            + part(b"IDAT", zlib.compress((b"\0" + b"\xff\0\0" * 224) * 224)) + part(b"IEND", b""))


def film(pictures):
    """One picture a second as a short video (MP4), which a model follows better than single pictures. None without ffmpeg."""
    try:
        with tempfile.TemporaryDirectory() as d:
            for i, p in enumerate(pictures):
                with open(os.path.join(d, "%d.jpg" % i), "wb") as f:
                    f.write(p)
            subprocess.run(["ffmpeg", "-loglevel", "error", "-framerate", "1", "-i", "%d.jpg", "-vf", "scale=360:-2", "-pix_fmt", "yuv420p", "o.mp4"],
                           cwd=d, check=True, timeout=5, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
            with open(os.path.join(d, "o.mp4"), "rb") as f:
                return f.read()
    except (OSError, subprocess.SubprocessError) as e:
        log("no video:", e)


def sentences(pieces):
    """Cuts streamed text into what is said in one go: a sentence, or at a comma when it gets very long: a piece that
    ends in a comma sounds cut off. A dot inside a number or a version ends nothing."""
    buf = ""
    for p in pieces:
        buf += p
        while True:
            m = re.search(r"[.!?][\"')]*\s+|\n+|(?<=.{120})[,;:]\s+", buf)
            if not m:
                break
            s, buf = buf[:m.end()].strip(), buf[m.end():]
            if s:
                yield s
    if buf.strip():
        yield buf.strip()


class Wire:
    def __init__(self):
        self.i, self.o, self.lock = sys.stdin.buffer, sys.stdout.buffer, threading.Lock()
        sys.stdout = sys.stderr     # a library that prints must not land between the messages

    def send(self, kind, data=b""):
        if not isinstance(data, bytes):
            data = json.dumps(data).encode()
        with self.lock:
            self.o.write(kind.encode() + struct.pack(">I", len(data)) + data)
            self.o.flush()

    def read(self):
        h = self.i.read(5)
        if len(h) < 5:
            return None, b""
        return chr(h[0]), self.i.read(struct.unpack(">I", h[1:])[0])


def plain(text):
    return re.findall(r"\w+", text.lower().replace("'", ""))


class Speech:
    def __init__(self, models, threads):
        import sherpa_onnx as so
        p = os.path.join(models, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8", "")
        q = os.path.join(models, "sherpa-onnx-pocket-tts-int8-2026-01-26", "")
        self.asr = so.OfflineRecognizer.from_transducer(p + "encoder.int8.onnx", p + "decoder.int8.onnx", p + "joiner.int8.onnx",
                                                        p + "tokens.txt", num_threads=threads, model_type="nemo_transducer",
                                                        # Our own names, which it does not know. Tried with made speech, two thirds of it in noise: 24 of 30 names
                                                        # right instead of 15, and none heard where there was none. At 4.0 "the ark" became "the Arc".
                                                        decoding_method="modified_beam_search", hotwords_file=os.path.join(os.path.dirname(os.path.abspath(__file__)), "call-names.txt"),
                                                        hotwords_score=3.0, modeling_unit="bpe", bpe_vocab=p + "bpe.vocab")
        # A second recogniser hears the same words, at the same time. Where they differ, the model takes what makes sense.
        c = os.path.join(models, "sherpa-onnx-nemo-canary-180m-flash-en-es-de-fr-int8", "")
        self.asr2 = so.OfflineRecognizer.from_nemo_canary(encoder=c + "encoder.int8.onnx", decoder=c + "decoder.int8.onnx", tokens=c + "tokens.txt",
                                                          num_threads=2, src_lang="en", tgt_lang="en") if os.path.exists(c + "tokens.txt") else None     # set up before 1.17.0
        self.tts = so.OfflineTts(so.OfflineTtsConfig(model=so.OfflineTtsModelConfig(num_threads=threads, pocket=so.OfflineTtsPocketModelConfig(
            lm_flow=q + "lm_flow.int8.onnx", lm_main=q + "lm_main.int8.onnx", encoder=q + "encoder.onnx", decoder=q + "decoder.int8.onnx",
            text_conditioner=q + "text_conditioner.onnx", vocab_json=q + "vocab.json", token_scores_json=q + "token_scores.json"))))
        v = so.VadModelConfig()
        v.silero_vad.model = os.path.join(models, "silero_vad.onnx")
        v.silero_vad.threshold = 0.5
        v.silero_vad.min_silence_duration = 0.8     # a pause this long ends their turn
        v.silero_vad.min_speech_duration = 0.1      # short, so that "stop" counts; a noise without words is ignored later
        v.silero_vad.max_speech_duration = 30
        v.sample_rate = MIC
        self.vad = so.VoiceActivityDetector(v, buffer_size_in_seconds=60)
        with wave.open(q + "test_wavs/bria.wav") as w:     # the voice to speak with: one second of it. With ten, the first word of 29 in 132 lines came out wrong, with one of 3
            w.setpos(w.getframerate() * 6 // 100)       # the piece that was tried
            a = np.frombuffer(w.readframes(w.getframerate()), np.int16).reshape(-1, w.getnchannels())[:, 0]
            self.ref = so.GenerationConfig()
            self.ref.reference_audio, self.ref.reference_sample_rate, self.ref.num_steps = a.astype(np.float32) / 32768, w.getframerate(), 2

    def hear(self, samples):
        """What they said, and how the second recogniser heard it when that differs ("" for nothing), or None."""
        def by(asr):
            s = asr.create_stream()
            s.accept_waveform(MIC, samples)
            asr.decode_stream(s)
            return s.result.text.strip()
        other = [None]
        t = threading.Thread(target=lambda: other.__setitem__(0, by(self.asr2)), daemon=True) if self.asr2 else None
        if t:
            t.start()
        text = re.sub(r"\bQN(?=\d|\b)", "Qwen", by(self.asr))      # how it writes Qwen, also with the name as a hint
        if t:
            t.join()
        if not re.search(r"\w", text):
            return text, None       # the second one hears sentences in plain noise
        return text, other[0] if other[0] is not None and plain(other[0]) != plain(text) else None

    def say(self, text, out):
        """Calls out(pcm) for each piece while the line is still being made; out returns False to stop."""
        # No lock: an interrupted line can take seconds to stop, and lines made at the same time come out whole (tried).
        self.tts.generate(text, self.ref, lambda a, _: 1 if out((np.clip(a, -1, 1) * 32767).astype(np.int16).tobytes()) else 0)


class Player:
    """Sends speech in 20 ms steps, three seconds ahead of time, so that an uneven network does not make it choppy. The phone
    drops what it has not played when it gets "f", and the part it dropped is kept here."""
    STEP = OUT // 50 * 2
    AHEAD = 3.0
    FIRST = 0.3     # this much sound must be ready before it starts, or starts again after a gap

    def __init__(self, wire):
        self.wire, self.lock = wire, threading.Lock()
        self.q, self.sent, self.spoken, self.paused, self.turn = [], [], [], True, 0
        self.at = time.monotonic()      # when the phone has played all it got
        threading.Thread(target=self._run, daemon=True).start()

    def put(self, turn, text, pcm):
        with self.lock:
            if turn != self.turn:
                return False
            if self.q and self.q[-1][0] == text:
                self.q[-1][1] += pcm
            else:
                self.q.append([text, bytearray(pcm), time.monotonic()])
            return True

    def _played(self, now):
        while self.sent and self.sent[0][0] <= now:
            text = self.sent.pop(0)[1]
            if not self.spoken or self.spoken[-1] != text:
                self.spoken.append(text)
                self.wire.send("s", text)      # so that it is kept when they hang up before the next turn

    def _flush(self):
        now = time.monotonic()
        self._played(now)
        for _, text, pcm in reversed(self.sent):
            if self.q and self.q[0][0] == text:
                self.q[0][1][:0] = pcm
            else:
                self.q.insert(0, [text, bytearray(pcm), 0])
        self.sent, self.at = [], min(self.at, now)
        self.wire.send("f")

    def pause(self):
        with self.lock:
            if not self.paused:
                self.paused = True
                self._flush()

    def new_turn(self):
        """Forgets what is not said yet. Returns the new turn's number and the sentences that were at least begun."""
        with self.lock:
            self._played(time.monotonic())
            if self.sent:
                self._flush()
            said, self.spoken, self.q, self.paused = self.spoken, [], [], False
            self.turn += 1
            return self.turn, said

    def busy(self):
        with self.lock:
            return bool(self.q) or self.at > time.monotonic()

    def nod(self, text):
        """True for an "okay" while the voice still talks: nothing to stop for, unless it answers the question just asked."""
        with self.lock:
            self._played(time.monotonic())
            left = list(dict.fromkeys([x[1] for x in self.sent] + [x[0] for x in self.q]))
        if not left or len(left) == 1 and left[0].endswith("?"):
            return False
        words = re.findall(r"[a-z]+", text.lower())
        return set(words) <= NODS or self.turn == 0 and len(words) < 3 and not {"stop", "wait", "bye"} & set(words)     # the "Hello?" as they pick up, often misheard

    def _run(self):
        while True:
            with self.lock:
                now = time.monotonic()
                self._played(now)
                # Starting from silence: wait for enough sound, or for a short line until it had the time to be made.
                ready = self.at > now or self.q and (len(self.q[0][1]) >= self.FIRST * OUT * 2 or len(self.q) > 1 or now - self.q[0][2] > self.FIRST)
                while ready and self.q and not self.paused and self.at - now < self.AHEAD:
                    text, pcm, _ = self.q[0]
                    out = bytes(pcm[:self.STEP])
                    del pcm[:self.STEP]
                    if not pcm:
                        self.q.pop(0)
                    self.sent.append((max(self.at, now), text, out))
                    self.at = max(self.at, now) + len(out) / 2 / OUT
                    self.wire.send("a", out)
            time.sleep(0.02)


class Gate:
    """Silences people in the background: what is much quieter than the person on the phone was so far. It opens 0.1 s
    before a loud enough moment and closes 0.3 s after it, so that the soft ends of words stay."""
    SHARE = 0.2     # shortcut: loudness only, tell voices apart by their sound if somebody as loud as the person disturbs
    BEFORE, AFTER = 3, 10       # in steps of 32 ms

    def __init__(self):
        self.level, self.wait, self.left, self.last = 0.0, [], 0, [0.0, 0.0]

    def learn(self):
        """The last steps were speech. The softer one of two counts, so that a bang does not."""
        self.level = max(self.level, 0.8 * min(self.last))

    def step(self, block, loudness):
        """Takes one step and gives back the one from 0.1 s ago, or None for silence."""
        self.level *= 0.9995    # halves in 45 s: somebody who talks softer later is heard again
        self.last = [self.last[1], loudness]
        self.wait.append(block)
        self.left = self.BEFORE + self.AFTER if loudness >= self.level * self.SHARE else self.left - 1
        if len(self.wait) <= self.BEFORE:
            return None
        block = self.wait.pop(0)
        return block if self.left > 0 else None


class Call:
    SURE, SUREST = 18, 54       # steps of 32 ms with speech before the voice stops: the first in a quiet place, the other in a loud one

    def __init__(self, wire, cfg):
        self.wire, self.cfg, self.talk = wire, cfg, []
        self.sp, self.pl = Speech(cfg["models"], cfg.get("threads") or 4), Player(wire)
        self.gate, self.sure = Gate(), self.SURE
        self.seen, self.clips = [], True       # (when, JPEG) of the last seconds; clips: the model takes video too
        self.found = queue.Queue()

    def ask(self, warm=False, look=None, found=None):
        """The model's answer as it is written. warm: only reads the instructions in, so that the first answer comes fast.
        look: (words, picture) to ask about instead of the talk. found: what a web search gave for their last words."""
        about = self.cfg.get("context")
        msgs = [{"role": "system", "content": RULES % (("They", "you") if self.cfg.get("dialed") else ("You", "them"))
                 + "\n\n" + self.cfg.get("facts", "") + ("\n\nWhat this call is about:\n" + about if about else "")},
                {"role": "user", "content": "(They picked up the phone.)"}]
        for t in self.talk + ([{"who": "agent", "text": self.cfg["say"]}] if warm else []):
            role, said = "assistant" if t["who"] == "agent" else "user", t["text"] + (" (or: %s)" % t["also"] if t.get("also") else "")
            if msgs[-1]["role"] == role:
                msgs[-1]["content"] += " " + said
            else:
                msgs.append({"role": role, "content": said})
        if found:
            msgs[-1]["content"] += "\n\n(You searched the web. Answer from this in one to three short sentences, or say that it is not there.)\n" + found
        clip = None
        if look:
            msgs[1:] = [{"role": "user", "content": self.picture(*look, "png")}]
        elif not warm:      # only with their last words: older pictures would fill the model's memory
            seen = self.camera()
            clip = len(seen) > 2 and self.clips and film(seen)
            if clip:
                msgs[-1]["content"] = [{"type": "video_url", "video_url": {"url": "data:video/mp4;base64," + base64.b64encode(clip).decode()}},
                                       {"type": "text", "text": "(The video is what their camera showed in the last seconds. It ends now.) " + msgs[-1]["content"]}]
            elif seen:
                msgs[-1]["content"] = self.picture("(The picture is what their camera shows now.) " + msgs[-1]["content"], seen[-1], "jpeg")
        body = {"messages": msgs, "stream": True, "max_tokens": 1 if warm else 300, "temperature": 0.6, "chat_template_kwargs": {"enable_thinking": False}}
        if self.cfg.get("model"):
            body["model"] = self.cfg["model"]
        r = urllib.request.Request(self.cfg["brain"] + "/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
        try:
            f = urllib.request.urlopen(r, timeout=30)
        except urllib.error.HTTPError:
            if not clip:
                raise
            self.clips = False      # this server takes pictures only
            yield from self.ask(found=found)
            return
        with f:
            for line in f:
                if line.startswith(b"data: {"):
                    c = (json.loads(line[6:]).get("choices") or [{}])[0]
                    t = (c.get("delta") or {}).get("content")
                    if t:
                        yield t

    def think(self):
        """The model's answer, with at most two searches in between when it asks for them."""
        found, said = None, False
        for more in (True, True, False):
            buf, words = "", None
            for p in self.ask(found=found):
                buf += p
                if "[" in buf:
                    if "]" not in buf:
                        continue
                    m = re.search(r"\[search:?\s*([^\]]+)\]", buf, re.I)
                    if m:       # never read out loud
                        words, buf = m[1].strip()[:200], buf[:m.start()]
                        break
                said = said or bool(buf.strip())
                yield buf
                buf = ""
            said = said or bool(buf.strip())
            yield re.sub(r"\[search[^\]]*$", "", buf, flags=re.I)     # one that was cut off
            if not words:
                return
            if not more:
                yield " I could not find it."
                return
            yield "\n" if said else "One moment, I'll look that up.\n"     # the line end has it said before the search
            said = True
            found = self.look_up(words)

    def look_up(self, words):
        self.wire.send("q", words)
        end = time.monotonic() + 12
        while True:
            try:
                r = self.found.get(timeout=max(0.01, end - time.monotonic()))
            except queue.Empty:
                return "The search took too long."
            if r["words"] == words:     # not the late answer to an older one
                return r["text"]

    @staticmethod
    def picture(words, data, kind):
        return [{"type": "image_url", "image_url": {"url": "data:image/%s;base64,%s" % (kind, base64.b64encode(data).decode())}}, {"type": "text", "text": words}]

    def camera(self):
        """The pictures of the last seconds. The phone sends one a second while something moves, and one in three seconds otherwise."""
        now = time.monotonic()
        return [p for at, p in list(self.seen) if now - at < 4.5]

    def can_see(self):
        """Tells the phone to offer its camera when the model names the colour of a picture. Some servers take a picture and drop it."""
        try:
            if "red" in "".join(self.ask(look=("What colour is this picture? Answer with one word.", red()))).lower():
                self.wire.send("v")
        except Exception as e:
            log("the model cannot see:", e)

    def warm(self):
        """False when the model is at work for somebody else, or not there: then the phone must not ring."""
        try:
            list(self.ask(warm=True))
            return True
        except Exception as e:
            log("the model did not answer:", e)
            return False

    def note(self, who, text, also=None):
        self.talk.append({"who": who, "text": text, **({} if also is None else {"also": also})})
        self.wire.send("t", self.talk[-1])

    def speak(self, turn, pieces):
        """Says the sentences one by one, for as long as this turn lasts."""
        bye = False
        try:
            for s in sentences(pieces):
                bye = bye or HANG in s
                s = re.sub(r"[*_#`]", "", s.replace(HANG, "")).strip()
                if re.search(r"\w", s):
                    self.sp.say(s, lambda pcm: self.pl.put(turn, s, pcm))
                if turn != self.pl.turn:
                    return
        except Exception as e:      # the model is down: say so; the person's words are kept with the call
            log("the model did not answer:", e)
            s = "Sorry, I can't think right now, but I wrote down what you said."
            self.sp.say(s, lambda pcm: self.pl.put(turn, s, pcm))
        while bye and turn == self.pl.turn:
            if not self.pl.busy():
                time.sleep(0.8)     # the last word is still on its way to the phone
                if turn == self.pl.turn:
                    self.hang("the talk was finished")
                return
            time.sleep(0.05)

    def hang(self, why):
        for s in self.pl.new_turn()[1]:
            self.note("agent", s)
        self.wire.send("h", {"why": why})

    def heard(self, samples):
        text, also = self.sp.hear(samples)
        if not re.search(r"\w", text) or self.pl.nod(text):
            self.wire.send("l", "a noise or a short word, the voice goes on")
            self.pl.paused = False      # where it stopped
            self.sure = min(self.SUREST, self.sure + 12)    # people talk around them: wait longer before stopping the next time
            return
        self.wire.send("l", "they said something and stopped 0.9 s ago")
        self.sure = max(self.SURE, self.sure - 4)
        self.pl.pause()
        turn, said = self.pl.new_turn()
        for s in said:
            self.note("agent", s)
        self.note("user", text, also)
        threading.Thread(target=self.speak, args=(turn, self.think()), daemon=True).start()

    def run(self):
        if not self.warm():
            return self.wire.send("h", {"why": "the model is busy or not running"})
        self.speak(0, iter([self.cfg["say"]]))      # made before it rings, said when they pick up
        self.wire.send("r")
        threading.Thread(target=self.can_see, daemon=True).start()
        up, buf, quiet, loud = False, b"", 0, 0
        while True:
            kind, d = self.wire.read()
            if kind is None:
                return
            if kind == "g" and not up:
                up, quiet, self.pl.paused = True, time.monotonic(), False
            if kind == "v":
                if bool(d) != bool(self.seen):
                    self.wire.send("l", "the camera is on" if d else "the camera is off")
                self.seen = self.seen[-3:] + [(time.monotonic(), d)] if d else []
            if kind == "q":
                self.found.put(json.loads(d))
            if kind != "a" or not up:
                continue
            buf += d
            while len(buf) >= 1024:
                a = np.frombuffer(buf[:1024], np.int16).astype(np.float32) / 32768
                buf = buf[1024:]
                a = self.gate.step(a, rms(a))
                self.sp.vad.accept_waveform(np.zeros(512, np.float32) if a is None else a)
                if self.sp.vad.is_speech_detected():
                    quiet, loud = time.monotonic(), loud + 1
                    self.gate.learn()
                    if loud > self.sure:
                        self.pl.pause()     # they speak: be quiet. What is shorter is decided in heard(), by the words
                else:
                    loud = 0
                while not self.sp.vad.empty():
                    a = np.array(self.sp.vad.front.samples, dtype=np.float32)
                    self.sp.vad.pop()
                    self.heard(a)
            if time.monotonic() - max(quiet, self.pl.at) > QUIET_S:
                quiet = float("inf")
                self.hang("nobody said anything for a while")


if __name__ == "__main__":
    wire = Wire()
    _, first = wire.read()
    Call(wire, json.loads(first)).run()
