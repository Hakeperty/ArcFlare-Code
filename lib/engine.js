// Supervises the real llama.cpp `llama-server` binary as a child process.
//
// This is the big change from ArcFlare 0.x, which embedded llama.cpp in-process
// via node-llama-cpp. Driving the stock binary instead means:
//   * the Node process stays ~40 MB instead of hosting the model's allocator
//   * weights are mapped once, by the engine that owns them
//   * you get whatever llama.cpp build you already tuned (Vulkan/CUDA/ROCm)
//   * zero native dependencies to install or rebuild
//
// We run llama-server in *router* mode, which serves many models from a
// directory and loads them on demand — the behaviour people expect from Ollama.

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn, spawnSync } = require("child_process");

const HOME = process.env.ARCFLARE_HOME || path.join(os.homedir(), ".arcflare");
const RUN_FILE = path.join(HOME, "server.json");
const LOG_FILE = path.join(HOME, "server.log");

const LMSTUDIO_RUNTIME = "lmstudio-runtime";
const EXE = process.platform === "win32" ? ".exe" : "";

/**
 * Locate llama-server, preferring an explicit setting, then the backend the
 * user selected, then whatever probes as working.
 */
function findServer(configured, preferredBackend) {
  if (!configured && preferredBackend !== undefined) {
    try {
      const backend = require("./backend");
      const cacheFile = path.join(HOME, "backends.json");
      const chosen = backend.choose(backend.survey(cacheFile), preferredBackend);
      if (chosen && fs.existsSync(chosen.server)) return chosen.server;
    } catch { /* fall through to the plain search */ }
  }
  return findServerPlain(configured);
}

function findServerPlain(configured) {
  const names = ["llama-server" + EXE];
  const candidates = [];
  if (configured === LMSTUDIO_RUNTIME) {
    const lm = require("./lmstudio").runtimeServer();
    if (lm) return lm;
  } else if (configured) candidates.push(configured);
  if (process.env.ARCFLARE_LLAMA_SERVER) candidates.push(process.env.ARCFLARE_LLAMA_SERVER);

  for (const c of candidates) {
    if (!c) continue;
    const p = path.resolve(c);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    for (const n of names) {
      const q = path.join(p, n);
      if (fs.existsSync(q)) return q;
    }
  }

  // PATH
  const which = process.platform === "win32" ? "where" : "which";
  const r = spawnSync(which, ["llama-server"], { encoding: "utf8" });
  if (r.status === 0) {
    const first = (r.stdout || "").split(/\r?\n/).find((l) => l.trim());
    if (first && fs.existsSync(first.trim())) return first.trim();
  }

  // Common local installs
  const guesses = [
    path.join(os.homedir(), "llamacpp", "vulkan"),
    path.join(os.homedir(), "llamacpp", "cuda"),
    path.join(os.homedir(), "llamacpp", "rocm"),
    path.join(os.homedir(), "llamacpp"),
    path.join(os.homedir(), "llama.cpp", "build", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
  ];
  for (const g of guesses) {
    for (const n of names) {
      const q = path.join(g, n);
      if (fs.existsSync(q)) return q;
    }
  }
  return null;
}

function readRun() {
  try { return JSON.parse(fs.readFileSync(RUN_FILE, "utf8")); } catch { return null; }
}

function writeRun(info) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(RUN_FILE, JSON.stringify(info, null, 2));
}

function clearRun() {
  try { fs.unlinkSync(RUN_FILE); } catch {}
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** GET a JSON endpoint on the local server. Resolves null on any failure. */
function get(port, route, timeout = 1500) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: route, timeout },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => {
          if (res.statusCode >= 400) return resolve(null);
          try { resolve(JSON.parse(body)); } catch { resolve(body || null); }
        });
      },
    );
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

async function health(port) {
  const h = await get(port, "/health");
  if (h && (h.status === "ok" || h.status === "no slot available")) return true;
  // Strata and Basalt word their health in their own way.
  const run = readRun();
  return Boolean(run && run.engine && run.port === port && (await listServed(port)).length);
}

/** Is something already serving on this port, ours or not? */
async function status(port) {
  const run = readRun();
  const up = await health(port || (run && run.port) || 11434);
  return {
    running: up,
    ...(run || {}),
    managed: Boolean(run && pidAlive(run.pid)),
  };
}

