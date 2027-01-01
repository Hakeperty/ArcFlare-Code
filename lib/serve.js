// Loading a model to chat with: settings, memory, context, the server, warmup.
//
// This used to live in bin/arcflare.js, wrapped around spinners and
// process.exit. It is here so anything can drive it — the CLI wraps it in
// spinners, the desktop app in progress bars — and so there is one copy of the
// logic that decides how much context a model gets. Nothing in this file
// prints or exits: progress goes to `onProgress`, failures are thrown or
// returned.

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawnSync } = require("child_process");

const gguf = require("./gguf");
const models = require("./models");
const engine = require("./engine");
const lmstudio = require("./lmstudio");
const packEngine = require("./pack-engine");

const HOME = models.HOME;
const CONFIG = path.join(HOME, "config.json");
const PRESET = path.join(HOME, "models.ini");
const DEFAULT_PORT = 11434; // Ollama's port: existing harness configs just work

// llama-server's stock defaults assume a machine with RAM to spare: an 8192 MiB
// host prompt cache and up to 4 models resident. On a box whose RAM is mostly
// carved out for VRAM that is the biggest avoidable cost, so we set it.
const MEMORY_PROFILES = {
  lean:     { cacheRamMiB: 512,  modelsMax: 1, sleepIdleSeconds: 300 },
  balanced: { cacheRamMiB: 2048, modelsMax: 1, sleepIdleSeconds: 900 },
  max:      { cacheRamMiB: 8192, modelsMax: 4, sleepIdleSeconds: -1 },
};
const DEFAULT_PROFILE = "balanced";

// Physical batch size (llama.cpp -ub). See writePresetFor for the measurements.
// MIN_UBATCH is llama.cpp's own default, and the value we fall back to when a
// model would otherwise not fit — batch is cheap to give up, context is not.
const DEFAULT_UBATCH = 2048;
const MIN_UBATCH = 512;
const UBATCH_SIZES = [512, 1024, 2048, 4096];

// Self-speculative decoding: draft tokens by matching n-grams already seen, no draft model needed.
// Measured on Flint 40B-A2.5B Q6_K (Strix Halo, Vulkan, b12110), rewriting a 6 KB file / free prose:
//   none                     63.0 first, 62.9 repeat      65.5 prose
//   ngram-simple             71.3 (+13%), 76.5 (+22%)     65.6
//   ngram-mod                63.2,        94.9 (+51%)     65.6-67.7
//   ngram-simple,ngram-mod   71.6 (+14%), 91.2 (+45%)     65.1-66.6   <- both: fast at once, faster on repeats
//   ngram-cache              50.7,        32.6            39-43 (slower everywhere)
// ngram-simple drafts from the prompt itself; ngram-mod keeps a table across requests, which is
// what agents produce: they re-emit code they just read.
const SPEC_TYPE = "ngram-simple,ngram-mod";
// ngram-mod only guesses when its table can fill this many tokens in a row. llama.cpp's 48 leaves the end of a repeat,
// and repeats shorter than that, without a guess. Its docs (docs/speculative.md) say to lower it for dense models only.
const DENSE_NGRAM_MIN = 16;

const noop = () => {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --------------------------------------------------------------- settings --

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG, "utf8")); } catch { return {}; }
}
function saveConfig(cfg) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + "\n");
}

/** Is n-gram speculation on? Default yes; `arcflare spec off` turns it off. */
function specFor(cfg) {
  return !(cfg && cfg.spec === "off");
}

/**
 * Is a mixture-of-experts model that is too big for the GPU streamed? Default no; `arcflare stream on` turns it on:
 * we have not measured it, and in llama.cpp's own tests the cache made some models slower.
 */
function streamFor(cfg) {
  return Boolean(cfg && cfg.stream === "on");
}

/**
 * Does this llama-server have --moe-cache-fit (b13435 and newer)? It is asked, not looked up by number: a build of
 * one's own can have any number, and an older one that finds the setting in the preset does not start at all.
 */
