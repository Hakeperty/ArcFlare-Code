// Strata and Basalt as engines: ArcFlare picks the model and the context, they run it.
//
// Both are installed by the user from their own project (MIT), speak the OpenAI API, and serve one model on ArcFlare's
// own port, so the chat, the agent and the harnesses need no change. What they accept differs from llama.cpp:
//   Strata (github.com/Niko1221/Strata) runs .gguf and .strata files of the model families it knows. Its own command
//     starts and stops a server in the background. ArcFlare's start is saved as the preset "ArcFlare", so that a stop
//     ends that one and never a model that the user started in Strata.
//   Basalt (github.com/jesdga95/basalt) runs .basalt files, on NVIDIA Blackwell cards only. It is a program that stays.

const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const engine = require("./engine");
const { cmdLine } = require("./harness");

const WIN = process.platform === "win32";
const FLOOR = 8192;

const ENGINES = {
  __proto__: null, // looked up with what the user typed
  strata: { name: "Strata", files: /\.(gguf|strata)$/i, takes: ".gguf and .strata", exe: WIN ? ["strata.exe", "strata.cmd"] : ["strata"],
    env: "ARCFLARE_STRATA", setting: "strataPath", url: "https://github.com/Niko1221/Strata", needs: "NVIDIA, AMD, Intel Arc or Apple silicon" },
  basalt: { name: "Basalt", files: /\.basalt$/i, takes: ".basalt", exe: WIN ? ["basalt.exe"] : ["basalt"],
    env: "ARCFLARE_BASALT", setting: "basaltPath", url: "https://github.com/jesdga95/basalt", needs: "an NVIDIA Blackwell card (RTX 50 series, DGX Spark, RTX Spark)" },
};

/** The program: at the path that was set (the file, or its folder) and nowhere else, or on PATH when none was. */
function find(kind, cfg = {}) {
  const e = ENGINES[kind];
  const set = cfg[e.setting] || process.env[e.env];
  if (set) {
    const p = path.resolve(set);
    const tries = [p, ...e.exe.flatMap((x) => [path.join(p, x), path.join(p, "bin", x)])];
    return tries.find((t) => fs.existsSync(t) && fs.statSync(t).isFile()) || null;
  }
  for (const exe of e.exe) {
    const r = spawnSync(WIN ? "where" : "which", [exe], { encoding: "utf8", windowsHide: true });
    const first = r.status === 0 && r.stdout.split(/\r?\n/)[0].trim();
    if (first && fs.existsSync(first)) return first;
  }
  return null;
}

/** Runs the command to its end, with what it says in server.log. Not spawnSync: a first start can download for minutes. */
function finish(exe, args) {
  return new Promise((resolve) => {
    fs.mkdirSync(engine.HOME, { recursive: true });
    const out = fs.openSync(engine.LOG_FILE, "a");
    fs.writeSync(out, `\n=== ${new Date().toISOString()} ${exe} ${args.join(" ")}\n`);
    const child = spawn(...cmdLine(exe, args), { stdio: ["ignore", out, out], windowsHide: true, shell: WIN });
    const done = (code) => { try { fs.closeSync(out); } catch { /* closed already */ } resolve(code); };
    child.once("error", () => done(-1));
    child.once("exit", (code) => done(code));
  });
}

async function startStrata(exe, model, ctx, port) {
  const code = await finish(exe, ["launch", "--model-path", model.file, "--context", String(ctx), "--port", String(port),
    "--access", "local", "--no-api-key", "--save-preset", "ArcFlare", "--no-tui", "--yes"]);
  if (code !== 0) return { error: `strata launch ended with ${code}` };
  engine.writeRun({ engine: "strata", port, exe, stopArgs: ["launch", "--stop", "--preset", "ArcFlare"], log: engine.LOG_FILE, started: Date.now() });
  const served = await engine.listServed(port);
  if (!served.length) { engine.stop(); return { error: `Strata says it started, but nothing answers on port ${port}` }; }
  return { servedId: served[0] };
}

async function startBasalt(exe, model, ctx, port, pollMs = 500) {
  const config = path.join(engine.HOME, "basalt.json");
  fs.mkdirSync(engine.HOME, { recursive: true });
  fs.writeFileSync(config, JSON.stringify({
    version: 2, models: [{ model: model.file, alias: model.id, "max-context": ctx }], server: { host: "127.0.0.1", port },
  }, null, 2));
  const { child, info } = await engine.launch(exe, ["serve", "--config", config], { port });
  // `basalt` starts its Python server as a child: a stop has to end both.
  engine.writeRun({ ...info, engine: "basalt", group: true });
  let code = null;
  child.once("exit", (c) => { code = c ?? -1; });
  for (const t0 = Date.now(); Date.now() - t0 < 900000;) {
    if (code !== null) { engine.stop(); return { error: `basalt ended with ${code}`, refused: code === 78 }; }
    const h = await engine.get(port, "/health", 4000);
    if (h && h.loaded === true) return { servedId: model.id };
    await new Promise((r) => setTimeout(r, pollMs));
  }
  engine.stop();
  return { error: "the model did not load in 15 minutes" };
}

/** Same contract as serve.prepareModel. The caller has seen to it that the port is free. */
async function prepareModel(kind, cfg, model, ctx, port, opts = {}) {
  const e = ENGINES[kind];
  const onProgress = opts.onProgress || (() => {});
  const fail = (error, log = "") => { onProgress({ stage: "failed", error, log }); return { port, servedId: model.id, ctx, failed: true, error, log }; };
  if (!e.files.test(model.file)) return fail(`${e.name} runs ${e.takes} files, and ${path.basename(model.file)} is not one. arcflare engine llamacpp switches back`);
  const exe = find(kind, cfg);
  if (!exe) return fail(`${e.name} isn't installed. Get it from ${e.url}, or say where it is: arcflare engine ${kind} --path <path>`);
  for (let tryCtx = ctx, attempt = 0; ; attempt++) {
    onProgress({ stage: "loading", ctx: tryCtx, attempt, model: model.id });
    const r = await (kind === "strata" ? startStrata(exe, model, tryCtx, port) : startBasalt(exe, model, tryCtx, port, opts.pollMs));
    if (!r.error) {
      engine.writeRun({ ...engine.readRun(), file: model.file, servedId: r.servedId });
      onProgress({ stage: "loaded", ctx: tryCtx, reducedFrom: tryCtx < ctx ? ctx : null });
      return { port, servedId: r.servedId, ctx: tryCtx };
    }
    // 78 is Basalt's way to say that the settings do not fit this machine. Strata fits a model by itself.
    if (!r.refused || tryCtx <= FLOOR) return { ...fail(r.error, engine.tailLog(12)), ctx: tryCtx };
    tryCtx = Math.max(FLOOR, Math.floor(tryCtx / 2 / 1024) * 1024);
    onProgress({ stage: "retry", reason: "context", ctx: tryCtx });
  }
}

/** The engine that a file needs when it is not one for llama.cpp, or null. */
const neededFor = (file) => (/\.basalt$/i.test(file) ? "basalt" : /\.strata$/i.test(file) ? "strata" : null);

module.exports = { ENGINES, find, prepareModel, neededFor };