/**
 * Write a llama.cpp router preset .ini.
 * Section keys are model ids as the router will expose them; values are
 * llama-server arguments without their leading dashes.
 */
function writePreset(file, globals, perModel) {
  const lines = ["version = 1", ""];
  if (globals && Object.keys(globals).length) {
    lines.push("[*]");
    for (const [k, v] of Object.entries(globals)) lines.push(`${k} = ${v}`);
    lines.push("");
  }
  for (const [name, opts] of Object.entries(perModel || {})) {
    lines.push(`[${name}]`);
    for (const [k, v] of Object.entries(opts)) lines.push(`${k} = ${v}`);
    lines.push("");
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join("\n"));
  return file;
}

/**
 * Start llama-server in router mode.
 * Returns { pid, port, exe, log }.
 */
async function start(opts) {
  const {
    exe,
    port = 11434,
    modelsDir,
    preset,
    apiKey,
    extraArgs = [],
    detach = true,
    env = {},
  } = opts;

  if (await health(port)) {
    const run = readRun();
    return { already: true, port, pid: run && run.pid, exe: run && run.exe };
  }

  const args = ["--host", "127.0.0.1", "--port", String(port)];
  if (modelsDir) args.push("--models-dir", modelsDir);
  if (preset) args.push("--models-preset", preset);
  if (apiKey) args.push("--api-key", apiKey);
  // Let llama.cpp shrink any unset sizing argument to fit device memory. This
  // is what makes "just use max context" safe rather than an OOM lottery.
  args.push("--fit", "on");
  args.push("--jinja");

  // Memory profile. llama-server's own defaults are generous: an 8192 MiB host
  // prompt cache and up to 4 models resident at once. On a machine whose RAM is
  // mostly carved out for VRAM those defaults are the single biggest avoidable
  // cost, so ArcFlare sets them explicitly.
  const mem = opts.memory || {};
  if (mem.cacheRamMiB != null) args.push("--cache-ram", String(mem.cacheRamMiB));
  if (mem.modelsMax != null) args.push("--models-max", String(mem.modelsMax));
  if (mem.sleepIdleSeconds != null) {
    args.push("--sleep-idle-seconds", String(mem.sleepIdleSeconds));
  }
  args.push(...extraArgs);
  // llama.cpp lets every website call the server; "localhost" refuses pages from elsewhere. Not as an option: an older build would not start with it.
  const origins = process.env.LLAMA_ARG_CORS_ORIGINS || "localhost";
  return (await launch(exe, args, { port, env: { LLAMA_ARG_CORS_ORIGINS: origins, ...env }, detach })).info;
}

/** Start a server that outlives this command, with its output in server.log, and write it down for stop. */
async function launch(exe, args, { port, env = {}, detach = true }) {
  fs.mkdirSync(HOME, { recursive: true });
  const out = fs.openSync(LOG_FILE, "a");
  fs.writeSync(out, `\n=== ${new Date().toISOString()} ${exe} ${args.join(" ")}\n`);

  const child = spawn(exe, args, {
    stdio: ["ignore", out, out],
    // Detach on every platform: without this the spawned server keeps the CLI's
    // event loop alive and `arcflare serve` hangs instead of returning.
    detached: detach,
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  // A missing or non-executable binary emits "error" instead; unhandled, it kills the host process.
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", (e) => {
      try { fs.appendFileSync(LOG_FILE, `could not start ${exe}: ${e.message}\n`); } catch { /* log is best effort */ }
      reject(new Error(`could not start ${exe}: ${e.message}`));
    });
  });
  if (detach) child.unref();

  const info = { pid: child.pid, port, exe, args, log: LOG_FILE, started: Date.now() };
  writeRun(info);
  return { info, child };
}

/** Poll until the server answers, or give up. */
async function waitReady(port, timeoutMs = 600000, onTick) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await health(port)) return true;
    const run = readRun();
    if (run && run.pid && !pidAlive(run.pid)) return false;
    if (onTick) onTick(Date.now() - t0);
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * Is run.pid still a llama-server? After a crash or reboot server.json can name a PID
 * the system has since given to another program, which stop() must not kill.
 */