function canStream(exe) {
  // In its own folder, where Windows looks for its libraries.
  const r = spawnSync(exe, ["--help"], { encoding: "utf8", cwd: path.dirname(exe), timeout: 25000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return `${r.stdout || ""}${r.stderr || ""}`.includes("--moe-cache-fit");
}

/** "yes", "old" (only a newer llama.cpp can), or "no": is this a mixture-of-experts model that the GPU has no room for? */
function streaming(cfg, model) {
  if (!streamFor(cfg) || !(model.meta && model.meta.expertCount)) return "no";
  const { totalBytes, freeBytes } = deviceMemory(cfg);
  if (totalBytes == null || model.size <= freeBytes - 1.5e9) return "no"; // no GPU, or it fits
  const exe = engine.findServer(cfg.llamaServer, cfg.backend);
  return exe && canStream(exe) ? "yes" : "old";
}

function ubatchFor(cfg) {
  const n = Number(cfg && cfg.ubatch);
  return Number.isFinite(n) && n >= 64 ? Math.floor(n) : DEFAULT_UBATCH;
}

// ------------------------------------------------------------------- vram --

/**
 * Device memory we can actually plan against.
 *
 * llama.cpp's own "N MiB free" is a static heap budget and does not fall when
 * another process loads a model, so we cross-check it against what the OS says
 * is in use. Getting this wrong is the difference between "max context" working
 * and a bare ErrorOutOfDeviceMemory at first request.
 */
function deviceMemory(cfg = {}) {
  const backend = require("./backend");
  const surveyed = backend.survey(path.join(HOME, "backends.json"));
  const active = backend.choose(surveyed, cfg.backend);
  const mem = backend.deviceMemory(active);
  if (mem.freeBytes == null) return { freeBytes: os.freemem(), totalBytes: null, usedBytes: null };
  return mem;
}

function freeDeviceBytes(cfg = {}) {
  return deviceMemory(cfg).freeBytes;
}

/**
 * Free memory to plan a *new* model load against.
 *
 * Our own server may already hold the model we are about to reload, and
 * counting that as unavailable makes ArcFlare pick a tiny context for a model
 * that would comfortably fit. Every caller of this restarts the server anyway,
 * so stop it first and measure the real floor. (The stop is the side effect:
 * callers should know they are about to reload.)
 */
async function planningBudget(cfg = {}) {
  if (usesLmStudio(cfg)) {
    // Same reasoning, other engine: what LM Studio holds is about to be replaced.
    if (lmstudio.stop(cfg)) await sleep(1200);
  }
  const st = await engine.status(cfg.port || DEFAULT_PORT);
  if (st.running) {
    engine.stop();
    await sleep(1200);
  }
  const backend = require("./backend");
  return backend.deviceMemory(
    backend.choose(backend.survey(path.join(HOME, "backends.json")), cfg.backend),
    { fresh: true },
  ).freeBytes || os.freemem();
}

/** The engine setting: "llamacpp" (ArcFlare's own llama-server), "lmstudio", "strata" or "basalt". */
function engineKind(cfg = {}) {
  return cfg.engine === "lmstudio" || packEngine.ENGINES[cfg.engine] ? cfg.engine : "llamacpp";
}
/** Strata or Basalt: "strata", "basalt", or null for the others. */
function packKind(cfg = {}) { return packEngine.ENGINES[cfg.engine] ? cfg.engine : null; }
function usesLmStudio(cfg) { return engineKind(cfg) === "lmstudio"; }

/** The port harnesses should be pointed at for this engine. */
function portFor(cfg = {}) {
  return usesLmStudio(cfg) ? (cfg.lmstudioPort || lmstudio.DEFAULT_PORT) : (cfg.port || DEFAULT_PORT);
}

// ---------------------------------------------------------------- context --

/**
 * The context sizes worth offering for a model, largest first, each marked
 * fits / does not fit against `budget` bytes. `best` is the first that fits.
 * `fmt` formats labels (the CLI passes its own; the default is plain text).
 */
function contextChoices(m, budget, fmt = {}) {
  const tokens = fmt.tokens || ((n) => (n >= 1024 ? `${Math.round(n / 1024)}K` : String(n)));
  const bytes = fmt.bytes || ((n) => `${(n / 1e9).toFixed(1)} GB`);
  const meta = m.meta || {};
  const trained = meta.trainCtx || 32768;
  const perTokF16 = gguf.kvBytesPerToken(meta, "f16");
  const perTokQ8 = gguf.kvBytesPerToken(meta, "q8_0");

  // Leave the weights their room; the rest is available for cache.
  const spare = Math.max(0, budget - m.size - 1.5e9);
  const items = [];

  const add = (ctx, cacheType, tag) => {
    const per = cacheType === "q8_0" ? perTokQ8 : perTokF16;
    const need = per ? per * ctx : null;
    const fits = need == null ? true : need <= spare;
    items.push({
      label: `${tokens(ctx)} tokens`,
      hint: cacheType === "q8_0" ? "q8_0 cache" : "f16 cache",
      note: need ? `~${bytes(need)} KV${fits ? "" : "  (too big)"}` : "",
      value: { ctx, cacheType },
      kvBytes: need,
      disabled: !fits,
      tag,
    });
  };

  // Max context first — it is the headline ask, and it is nearly free: measured
  // at 262144 vs 4096 the cost is about 5% of throughput and 0.7 GB of VRAM.
  //
  // f16 is offered ahead of q8_0 because a quantised KV cache measured *slower*
  // here (55.4 vs 53.0 tok/s) — dequantising it costs more than the bandwidth
  // it saves. q8_0 remains the fallback for when f16 will not fit.
  add(trained, "f16", "max");
  add(trained, "q8_0", "max-q8");
  for (const ctx of [131072, 65536, 32768, 16384]) {
    if (ctx < trained) add(ctx, "f16");
  }
  const usable = items.filter((i) => !i.disabled);
  return { items, best: usable.length ? usable[0].value : { ctx: 16384, cacheType: "f16" } };
}

// ----------------------------------------------------------------- server --

/**
 * Make sure llama-server is up. Throws if there is no engine or it never
 * becomes ready (with the log tail on the error as `.log`).
 * onProgress: { stage: "server-starting", ms }
 */
async function ensureServer(cfg = {}, opts = {}) {
  if (usesLmStudio(cfg)) return lmstudio.ensureServer(cfg, opts);
  const kind = packKind(cfg);
  if (kind) {
    const at = opts.port || cfg.port || DEFAULT_PORT;
    if (!opts.restart && await engine.health(at)) return { port: at, already: true };
    const e = new Error(`${packEngine.ENGINES[kind].name} starts together with a model: arcflare run <model>`);
    e.code = "NEEDS_MODEL";
    throw e;
  }
  const onProgress = opts.onProgress || noop;
  const port = opts.port || cfg.port || DEFAULT_PORT;
  const exe = engine.findServer(cfg.llamaServer, cfg.backend);
  if (!exe) {
    const e = new Error("llama.cpp isn't installed. Run `arcflare engine install` to download it for this machine, " +
      "or `arcflare set-engine <path>` if you already have llama-server");
    e.code = "NO_ENGINE";
    throw e;
  }

  if (!opts.restart && await engine.health(port)) return { port, exe, already: true };
  const unlock = await startLock((ms) => onProgress({ stage: "server-starting", ms }));
  try { return await startServer(cfg, opts, exe, port, onProgress); } finally { unlock(); }
}

/**
 * One command starts a server at a time: two at once would both see a free port, and the one that loses it
 * could be the one that is written down for stop. Returns the function that lets the next one in.
 */
async function startLock(onWait) {
  const file = path.join(HOME, "serve.lock");
  fs.mkdirSync(HOME, { recursive: true });
  for (const t0 = Date.now(); ;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      // Only its own: when starting took so long that the lock expired, it may be another's by now.
      return () => { try { if (fs.readFileSync(file, "utf8") === String(process.pid)) fs.rmSync(file, { force: true }); } catch { /* gone already */ } };
    } catch (e) { if (e.code !== "EEXIST" && !(process.platform === "win32" && e.code === "EPERM")) throw e; } // Windows: it is being deleted
    // Left behind by a command that was killed: its number is nobody's, or since then another program's (starting
    // takes 10 minutes at most). Without a number in it yet, it was made just now.
    let pid = 0, age = 0;
    try { pid = Number(fs.readFileSync(file, "utf8")); age = Date.now() - fs.statSync(file).mtimeMs; } catch { /* gone again */ }
    // shortcut: two that find the same dead lock can both get in, use the system's file locks if that is ever seen
    if (age > (pid ? 660000 : 5000) || (pid && !engine.pidAlive(pid))) { fs.rmSync(file, { force: true }); continue; }
    if (Date.now() - t0 > 600000) throw new Error(`another arcflare command has been starting the server for 10 minutes. If none is running, delete ${file}`);
    onWait(Date.now() - t0);
    await sleep(200);
  }
}

async function startServer(cfg, opts, exe, port, onProgress) {
  const st = await engine.status(port);
  if (st.running && !opts.restart) return { port, exe, already: true };
  if (st.running && opts.restart) { engine.stop(); await sleep(800); }

  // Something else holds the port — usually Ollama itself, since we default to
  // its port. llama-server would fail to bind and we would wait out the whole
  // readiness timeout, so say what is there instead.
  if (!st.running) {
    try { await portMustBeFree(port); } catch (e) {
      // A server that began to answer between the two questions is no other program.
      if (await engine.health(port)) return { port, exe, already: true };
      throw e;
    }
  }

  // Point the router at wherever the models actually are.
  const cacheRoot = process.env.LLAMA_CACHE || cfg.modelsRoot || models.roots()[0];
  const env = {};
  if (cacheRoot) env.LLAMA_CACHE = cacheRoot;

  const profile = MEMORY_PROFILES[cfg.memoryProfile || DEFAULT_PROFILE] ||
    MEMORY_PROFILES[DEFAULT_PROFILE];
  const info = await engine.start({
    exe,
    port,
    preset: fs.existsSync(PRESET) ? PRESET : undefined,
    modelsDir: opts.modelsDir,
    memory: profile,
    extraArgs: opts.extraArgs || [],
    env,
  });

  onProgress({ stage: "server-starting", ms: 0 });
  const ok = await engine.waitReady(port, opts.timeout || 600000, (ms) => {
    onProgress({ stage: "server-starting", ms });
  });
  if (!ok) {
    const e = new Error("llama-server did not come up");
    e.code = "SERVER_DOWN";
    e.log = engine.tailLog(25);
    throw e;
  }
  onProgress({ stage: "server-ready", port });
  return { port, exe, pid: info.pid };
}

/** Throws when another program is on the port, with what to do about it. */
async function portMustBeFree(port, name = "llama-server") {
  const who = await portHolder(port);
  if (!who) return;
  const e = new Error(`port ${port} is already in use by ${who}, so ${name} cannot start on it. Either\n` +
    (who === "Ollama"
      ? "      stop Ollama (quit it from its tray or menu bar icon; on Linux: sudo systemctl stop ollama), or\n"
      : "      stop that program, or\n") +
    `      keep both: set "port": ${port + 1} in ${CONFIG}`);
  e.code = "PORT_IN_USE";
  throw e;
}

/** Who answers on this port, if anyone: "Ollama", "another program", or null. */
function portHolder(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/", timeout: 1500 }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve(/ollama/i.test(body) ? "Ollama" : "another program"));
    });
    // Only a refused connection means the port is free: a program that does not speak HTTP fails here too.
    req.on("error", (e) => resolve(e.code === "ECONNREFUSED" ? null : "another program"));
    req.on("timeout", () => { resolve("another program"); req.destroy(); });
  });
}

