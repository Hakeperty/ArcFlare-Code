"use strict";
// Real calls (lib/hub/livecall.js): who can ring, who can take a call, and what happens at each way it can end.
// The voice is a stand-in here; scripts/livecall-e2e.js makes a whole call with the real one.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawnSync } = require("child_process");
const crypto = require("crypto");
const { LiveCalls, facts, hkdf } = require("../lib/hub/livecall");
const { CallBox } = require("../lib/hub/calls");
const { fakePhone, connect } = require("./_livecall-phone");

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "af-live-"));
const later = (ms) => new Promise((r) => setTimeout(r, ms));

// Says "r" at once; when picked up says one turn and some sound; echoes the sound it gets; "h" when it hears "bye".
const VOICE = `
const out = (t, d) => { const h = Buffer.alloc(5); h.write(t, 0, "latin1"); d = Buffer.from(d); h.writeUInt32BE(d.length, 1); process.stdout.write(Buffer.concat([h, d])); };
let b = Buffer.alloc(0), cfg;
process.stdin.on("data", (d) => { b = Buffer.concat([b, d]);
  while (b.length >= 5 && b.length >= 5 + b.readUInt32BE(1)) { const t = String.fromCharCode(b[0]), n = b.readUInt32BE(1), m = b.subarray(5, 5 + n); b = b.subarray(5 + n);
    if (t === "c") { cfg = JSON.parse(m); if (cfg.say === "busy") return out("h", JSON.stringify({ why: "the model is busy or not running" })); if (cfg.say === "crash") { console.error("no such model"); process.exit(3); } out("r", ""); out("v", ""); }
    if (t === "v") out("a", "picture:" + m);
    if (t === "g") { out("t", JSON.stringify({ who: "agent", text: cfg.say + "|" + cfg.context + "|" + cfg.brain + (cfg.facts || "") })); out("s", JSON.stringify("Still there?")); out("a", "hello!"); }
    if (t === "a") { if (m.toString() === "bye!") out("h", JSON.stringify({ why: "the talk was finished" })); else { out("f", ""); out("a", m); } } } });`;

async function setup(t, o = {}) {
  const phone = fakePhone(), d = dir(), file = path.join(d, "voice.js");
  fs.writeFileSync(file, VOICE);
  const server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `ws://127.0.0.1:${server.address().port}`;
  const live = new LiveCalls({ dir: d, urls: () => [base], worker: () => ({ cmd: process.execPath, args: [file], config: {} }), brain: async () => ({ brain: "B" }), fetchImpl: phone.fetchImpl, lostMs: 300, ...o });
  server.on("upgrade", (q, s, h) => live.upgrade(q, s, h));
  t.after(() => { live.close(); server.close(); });
  live.register("dev1", { token: phone.token, key: phone.key.toString("base64") });
  const ring = async (x = {}) => { const push = phone.nextPush(); const { id } = await live.start({ say: "Hi.", context: "why", ...x }); return { id, push: await push }; };
  const ended = async (id) => { let c; do c = await live.wait(id, c ? c.version : -1, 5000); while (!c.done); return c; };
  return { phone, live, d, base, ring, ended };
}

test("a call: the wake-up rings the phone, it answers, sound goes both ways, and the talk is kept", async (t) => {
  const { phone, live, d, ring, ended } = await setup(t);
  const { id, push } = await ring({ from: "Qwen" });
  assert.deepStrictEqual([push.id, push.from, push.kind], [id, "Qwen", "check"]);
  const heard = [];
  const c = connect(push.urls[0], phone.key, (type, data) => heard.push(type + (type === "j" ? "" : data)));
  await c.open;
  c.say("ringing");
  c.send("v", "too early!");
  c.send("a", "too early!");
  c.say("answer");
  c.send("a", "abcd");
  while (!heard.includes("aabcd")) await later(10);
  assert.deepStrictEqual(heard.filter((x) => x !== "j"), ["ahello!", "f", "aabcd"], "nothing of the phone's sound is used before it answers");
  assert.deepStrictEqual(c.got[0], { t: "ok", answered: false, video: c.got[0].video });
  await assert.rejects(live.start({ say: "again" }), /already in a call/);
  assert.ok(c.got.some((m) => m.video || m.t === "video"), "the phone may offer its camera");
  c.send("v", "JPEG");
  while (!heard.includes("apicture:JPEG")) await later(10);
  c.send("a", "bye!");
  const r = await ended(id);
  assert.deepStrictEqual([r.status, r.why, r.turns], ["ended", "the talk was finished", [{ who: "agent", text: "Hi.|why|B" }, { who: "agent", text: "Still there?" }]], "also what it was saying when the call ended");
  await c.closed;
  assert.deepStrictEqual(c.got.at(-1), { t: "end", why: "the talk was finished" });
  assert.deepStrictEqual(new CallBox({ dir: path.join(d, "calls") }).history().map((h) => [h.id, h.status, h.from]), [[id, "ended", "Qwen"]], "it is in the list of calls");
});

