"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { createSpeech } = require("../lib/hub/speech");

const pool = () => ({ stops: 0, runner() { return () => {}; }, stopAll() { this.stops++; } });

test("no speech model chosen: the line is left to the phone", async () => {
  const sp = createSpeech({ cfg: {}, getVoice: () => null, gen: { speak: async () => assert.fail("no model, no speech") }, pool: pool(), log() {} });
  assert.strictEqual(await sp.synth("hello", "x.wav"), false);
});

test("a crashed speech worker is stopped and the line is tried once more; a second crash is an error", async () => {
  const logs = [], p = pool();
  let calls = 0;
  const sp = createSpeech({ cfg: {}, getVoice: () => ({ model: "m" }), pool: p, log: (m) => logs.push(m),
    gen: { speak: async () => { if (++calls === 1) throw new Error("HIP error"); } } });
  assert.strictEqual(await sp.synth("hello", "x.wav"), true);
  assert.deepStrictEqual([calls, p.stops, logs.length], [2, 1, 1]);
  const bad = createSpeech({ cfg: {}, getVoice: () => ({ model: "m" }), pool: pool(), log() {}, gen: { speak: async () => { throw new Error("always"); } } });
  await assert.rejects(bad.synth("hello", "x.wav"), /always/);
});

test("speech jobs run one at a time, and the voice's tone and language reach the model", async () => {
  let running = 0, peak = 0;
  const seen = [];
  const gen = { speak: async (cfg, o) => { seen.push(o); running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 20)); running--; } };
  const sp = createSpeech({ cfg: {}, getVoice: () => ({ model: "m", instruct: "soft", lang: "English" }), gen, pool: pool(), log() {} });
  await Promise.all([sp.synth("a", "a.wav"), sp.synth("b", "b.wav"), sp.warm()]);
  assert.strictEqual(peak, 1);
  assert.deepStrictEqual([seen[0].instruct, seen[0].lang], ["soft", "English"]);
});

// lib/gen with Whisper set up on this computer; `over` takes a part of it away.
const whisperGen = (over) => ({ WHISPER: { hf: "openai/whisper-large-v3" }, findPython: () => ({ path: process.execPath }), installed: () => true, weightsPresent: () => true, workerEnv: () => process.env, ...over });

test("without Whisper on this computer nothing is run or downloaded, and the call keeps the phone's own text", async () => {
  for (const missing of [{ findPython: () => null }, { installed: () => false }, { weightsPresent: () => false }]) {
    const p = pool();
    const sp = createSpeech({ cfg: {}, getVoice: () => ({ model: "m" }), gen: whisperGen({ ...missing, speak: async () => assert.fail("nothing was stopped, so nothing is loaded again") }), pool: p, log: assert.fail });
    assert.deepStrictEqual(await sp.transcribe(["a.wav"]), {});
    assert.strictEqual(p.stops, 0, "the voice stays loaded");
  }
});

test("whisper stops the voice worker first and a failure is logged, not hidden", async () => {
  const logs = [], p = pool();
  // node run as "python" on a script that is not whisper's: it exits with an error and prints no result
  const sp = createSpeech({ cfg: {}, getVoice: () => null, gen: whisperGen(), pool: p, log: (m) => logs.push(m), settleMs: 0 });
  await assert.rejects(sp.transcribe(["/no/such/file.wav"]));
  assert.ok(p.stops >= 1);
  assert.match(logs.join("\n"), /whisper failed/);
});

test("a speech model that hangs is stopped, and the lines after it are spoken", async (t) => {
  const fs = require("fs"), os = require("os"), path = require("path");
  const { ResidentPool } = require("../lib/gen/resident");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-hang-"));
  // A stand-in worker: it never answers its first job, and answers every job after a restart.
  const worker = path.join(dir, "worker.js"), hung = path.join(dir, "hung"), log = path.join(dir, "log");
  fs.writeFileSync(worker, `const fs = require("fs");
    console.log('{"event":"ready"}');
    require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
      const { id, spec } = JSON.parse(l);
      if (!spec) return;
      fs.appendFileSync(${JSON.stringify(log)}, spec.text + "\\n");
      if (!fs.existsSync(${JSON.stringify(hung)})) return fs.writeFileSync(${JSON.stringify(hung)}, "");
      console.log(JSON.stringify({ event: "done", job: id }));
    });`);
  const real = new ResidentPool({ worker });
  t.after(() => { real.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const gen = { speak: (cfg, o) => o.runner(process.execPath, { text: o.text }, { signal: o.signal }) };
  const sp = createSpeech({ cfg: {}, getVoice: () => ({ model: "m" }), gen, pool: real, log() {}, warmMs: 1500 });
  const warm = sp.warm();   // hangs
  const gone = new AbortController();
  const late = sp.synth("a line its call gave up on", "a.wav", gone.signal);
  gone.abort();
  const next = sp.synth("the next call", "b.wav");
  const timer = setTimeout(() => {}, 20000);   // the queue's own timers do not keep Node running
  await warm;
  await assert.rejects(late, /gave up/);
  assert.strictEqual(await next, true);
  clearTimeout(timer);
  assert.deepStrictEqual(fs.readFileSync(log, "utf8").trim().split("\n"), ["Hello.", "the next call"], "the abandoned line never reaches the model");
});