/** Match our model id to whatever id the router actually advertises. */
async function servedIdFor(port, model) {
  const served = await engine.listServed(port);
  if (!served.length) return model.id;
  const stem = path.basename(model.file).replace(/\.gguf$/i, "").toLowerCase();
  const base = model.id.split(":")[0];
  const quant = (model.id.split(":")[1] || "").replace(/^ud-/, "");

  for (const cand of [model.id, stem]) {
    const hit = served.find((s) => s.toLowerCase() === cand);
    if (hit) return hit;
  }
  // Score: the base name must match, and the quant must match too — otherwise
  // Q5_K_XL and Q6_K_XL of the same model are indistinguishable.
  let best = null;
  let bestScore = 0;
  for (const s of served) {
    const t = s.toLowerCase();
    let score = 0;
    if (t.includes(base)) score += 2;
    if (quant && t.includes(quant)) score += 3;
    if (stem.includes(t.split("/").pop().split(":")[0])) score += 1;
    if (score > bestScore) { bestScore = score; best = s; }
  }
  return bestScore >= 2 ? best : served[0];
}

// ----------------------------------------------------------------- preset --

/**
 * The router keys a preset section by name, and asking it for a model it has
 * no section for creates a phantom entry that sits in "loading" forever.
 * Naming the section ourselves also gives stable, Ollama-shaped ids.
 */