function ownsPid(run) {
  const want = path.basename(run.exe || "llama-server" + EXE).toLowerCase();
  if (process.platform === "linux") {
    try {
      if (want.startsWith(fs.readFileSync(`/proc/${run.pid}/comm`, "utf8").trim().toLowerCase())) return true;
      // A script can have the name of what runs it, such as node-MainThread since Node 26: then its own path comes right
      // after that program. Further on it is only something that another program was told about.
      return !!run.exe && fs.readFileSync(`/proc/${run.pid}/cmdline`, "utf8").split("\0").slice(0, 2).includes(run.exe);
    } catch { return false; }
  }
  const r = process.platform === "win32"
    ? spawnSync("tasklist", ["/FI", `PID eq ${run.pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true })
    : spawnSync("ps", ["-p", String(run.pid), "-o", "comm="], { encoding: "utf8" });
  if (r.error) return true; // no way to tell: keep the old behaviour
  const out = String(r.stdout || "").trim().toLowerCase();
  if (process.platform === "win32") return out.includes(`"${want}"`);
  if (out && want.startsWith(path.basename(out))) return true;
  // On a Mac a program that is a script has the name of what runs it, such as node: its own path is in the command line.
  const args = String(spawnSync("ps", ["-ww", "-p", String(run.pid), "-o", "args="], { encoding: "utf8" }).stdout || "").trim();
  return !!run.exe && ` ${args} `.includes(` ${run.exe} `);
}

function stop() {
  const run = readRun();
  if (run && run.stopArgs) { // an engine that stops its server itself: Strata takes up to 180 seconds
    const r = spawnSync(...require("./harness").cmdLine(run.exe, run.stopArgs), { stdio: "ignore", windowsHide: true, timeout: 200000, shell: process.platform === "win32" });
    if (r.status === 0) clearRun(); // else it may still run: keep what is needed to stop it
    return r.status === 0;
  }
  if (!run || !run.pid) return false;
  if (!ownsPid(run)) { clearRun(); return false; }
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(run.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(run.group ? -run.pid : run.pid, "SIGTERM");
    }
  } catch { /* already gone */ }
  clearRun();
  return true;
}

/** Models the running router knows about. */
async function listServed(port) {
  const j = await get(port, "/v1/models", 4000);
  if (!j || !Array.isArray(j.data)) return [];
  return j.data.map((m) => m.id);
}

/** Full router entries, including the argv each model instance would run. */
async function listServedDetailed(port) {
  const j = await get(port, "/v1/models", 4000);
  if (!j || !Array.isArray(j.data)) return [];
  return j.data.map((m) => ({
    id: m.id,
    state: (m.status && m.status.value) || null,
    args: (m.status && m.status.args) || [],
  }));
}

/**
 * The id the router advertises for a given GGUF path.
 *
 * The router normalises preset section names — a section called
 * "qwen3.6-35b-a3b:ud-q6_k_xl" is advertised as "qwen3.6-35b-a3b:Q6_K_XL" — so
 * the section name cannot be trusted as the id. The model file in the instance
 * argv is unambiguous, so match on that instead of guessing the naming rules.
 */
async function servedIdForFile(port, file) {
  const run = readRun();
  if (run && run.file && run.port === port) return path.resolve(run.file) === path.resolve(file) ? run.servedId : null;
  const entries = await listServedDetailed(port);
  if (!entries.length) return null;
  const want = path.resolve(file).toLowerCase();
  for (const e of entries) {
    const i = e.args.indexOf("--model");
    if (i >= 0 && e.args[i + 1] &&
        path.resolve(e.args[i + 1]).toLowerCase() === want) {
      return e.id;
    }
  }
  // Fall back to a basename match before giving up.
  const base = path.basename(want);
  for (const e of entries) {
    if (e.args.some((a) => typeof a === "string" && a.toLowerCase().endsWith(base))) {
      return e.id;
    }
  }
  return null;
}

function tailLog(n = 40) {
  try {
    const txt = fs.readFileSync(LOG_FILE, "utf8");
    return txt.split(/\r?\n/).slice(-n).join("\n");
  } catch { return ""; }
}

/** The context that a running model was loaded with, or undefined when the server does not say. */
async function servedContext(port, id) {
  const j = await get(port, `/props?model=${encodeURIComponent(id)}`, 1500);
  const n = j && j.default_generation_settings && j.default_generation_settings.n_ctx;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

module.exports = {
  LMSTUDIO_RUNTIME, findServer, start, stop, status, health, waitReady, writePreset,
  listServed, listServedDetailed, servedIdForFile, servedContext, readRun, writeRun, launch, pidAlive, tailLog, get,
  HOME, RUN_FILE, LOG_FILE,
};