test("a stranger's first bytes in the same packet as the request close that connection, not the hub", async (t) => {
  const { phone, base, ring } = await setup(t);
  const { push } = await ring();
  const s = require("net").connect(new URL(base).port, "127.0.0.1");
  const gone = new Promise((r) => s.on("close", r));
  s.on("error", () => {}).resume();
  s.write(Buffer.concat([Buffer.from(`GET ${new URL(push.urls[0]).pathname} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: eA==\r\n\r\n`),
    Buffer.from([0x82, 0x83, 0, 0, 0, 0, 1, 2, 3])]));   // three bytes, where a phone sends sixteen
  await gone;
  const c = connect(push.urls[0], phone.key);
  await c.open;
  c.say("ringing");
  while (!c.got.length) await later(10);
  assert.deepStrictEqual(c.got[0], { t: "ok", answered: false, video: c.got[0].video }, "the phone still gets in");
});

test("only a phone with the key gets in: another key, a replayed connection, a wrong call id and plain requests do not", async (t) => {
  const { phone, live, base, ring } = await setup(t);
  const { push } = await ring();
  const wrong = connect(push.urls[0], crypto.randomBytes(32));
  await wrong.open; wrong.say("answer"); await wrong.closed;
  const other = connect(`${base}/api/live/${"0".repeat(16)}`, phone.key);
  await other.closed;
  // Everything a real phone sent, sent again.
  const sent = [], c = connect(push.urls[0], phone.key), send = c.ws.send.bind(c.ws);
  c.ws.send = (b) => { sent.push(Buffer.from(b)); send(b); };
  await c.open; c.say("ringing"); c.say("answer");
  while (live.call.status !== "talking") await later(10);
  const again = new WebSocket(push.urls[0]);
  const closed = new Promise((r) => again.addEventListener("close", r));
  again.addEventListener("error", () => {});
  again.addEventListener("message", () => { for (const b of sent) again.send(b); }, { once: true });
  await closed;
  assert.strictEqual(live.call.status, "talking", "the real call goes on");
  assert.strictEqual(c.ws.readyState, WebSocket.OPEN);
});

test("decline, hang up, no answer and a lost connection each end the call with their reason", async (t) => {
  const { phone, ring, ended } = await setup(t, { ringMs: 400 });
  const take = async (...says) => { const { id, push } = await ring(); const c = connect(push.urls[0], phone.key); await c.open; for (const s of says) c.say(s); return { id, c, push }; };
  let x = await take("ringing", "decline");
  assert.deepStrictEqual([(await ended(x.id)).status], ["declined"]);
  x = await take("answer", "end");
  assert.strictEqual((await ended(x.id)).why, "the user hung up");
  x = await take("ringing");
  assert.deepStrictEqual([(await ended(x.id)).why], ["no answer"]);
  const { id } = await ring();
  assert.match((await ended(id)).why, /not reached/);
  // Changing networks: it may come back and go on; if it does not, the call ends.
  x = await take("answer");
  while (!x.c.got.length) await later(10);
  x.c.ws.close(); await x.c.closed;
  const back = connect(x.push.urls[0], phone.key);
  await back.open; back.say("ringing");
  while (!back.got.length) await later(10);
  assert.deepStrictEqual(back.got[0], { t: "ok", answered: true, video: true });
  await later(400);
  assert.strictEqual(back.ws.readyState, WebSocket.OPEN, "it is not cut off after it came back");
  back.ws.close();
  assert.strictEqual((await ended(x.id)).why, "the connection to the phone was lost");
});