function presetIdFor(model) {
  return model.id;
}

function writePresetFor(model, ctx, cacheType, ubatch = DEFAULT_UBATCH, spec = true, gpuLayers = 99, stream = false) {
  const opts = {
    model: model.file,
    c: ctx,
    "cache-type-k": cacheType,
    "cache-type-v": cacheType,
    // 99 keeps every layer on the GPU. "auto" is llama.cpp's default, the only value --fit may
    // change (b13368 common/fit.cpp aborts on any layer count set by hand): it then keeps on the
    // GPU what fits and runs the rest, MoE experts first, on the CPU.
    "n-gpu-layers": gpuLayers,
    "flash-attn": "on",
    // One slot. Four parallel slots cost about 7% of generation throughput and
    // buy nothing for a single interactive user.
    "parallel": 1,
    // Physical batch, measured at the full 262144 context people actually run.
    // Short prompts gain a lot and long ones lose, and how much they lose is
    // model-dependent: on a 35B-A3B at Q5, 2048 buys +39% at 1.4k tokens and
    // costs 10.7% at 8k; on the same architecture at Q6, +47% and -25%. Agent
    // turns skew short - a cached session re-prefills only what changed - so
    // the default takes the gain, and `arcflare batch 512` reverses it for
    // long-prompt work. It also costs VRAM, which is why prepareModel gives
    // this up before it gives up context.
    ub: ubatch,
    b: Math.max(2048, ubatch),
    jinja: true,
  };
  if (stream) {
    // llama.cpp keeps the experts in system memory or on the disk, and the ones in use in what is left of the GPU's
    // memory. Each batch brings in the experts it needs, so the best size is another one here: it picks that too.
    opts["moe-cache-fit"] = true;
    if (!ubatch) { delete opts.ub; delete opts.b; }
  }
  if (model.mmproj) opts.mmproj = model.mmproj;
  if (model.mtp) {
    opts["model-draft"] = model.mtp;
    opts["spec-type"] = "draft-mtp";
  } else if (model.meta && model.meta.nextnLayers > 0) {
    // The draft head is inside the model file (<arch>.nextn_predict_layers), so no
    // --model-draft: llama.cpp builds the draft context against the target itself.
    // Measured on Strix Halo, Vulkan, b12110, 300 tokens of code and prose:
    //   Qwen3.8-27B Q6_K (dense)     9.9 t/s without, 20.5 with (57% of drafts accepted)
    //   Qwen3.6-35B-A3B Q5_K_XL      57.5-64.9 with the n-gram default, 77.8-85.9 with this
    // Adding ngram-mod on top changed nothing (19.7-20.6), so it is used alone.
    opts["spec-type"] = "draft-mtp";
  } else if (spec) {
    opts["spec-type"] = SPEC_TYPE;
    if (model.meta && !model.meta.expertCount) opts["spec-ngram-mod-n-min"] = DENSE_NGRAM_MIN;
  }
  const per = {};
  per[presetIdFor(model)] = opts;
  engine.writePreset(PRESET, { "n-gpu-layers": 99, "flash-attn": "on" }, per);
  return presetIdFor(model);
}

