#!/usr/bin/env node
"use strict";
// A whole real call with the real voice (arcflare phone call setup first): a pretend phone and person, a pretend model.
// Somebody else talks in the background all the time. The person says hello into the first line, listens, asks for a long story, interrupts it, asks something else and says goodbye.
//   node scripts/livecall-e2e.js
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFileSync } = require("child_process");
const { LiveCalls, worker } = require("../lib/hub/livecall");
const { fakePhone, connect } = require("../test/_livecall-phone");

const LONG = "Sure. " + ["one", "two", "three", "four", "five", "six"].map((n) => `This is sentence number ${n}, and it keeps going for quite a while.`).join(" ");
const LINES = ["Yes, tell me everything about it.", "Stop. Which version is it?", "Okay, thank you, bye bye.", "Hello?", "I went to the market yesterday and bought some apples, and then the bus was late again, so we walked home together."];
const MAKE = `
import sys, types, numpy as np
sys.path.insert(0, sys.argv[1]); import livecall, json
s = livecall.Speech(sys.argv[2], 4)
with livecall.wave.open(sys.argv[2] + "/sherpa-onnx-pocket-tts-int8-2026-01-26/test_wavs/bria.wav") as w:      # the person: more of that voice, so not quite the one that answers
    s.ref.reference_audio = np.frombuffer(w.readframes(w.getframerate() * 10), np.int16).reshape(-1, w.getnchannels())[:, 0].astype(np.float32) / 32768
for i, line in enumerate(sys.argv[4:]):
    b = []; s.say(line, lambda p: b.append(p) or True)
    a = np.frombuffer(b"".join(b), np.int16).astype(np.float32); t = np.arange(0, len(a), 1.5)
    np.interp(t, np.arange(len(a)), a).astype(np.int16).tofile(sys.argv[3] + "/%d.pcm" % i)
`;
const later = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-e2e-")), w = worker();
  execFileSync(w.cmd, ["-c", MAKE, path.join(__dirname, "..", "lib", "hub"), w.config.models, dir, ...LINES], { stdio: ["ignore", "ignore", "pipe"] });
  const lines = LINES.map((_, i) => fs.readFileSync(path.join(dir, i + ".pcm")));
  const asked = [], pictures = [];
  const brain = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => { b += d; }).on("end", async () => {
      b = JSON.parse(b);
      const say = b.messages.at(-1).content, seen = Array.isArray(say) && (say[0].image_url || say[0].video_url).url.split(",")[1];
      if (/colour/.test(say[1]?.text)) return res.end("data: " + JSON.stringify({ choices: [{ delta: { content: "Red." } }] }) + "\n\n");
      if (seen) pictures.push(Buffer.from(seen, "base64").toString());
      const last = (seen ? say[1].text : say).toLowerCase();
      if (b.max_tokens > 1) asked.push(b.messages);
      for (const word of (/bye/.test(last) ? "Okay, goodbye. [hang up]" : /^stop\W*$/.test(last) ? "Okay." : /version/.test(last) ? "It is version 1.13.1, and one test fails." : LONG).split(" ")) {
        res.write("data: " + JSON.stringify({ choices: [{ delta: { content: word + " " } }] }) + "\n\n");
        await later(10);
      }
      res.end("data: [DONE]\n\n");
    });
  });
  const server = http.createServer();
  for (const s of [brain, server]) await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const phone = fakePhone();
  const live = new LiveCalls({ dir, urls: () => [`ws://127.0.0.1:${server.address().port}`], worker, brain: async () => ({ brain: `http://127.0.0.1:${brain.address().port}/v1` }), fetchImpl: phone.fetchImpl });
  server.on("upgrade", (q, s, h) => live.upgrade(q, s, h));
  live.register("dev1", { token: phone.token, key: phone.key.toString("base64") });

  const t0 = Date.now(), next = phone.nextPush();
  const { id } = await live.start({ say: "Hi, the desktop release is ready. Do you have a minute?", context: "The release is waiting." });
  const push = await next;
  console.log(`it rings after ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  // The phone: plays what arrives in real time, and sends its microphone every 20 ms. Its network stands still for 0.5 s every 2 s.
  let queued = 0, last = Date.now(), lastSound = 0, flushed = 0, gaps = 0;
  const held = [];
  const net = setInterval(() => { if (Date.now() % 2000 > 500) for (const m of held.splice(0)) arrive(...m); }, 5);
  const now = () => { const t = Date.now(); queued = Math.max(0, queued - (t - last) * 48); last = t; if (queued > 0) lastSound = t; return t; };
  const c = connect(push.urls[0], phone.key, (...m) => held.push(m));
  function arrive(type, data) {
    now();
    if (type === "a") { if (!queued && Date.now() - lastSound < 400 && !flushed) gaps++; queued += data.length; lastSound = Date.now(); }
    if (type === "f") { queued = 0; flushed ||= Date.now(); }
  }
  await c.open;
  c.say("ringing");
  c.say("answer");
  let mic = Buffer.alloc(0), at = Date.now(), b = 0, talked = false;
  const tick = setInterval(() => {
    now();
    for (; at < Date.now(); at += 20) { const f = Buffer.alloc(640); mic.copy(f, 0, 0, 640); mic = mic.subarray(640); if (talked) for (let i = 0; i < 640; i += 2, b = (b + 2) % lines[4].length) f.writeInt16LE(Math.max(-32768, Math.min(32767, f.readInt16LE(i) + (lines[4].readInt16LE(b) * 0.1 | 0))), i); if (c.ws.readyState === 1) c.send("a", f); }
  }, 10);
  const quiet = async () => { await later(500); while (Date.now() - lastSound < 2200) await later(20); };
  const say = async (i) => { const from = Date.now(); mic = lines[i]; while (mic.length) await later(5); return { from, to: Date.now() }; };
  const answer = async (since) => { while (lastSound < since + 50) await later(5); return ((Date.now() - since) / 1000).toFixed(2); };

  await later(700);
  await say(3);
  await quiet();
  flushed = 0;
  let s = await say(0);
  talked = true;
  console.log(`first answer ${await answer(s.to)} s after they stopped talking`);
  await later(4000);
  assert.ok(c.got.some((m) => m.video || m.t === "video"), "the model can see");
  c.send("v", "a mug");
  flushed = 0;
  s = await say(1);
  const stop = (flushed - s.from) / 1000;
  console.log(`quiet ${stop.toFixed(2)} s after they began to interrupt`);
  console.log(`second answer ${await answer(s.to)} s after they stopped talking`);
  await quiet();
  await say(2);
  let r; do r = await live.wait(id, r ? r.version : -1, 20_000); while (!r.done);
  clearInterval(tick);
  clearInterval(net);
  console.log(`${gaps} gaps in the voice`);
  for (const t of r.turns) console.log(`  ${t.who}: ${t.text}`);
  console.log(`  ${r.status}: ${r.why}`);
  const said = r.turns.filter((t) => t.who === "agent").map((t) => t.text).join(" ");
  assert.deepStrictEqual([r.status, r.why], ["ended", "the talk was finished"]);
  assert.ok(said.startsWith("Hi, the desktop release is ready. Do you have a minute?"), "a hello does not cut the first line");
  assert.ok(!/market|apples|bus|walked/i.test(JSON.stringify(r.turns)), "somebody in the background is not heard");
  assert.ok(pictures.length && pictures.every((p) => p === "a mug"), "the model gets what the camera shows");
  assert.ok(flushed && stop < 1.6, "it stops when it is interrupted");
  assert.ok(/1\.13\.1/.test(said) && !said.includes("number six"), "only what was said out loud is in the transcript");
  assert.ok(asked.length >= 3 && !JSON.stringify(asked[1]).includes("number six"), "the model is told only what was said out loud");
  console.log("ok");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
