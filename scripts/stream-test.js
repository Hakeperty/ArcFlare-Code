#!/usr/bin/env node
// Is a mixture-of-experts model that is too big for the GPU faster with streaming? Loads it both ways and times each.
//   node scripts/stream-test.js <model>
// Streaming goes first: what the disk cache then still holds helps the other way, so a win is not the cache's.
// It changes no setting, and stops the server when it is done.
const fs = require("fs");
const serve = require("../lib/serve");
const models = require("../lib/models");
const engine = require("../lib/engine");
const fit = require("../lib/fit");

let stopped = false; // the server that was running: not for a mistyped name

async function main() {
  const name = process.argv[2];
  const model = name && models.resolve(models.discover({ meta: true }), name);
  if (!model) throw new Error(name ? `no model here matches ${name} (see: arcflare ls)` : "usage: node scripts/stream-test.js <model>");
  const cfg = { ...serve.loadConfig(), stream: "on" };
  if (serve.engineKind(cfg) !== "llamacpp") throw new Error("this only works with llama.cpp as the engine");
  stopped = true;
  await serve.planningBudget(cfg); // stops the server, so that its memory counts as free
  const can = serve.streaming(cfg, model);
  if (can === "old") throw new Error("this llama.cpp is too old to stream: arcflare engine install");
  if (can === "no") throw new Error(`${model.id} is not a mixture-of-experts model that is too big for the GPU, so nothing changes for it`);

  console.log(`${model.id}, ${(model.size / 1e9).toFixed(1)} GB. This loads it twice and can take many minutes.\n`);
  const rate = {};
  for (const stream of ["on", "off"]) {
    const from = fs.existsSync(engine.LOG_FILE) ? fs.statSync(engine.LOG_FILE).size : 0;
    const t0 = Date.now();
    const r = await serve.loadModel({ ...cfg, stream }, model);
    const how = `streaming ${stream}`.padEnd(14);
    if (r.failed || (stream === "on" && !r.streamed)) { console.log(`${how} did not load${r.error ? `: ${r.error}` : ""}`); continue; }
    const load = Date.now() - t0;
    const row = await fit.measure({ port: r.port, id: r.servedId, quick: true, probes: false });
    rate[stream] = row.gen.tokPerSec;
    console.log(`${how} answers ${fit.fmtRate(row.gen.tokPerSec)}, prompts ${fit.fmtRate(row.prefill && row.prefill.tokPerSec)}, loaded in ${fit.fmtDuration(load)}, context ${r.ctx}`);
    // What llama.cpp chose, for a report.
    const log = fs.readFileSync(engine.LOG_FILE).subarray(from).toString("utf8");
    if (stream === "on") for (const l of new Set(log.split("\n").filter((l) => /same as:|direct I\/O/.test(l)))) console.log(`  ${l.trim()}`);
  }
  if (rate.on && rate.off) console.log(`\nAnswers with streaming are ${(rate.on / rate.off).toFixed(2)} times as fast as without.`);
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => { if (stopped) engine.stop(); });