/** Force the router to actually load a model, so failures surface here. */
function warmup(port, modelId, timeoutMs = 900000) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      model: modelId,
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 1,
    });
    const req = http.request({
      host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST",
      timeout: timeoutMs,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      let out = "";
      res.on("data", (d) => (out += d));
      res.on("end", () => {
        if (res.statusCode < 400) return resolve({ ok: true });
        let msg = out.slice(0, 300);
        try { msg = JSON.parse(out).error.message; } catch {}
        // The router reports "failed to load"; the reason is in the server log.
        const log = engine.tailLog(60);
        const m = /(ErrorOutOfDeviceMemory|out of device memory|failed to allocate[^\n]*)/i.exec(log);
        resolve({ ok: false, error: m ? `${msg} (${m[1]})` : msg });
      });
    });
    req.on("error", (e) => resolve({ ok: false, error: e.message }));
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, error: "load timed out" }); });
    req.end(body);
  });
}

/**
 * Bring the server up with this model's preset and load it, stepping down if
 * the device cannot take what was asked.
 *
 * Reported free memory is a budget, not a promise — and a model is only truly
 * loadable once it has loaded — so this verifies rather than predicts. A large
 * physical batch also costs VRAM and is worth far less than context, so the
 * first retry shrinks the batch and keeps the context; only then is the
 * context halved. If it still does not fit at the smallest context, the weights
 * themselves are too big for the device: one last try lets llama.cpp put part of
 * the model on the CPU, which is slower but runs.
 *
 * After `arcflare stream on`, a mixture-of-experts model whose weights are too big is streamed instead, when llama.cpp can: its experts stay in
 * system memory or on the disk. If that does not load, it goes on as above.
 *
 * onProgress: {stage:"loading", ctx, attempt} · {stage:"retry", reason:"stream"|"batch"|"context"|"offload", ctx}
 *             {stage:"loaded", ctx, reducedFrom, offloaded, streamed, oldEngine} · {stage:"failed", error, log}
 * Returns { port, servedId, ctx, offloaded?, streamed?, failed?, error?, log? }.
 */