test("a phone that lost the line gets the voice it missed, and can call again at once", async (t) => {
  const { phone, live, ring } = await setup(t, { lostMs: 5000 });
  const { push } = await ring();
  const heard = [], on = (type, data) => { if (type !== "j") heard.push(type + data); };
  const c = connect(push.urls[0], phone.key, on);
  await c.open; c.say("answer");
  while (!heard.length) await later(10);
  assert.deepStrictEqual(heard, ["ahello!"]);
  c.ws.close(); await c.closed;
  while (live.call.sockets.size) await later(10);
  live._fromWorker(live.call, "a", Buffer.from("old"));
  live._fromWorker(live.call, "f", Buffer.alloc(0));
  live._fromWorker(live.call, "a", Buffer.from("missed"));
  const back = connect(push.urls[0], phone.key, on);
  await back.open; back.send("j", JSON.stringify({ t: "answer", got: 1 }));
  while (!heard.includes("amissed")) await later(10);
  assert.deepStrictEqual(heard, ["ahello!", "f", "amissed"]);
  assert.throws(() => live.dial("dev1"), /already in a call/);
  back.ws.close(); await back.closed;
  while (live.call.sockets.size) await later(10);
  const id = live.call.id;
  live.dial("dev1");
  assert.notStrictEqual(live.call.id, id);
});

test("what call-about.txt says goes to the model in every call, and the talk says who called", async (t) => {
  const { live, phone, d, ring, ended } = await setup(t);
  fs.writeFileSync(path.join(d, "call-about.txt"), "You take tasks." + "x".repeat(9000));
  for (const dialed of [false, true]) {
    const url = dialed ? (live.dial("dev1"), live._where(live.call)[0]) : (await ring()).push.urls[0], id = live.call.id;
    const c = connect(url, phone.key);
    await c.open;
    c.say("answer");
    while (!live.calls.get(id).turns.length) await later(10);
    c.say("end");
    assert.match((await ended(id)).turns[0].text, /B\n\nYou take tasks\.x{5985}$/);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(d, "calls", id, "transcript.json"), "utf8")).dialed, dialed);
  }
});

test("the person calls the computer: no wake-up, the phone may answer before the model is there, and then it is told", async (t) => {
  const { phone, live, ended } = await setup(t);
  assert.throws(() => live.dial("stranger"), /Switch on/);
  const { data } = live.dial("dev1");
  const b = Buffer.from(data, "base64"), d = crypto.createDecipheriv("aes-256-gcm", hkdf(phone.key, Buffer.alloc(0), "arcflare push"), b.subarray(0, 12));
  d.setAuthTag(b.subarray(-16));
  const { urls, id } = JSON.parse(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]));
  let sound = "";
  const c = connect(urls[0], phone.key, (type, x) => { if (type === "a") sound += x; });
  await c.open;
  c.say("answer");
  while (!sound.includes("hello!")) await later(10);
  assert.ok(c.got.some((m) => m.t === "up"));
  assert.strictEqual(phone.pushes.length, 0);
  assert.throws(() => live.dial("dev1"), /already in a call/);
  c.say("end");
  const r = await ended(id);
  assert.match(r.turns[0].text, /What can I do for you/);
});

test("what a call may know: the day, this version and the newest ones, also when GitHub does not answer", async () => {
  const now = new Date("2027-01-01T20:00:00Z");
  const ok = await facts({ now, fetchImpl: async (u) => ({ ok: true, json: async () => ({ tag_name: u.includes("Code") ? "v9.9.9" : "v8.8.8", published_at: "2026-12-31T10:00:00Z", body: "## New\n- **Calls** [x](http://y)" }) }) });
  assert.match(ok, /1 January 2027[\s\S]*9\.9\.9[\s\S]*Calls x[\s\S]*This computer runs \d+\.\d+[\s\S]*8\.8\.8/);
  assert.match(await facts({ now, zone: "Atlantic/Cape_Verde", fetchImpl: async () => { throw new Error("offline"); } }), /19:00 where they are[\s\S]*could not look up/);
});

test("the model asks for a web search in the middle of an answer and goes on with what was found", { skip: spawnSync("python3", ["-V"]).status !== 0 }, () => {
  const r = spawnSync("python3", ["-B", "-c", `
import sys, types, threading, queue, json
sys.modules["numpy"] = types.ModuleType("numpy"); sys.path.insert(0, sys.argv[1])
import livecall
c = livecall.Call.__new__(livecall.Call)
c.found = queue.Queue()
class Wire:
    def send(self, kind, data=b""):
        assert (kind, data) == ("q", "weather Praia")
        c.found.put({"words": "older", "text": "no"}); c.found.put({"words": data, "text": "Sunny."})
c.wire = Wire()
c.ask = lambda found=None: iter([found]) if found else iter(["[sea", "rch: weather", " Praia] ignored"])
assert "".join(c.think()) == "One moment, I'll look that up.\\nSunny."
c.ask = lambda found=None: iter(["Bye. ", "[hang", " up]"])
assert "".join(c.think()) == "Bye. [hang up]"
c.ask = lambda found=None: iter(["Hm. [search: weather Praia] x"])
assert "".join(c.think()) == "Hm. \\nHm. \\nHm.  I could not find it."      # two searches at most, and no command read out loud
c.ask = lambda found=None: iter(["[search: weather"])
assert "".join(c.think()) == ""
`, path.join(__dirname, "..", "lib", "hub")], { encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
});

test("in a loud place, the voice waits longer before it stops, and less again when they speak", { skip: spawnSync("python3", ["-V"]).status !== 0 }, () => {
  const r = spawnSync("python3", ["-B", "-c", `
import sys, types
sys.modules["numpy"] = types.ModuleType("numpy"); sys.path.insert(0, sys.argv[1])
import livecall
from types import SimpleNamespace as N
c = livecall.Call.__new__(livecall.Call)
c.sure, text = c.SURE, [""]
c.wire, c.talk = N(send=lambda *a: None), []
c.sp = N(hear=lambda samples: (text[0], None))
c.pl = N(nod=lambda t: False, pause=lambda: None, new_turn=lambda: (1, []), paused=True)
c.speak = lambda *a: None
c.ask = lambda **k: iter([])
for _ in range(9): c.heard(None)
assert c.sure == c.SUREST and c.pl.paused is False
text[0] = "What time is it?"
c.heard(None)
assert c.sure == c.SUREST - 4
for _ in range(20): c.heard(None)
assert c.sure == c.SURE
`, path.join(__dirname, "..", "lib", "hub")], { encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
});

test("two recognisers hear each sentence, and the model gets both versions when they differ", { skip: spawnSync("python3", ["-V"]).status !== 0 }, () => {
  const r = spawnSync("python3", ["-B", "-c", `
import sys, types, json
sys.modules["numpy"] = types.ModuleType("numpy"); sys.path.insert(0, sys.argv[1])
import livecall
from types import SimpleNamespace as N
def ear(text): return N(create_stream=lambda: N(accept_waveform=lambda *a: None, result=N(text=text)), decode_stream=lambda s: None)
def hear(a, b):
    s = livecall.Speech.__new__(livecall.Speech)
    s.asr, s.asr2 = ear(a), None if b is None else ear(b)
    return s.hear(None)
assert hear("Ask QN4.", "Ask Quinn four.") == ("Ask Qwen4.", "Ask Quinn four.")
assert hear("Yes, do it", "yes do it.") == ("Yes, do it", None), "the same words"
assert hear("", "I think that is the way it is.") == ("", None), "the second one alone is not believed: it hears words in noise"
assert hear("Yes.", "") == ("Yes.", ""), "a program that acts on a yes can tell that only one heard it"
assert hear("Hello.", None) == ("Hello.", None), "set up before there were two"
c = livecall.Call.__new__(livecall.Call)
sent = []
c.wire, c.talk, c.cfg, c.seen = N(send=lambda *a: sent.append(a)), [], {"brain": "http://x", "say": "Hi."}, []
c.note("agent", "Hi."); c.note("user", "Keep the text.", "Keep the tests.")
assert sent[1] == ("t", {"who": "user", "text": "Keep the text.", "also": "Keep the tests."}), sent
def asked(r, timeout): raise KeyError(json.loads(r.data)["messages"][-1]["content"])
livecall.urllib.request.urlopen = asked
try: list(c.ask())
except KeyError as e: assert e.args[0] == "Keep the text. (or: Keep the tests.)", e
else: assert False
`, path.join(__dirname, "..", "lib", "hub")], { encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
});

test("the phone does not ring while the model is busy", async (t) => {
  const { phone, live, ended } = await setup(t);
  const { id } = await live.start({ say: "busy" });
  const r = await ended(id);
  assert.deepStrictEqual([r.status, r.why, phone.pushes.length], ["failed", "the model is busy or not running", 0]);
});

test("it does not ring when muted, without a phone, for a phone that is no longer paired, or when the voice fails", async (t) => {
  const { live, phone, ended } = await setup(t, { allows: () => ({ ring: false, why: "the user muted calls" }), paired: (d) => d !== "gone" });
  await assert.rejects(live.start({ say: "x" }), /muted/);
  const { id } = await live.start({ say: "crash", kind: "emergency" });
  const r = await ended(id);
  assert.deepStrictEqual([r.status, r.why, phone.pushes.length], ["failed", "the voice stopped: no such model", 0]);
  live.forget("dev1");
  live.register("gone", { token: phone.token, key: phone.key.toString("base64") });
  await assert.rejects(live.start({ say: "x", kind: "emergency" }), /No phone takes calls/);
  assert.throws(() => live.register("dev1", { token: phone.token, key: "c2hvcnQ=" }), /32 bytes/);
});

test("a phone that removed the app is forgotten, and the call says that it could not be sent", async (t) => {
  const { live, ended, phone } = await setup(t);
  live.register("dev1", { token: "an-old-token-that-is-gone", key: phone.key.toString("base64") });
  const { id } = await live.start({ say: "x" });
  assert.match((await ended(id)).why, /could not be sent/);
  assert.deepStrictEqual(live.phones(), {});
});

test("the voice is sent ahead of time, and what the phone dropped is said again after a noise", { skip: spawnSync("python3", ["-V"]).status !== 0 }, () => {
  const r = spawnSync("python3", ["-B", "-c", `
import sys, types, time
sys.modules["numpy"] = types.ModuleType("numpy"); sys.path.insert(0, sys.argv[1])
import livecall
got = []
class Wire:
    def send(self, kind, data=b""): got.append((kind, data))
ms = lambda: sum(len(d) for k, d in got if k == "a") / 48
livecall.Player.AHEAD = 1.0
p = livecall.Player(Wire())
p.put(0, "one", bytes(48000)); p.put(0, "two", bytes(48000))
p.paused = False
time.sleep(0.3)
assert 1000 <= ms() <= 1700, ms()
before = ms()
p.pause()
left = sum(len(x[1]) for x in p.q) / 48
assert p.nod("Yeah, okay.") and p.nod("No.") and not p.nod("Stop."), "the first line goes on"
p.turn = 1
assert not p.nod("Stop.") and not p.nod("You are cut off")
p.turn = 0
assert before + left > 2500 and p.spoken == ["one"], (before, left, p.spoken)
p.paused = False
end = time.monotonic() + 10
while p.busy() and time.monotonic() < end: time.sleep(0.02)
assert abs(ms() - before - left) < 1, (ms(), before, left)
assert not p.nod("Yes."), "the voice was silent: that is an answer"
o = livecall.Player.__new__(livecall.Player)       # without its thread: the last sound was played, and nobody noted that yet
o.wire, o.lock, o.q, o.spoken, o.turn, o.sent = Wire(), livecall.threading.Lock(), [], [], 0, [(time.monotonic() - 0.01, "done", b"")]
n = len(got); assert not o.nod("Yes."), "nothing is left to talk over"
del got[n:]
p.put(0, "Is it clear?", bytes(48000)); assert not p.nod("Yes."), "it answers the question"
p.q.clear()
g = livecall.Gate()
assert [g.step(i, 0.01) for i in range(5)] == [None, None, None, 0, 1], "all is heard until the person spoke"
g.last = [0.12, 0.12]; g.learn()
assert [g.step(i, 0.01) for i in range(30)][14:] == [None] * 16, "others in the background are not"
assert [g.step(i, 0.1 if i == 3 else 0.01) for i in range(20)][3:] == list(range(13)) + [None] * 4, "the person is, with what is around it"
assert list(livecall.sentences(["Well, I do not know, Harry. It is 1.2, ", "I think."])) == ["Well, I do not know, Harry.", "It is 1.2, I think."]
assert p.new_turn() == (1, ["one", "two"]) and [k for k, _ in got if k != "a"] == ["s", "f", "s"], got
`, path.join(__dirname, "..", "lib", "hub")], { encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
});