async function prepareModel(cfg, model, ctx, cacheType, opts = {}) {
  // LM Studio picks its own KV cache type and batch; context is the one knob.
  if (usesLmStudio(cfg)) return lmstudio.prepareModel(cfg, model, ctx, opts);
  const kind = packKind(cfg);
  if (kind) {
    const at = cfg.port || DEFAULT_PORT;
    const unlock = await startLock(noop);
    try {
      if (await engine.health(at)) { engine.stop(); await sleep(1200); }
      await portMustBeFree(at, packEngine.ENGINES[kind].name);
      return await packEngine.prepareModel(kind, cfg, model, ctx, at, opts);
    } finally { unlock(); }
  }
  const other = packEngine.neededFor(model.file);
  if (other) {
    const error = `${path.basename(model.file)} needs another engine: arcflare engine ${other}`;
    if (opts.onProgress) { opts.onProgress({ stage: "loading", ctx, attempt: 0, model: model.id }); opts.onProgress({ stage: "failed", error, log: "" }); }
    return { port: cfg.port || DEFAULT_PORT, servedId: model.id, ctx, failed: true, error, log: "" };
  }
  const onProgress = opts.onProgress || noop;
  if (!model.meta) { try { models.loadMeta(model); } catch {} } // the preset reads it for the built-in draft head
  let servedId = presetIdFor(model);
  let tryCtx = ctx;
  let tryUb = ubatchFor(cfg);
  let gpuLayers = 99;
  const can = streaming(cfg, model);
  let stream = can === "yes";
  let port = cfg.port || DEFAULT_PORT;
  const floor = 8192;
  for (let attempt = 0; attempt < 16; attempt++) { // a guard: every retry gives something up
    writePresetFor(model, tryCtx, cacheType, stream && cfg.ubatch == null ? null : tryUb, specFor(cfg), gpuLayers, stream);
    ({ port } = await ensureServer(cfg, { restart: true, onProgress }));
    // Ask the router what it decided to call this file.
    servedId = (await engine.servedIdForFile(port, model.file)) || servedId;
    onProgress({ stage: "loading", ctx: tryCtx, attempt, model: model.id });
    const r = await warmup(port, servedId);
    if (r.ok) {
      const offloaded = gpuLayers !== 99;
      // A server that something else started keeps its own context, whatever was planned here.
      const got = (await engine.servedContext(port, servedId)) || tryCtx;
      onProgress({ stage: "loaded", ctx: got, reducedFrom: got < ctx ? ctx : null, offloaded, streamed: stream, oldEngine: offloaded && can === "old" });
      return { port, servedId, ctx: got, offloaded, streamed: stream };
    }
    if (stream) {
      stream = false;
      onProgress({ stage: "retry", reason: "stream", ctx: tryCtx });
      continue;
    }
    const oom = /out of device memory|outofdevice|failed to load|alloc/i.test(r.error || "");
    if (!oom || (tryCtx <= floor && gpuLayers !== 99)) {
      const log = engine.tailLog(12);
      onProgress({ stage: "failed", error: r.error || "model failed to load", log });
      return { port, servedId, ctx: tryCtx, failed: true, error: r.error || "model failed to load", log };
    }
    if (tryUb > MIN_UBATCH) {
      tryUb = MIN_UBATCH;
      onProgress({ stage: "retry", reason: "batch", ctx: tryCtx });
      continue;
    }
    if (tryCtx <= floor) {
      gpuLayers = "auto";
      onProgress({ stage: "retry", reason: "offload", ctx: tryCtx });
      continue;
    }
    tryCtx = Math.max(floor, Math.floor(tryCtx / 2 / 1024) * 1024);
    onProgress({ stage: "retry", reason: "context", ctx: tryCtx });
  }
  return { port, servedId, ctx: tryCtx, failed: true, error: "could not fit the model" };
}

/**
 * One call for a GUI: plan the context for a model and load it.
 * `ctx` overrides the planned size; otherwise the largest that fits is used.
 */
async function loadModel(cfg, model, opts = {}) {
  if (!model.meta) models.loadMeta(model);
  const budget = await planningBudget(cfg);
  const plan = contextChoices(model, budget);
  const want = opts.ctx ? { ctx: opts.ctx, cacheType: opts.cacheType || "f16" } : plan.best;
  const r = await prepareModel(cfg, model, want.ctx, want.cacheType, opts);
  return { ...r, planned: want, budget, choices: plan.items };
}

module.exports = {
  HOME, CONFIG, PRESET, DEFAULT_PORT, MEMORY_PROFILES, DEFAULT_PROFILE,
  DEFAULT_UBATCH, MIN_UBATCH, UBATCH_SIZES, SPEC_TYPE,
  loadConfig, saveConfig, ubatchFor, specFor, streamFor, canStream, streaming, engineKind, usesLmStudio, packKind, portFor,
  deviceMemory, freeDeviceBytes, planningBudget,
  contextChoices, ensureServer, servedIdFor, presetIdFor, writePresetFor, warmup,
  prepareModel, loadModel,
};
