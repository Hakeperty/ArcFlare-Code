#!/usr/bin/env node
// ArcFlare — run local GGUF models and point any coding harness at them.
//
// `arcflare` with no arguments opens a menu: pick a harness, pick a model,
// pick a context size. Everything else is a shortcut for part of that flow.

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const ui = require("../lib/ui");
const gguf = require("../lib/gguf");
const fit = require("../lib/fit");
const models = require("../lib/models");
const engine = require("../lib/engine");
const harness = require("../lib/harness");

const serve = require("../lib/serve");

const { c } = ui;
const HOME = models.HOME;
const VERSION = require("../package.json").version;
// Model loading lives in lib/serve.js so the desktop app shares it; these
// names are kept so the rest of this file reads as it did.
const {
  CONFIG, PRESET, DEFAULT_PORT, MEMORY_PROFILES, DEFAULT_PROFILE,
  DEFAULT_UBATCH, MIN_UBATCH, UBATCH_SIZES, ubatchFor, loadConfig, saveConfig,
  deviceMemory, freeDeviceBytes, planningBudget, servedIdFor, presetIdFor,
  writePresetFor, warmup, usesLmStudio, packKind, portFor,
} = serve;
const lmstudio = require("../lib/lmstudio");
const packEngine = require("../lib/pack-engine");

/** What the running engine is called, for messages. */
function engineName(cfg) {
  return usesLmStudio(cfg) ? "LM Studio" : packKind(cfg) ? packEngine.ENGINES[packKind(cfg)].name : "llama-server";
}





// --------------------------------------------------------------- settings --




function die(msg, code = 1) {
  process.stderr.write(`  ${c.red(ui.sym.fail)} ${msg}\n`);
  process.exit(code);
}

// ------------------------------------------------------- the machine server --
//
// Everything else ArcFlare installs is a model and a server on loopback. The
// machine server is a different kind of thing: it runs commands, opens
// applications, reads the clipboard and photographs the screen. That is the
// point of it, and it is also a fair amount to hand to a model that fits in
// 8 GB — so it is a component you choose, asked once and remembered.
//
// Undecided is not the same as off. Someone who has never seen the question
// keeps what they had, and a pipe cannot answer one, so the default only
// applies where nobody could have been asked.

const MACHINE_NOTE = "runs commands · opens apps · reads the clipboard · sees the screen";

/** The stored answer, or null if it has never been asked. */
function machineSetting(cfg) {
  return typeof cfg.machine === "boolean" ? cfg.machine : null;
}

/**
 * Whether to wire the machine server up, asking once if it has never come up.
 * `assume` answers for a caller that already knows (a flag on the command line).
 */
async function wantMachine(cfg, { assume } = {}) {
  if (typeof assume === "boolean") {
    saveConfig({ ...loadConfig(), machine: assume });
    return assume;
  }
  const stored = machineSetting(cfg);
  if (stored !== null) return stored;
  if (!process.stdin.isTTY) return true;

  const pick = await ui.select("Machine control", [
    { label: "Yes, install it", hint: "screenshots, apps, builds and tests", value: "yes",
      note: MACHINE_NOTE },
    { label: "No, models only", hint: "the agent keeps files, search and the shell", value: "no" },
  ], {
    subtitle: "ArcFlare's machine server lets a model drive this computer",
    selected: "yes",
  });
  if (!pick) return machineSetting(cfg) ?? true;   // esc: decide nothing
  const on = pick === "yes";
  saveConfig({ ...loadConfig(), machine: on });
  return on;
}

// ------------------------------------------------------------------ vram ----







// ------------------------------------------------------------------- arcs ----
//
// An Arc is one of ArcFlare's own models: an open base model, picked for this
// GPU, running under ArcFlare's instructions (lib/arcs.js).

const freeGbNow = (cfg) => { try { return freeDeviceBytes(cfg) / 1e9; } catch { return 0; } };

/**
 * Was an Arc asked for? `--arc <name>` puts one on whatever model is chosen;
 * a model name that is an Arc's name picks its base too; and `arcflare arcs
 * use` sets one for every chat and agent. Returns { arc, named } or null.
 */
async function arcFor(cfg, argv) {
  const arcs = require("../lib/arcs");
  const i = argv.indexOf("--arc");
  const flagged = i > 0 ? argv[i + 1] : null;
  if (i > 0) argv.splice(i, 2);
  if (argv.includes("--no-arc")) { argv.splice(argv.indexOf("--no-arc"), 1); return null; }
  const pIdx = argv.indexOf("-p");
  const head = pIdx > 0 ? argv.slice(1, pIdx) : argv.slice(1);
  const positional = head.find((a) => !a.startsWith("-"));
  const want = flagged || (positional && arcs.looksLikeArc(positional) ? positional : null) || cfg.arc || null;
  if (!want) return null;
  await arcs.sync({ cfg });
  const arc = arcs.find(want);
  if (!arc) {
    if (flagged || (positional && arcs.looksLikeArc(positional))) die(`no Arc named "${want}" · see: arcflare arcs`);
    return null;
  }
  return { arc, named: !flagged && !!positional && arcs.looksLikeArc(positional) ? positional : null };
}

/** The model on this machine an Arc runs on, or how to get one. */
function arcModel(arc, all, cfg) {
  const arcs = require("../lib/arcs");
  const pick = arcs.pickBase(arc, { local: all, freeGb: freeGbNow(cfg) });
  if (pick.model) return pick.model;
  if (arc.custom) {
    console.log(`  ${c.accent(arc.id)} ${c.dim("is built FROM")} ${arc.from}${c.dim(", which is not on this machine")}`);
    console.log(pick.base.local ? `  ${c.dim("see what is here:")} arcflare ls` : `  ${c.dim("get it:")} ${c.accent(`arcflare pull ${pick.base.ref}`)}`);
    process.exit(1);
  }
  console.log(`  ${c.accent(arc.name)} ${c.dim("runs on")} ${pick.base.slug} ${c.dim(`(${pick.base.license}, about ${pick.base.gb} GB)`)}${c.dim(", which is not on this machine yet")}`);
  console.log(`  ${c.dim("get it:")} ${c.accent(`arcflare arcs pull ${arc.id}`)}`);
  process.exit(1);
}

async function arcsCommand(cfg, argv) {
  const arcs = require("../lib/arcs");
  const sub = argv[1];
  const synced = await arcs.sync({ cfg, refresh: sub === "sync" });
  const list = arcs.all();
  const all = models.discover({ meta: false });
  const freeGb = freeGbNow(cfg);

  if (sub === "sync") {
    console.log(synced.source === "live"
      ? `  ${c.green(ui.sym.ok)} ${synced.count} Arcs from the hub`
      : `  ${c.dim(ui.sym.dot)} the hub did not answer${synced.error ? c.dim(` (${synced.error})`) : ""}; using ${synced.source === "cache" ? "the last copy" : "the built-in ones"}`);
    return;
  }
  if (sub === "use") {
    if (!argv[2] || argv[2] === "off" || argv[2] === "none") {
      const { arc: _gone, ...rest } = loadConfig();
      saveConfig(rest);
      console.log(`  ${c.green(ui.sym.ok)} no Arc by default ${c.dim("models run with their own instructions")}`);
      return;
    }
    const a = arcs.find(argv[2]);
    if (!a) die(`no Arc named "${argv[2]}" · see: arcflare arcs`);
    saveConfig({ ...loadConfig(), arc: a.id });
    console.log(`  ${c.green(ui.sym.ok)} ${c.accent(a.name)} ${c.dim("for every chat and agent, on whichever model you run")} ${c.dim(`${ui.sym.dot} arcflare arcs use off`)}`);
    return;
  }
  if (sub === "create") {
    // arcflare create <name> [-f Modelfile]: a model of your own, from a file in Ollama's Modelfile format.
    const name = argv[2];
    if (!name || name.startsWith("-")) die("usage: arcflare create <name> [-f Modelfile]");
    const fi = argv.indexOf("-f") > 0 ? argv.indexOf("-f") : argv.indexOf("--file");
    const file = path.resolve(fi > 0 ? argv[fi + 1] || "" : "Modelfile");
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { die(`no Modelfile at ${file} (give one with -f <file>)`); }
    let made;
    try { made = arcs.create(name, text); } catch (e) { die(e.message); }
    for (const w of made.warnings) console.log(`  ${c.accent(ui.sym.warn)} ${w}`);
    const pick = arcs.pickBase(made.arc, { local: all, freeGb });
    console.log(`  ${c.green(ui.sym.ok)} created ${c.accent(made.arc.id)} ${c.dim("from")} ${made.arc.from} ${c.dim(made.file)}`);
    if (pick.model) console.log(`  ${c.dim("run it:")} arcflare run ${made.arc.id}   ${c.dim("as an agent:")} arcflare agent ${made.arc.id}`);
    else if (pick.base.local) console.log(`  ${c.accent(ui.sym.warn)} no model on this machine matches "${made.arc.from}" yet ${c.dim("(arcflare ls shows what is here)")}`);
    else console.log(`  ${c.dim("its model is not here yet:")} arcflare pull ${pick.base.ref}   ${c.dim("then")} arcflare run ${made.arc.id}`);
    return;
  }
  if (sub === "rm" || sub === "remove" || sub === "delete") {
    const a = arcs.find(argv[2]);
    if (a && !a.custom) die(`${a.name} is one of ArcFlare's own Arcs and stays; the ones you made are deleted with this`);
    console.log(arcs.remove(argv[2])
      ? `  ${c.green(ui.sym.ok)} deleted ${argv[2]} ${c.dim("(its model file is untouched)")}`
      : `  ${c.dim(ui.sym.dot)} nothing of yours is called "${argv[2] || ""}"`);
    return;
  }
  if (sub === "show") {
    const a = arcs.find(argv[2]);
    if (!a) die(`no Arc named "${argv[2] || ""}" · see: arcflare arcs`);
    process.stdout.write(arcs.toModelfile(a));
    return;
  }
  if (sub === "pull") {
    const a = arcs.find(argv[2]);
    if (!a) die(`no Arc named "${argv[2] || ""}" · see: arcflare arcs`);
    const pick = arcs.pickBase(a, { local: all, freeGb });
    if (pick.installed && pick.base.slug === pick.recommended.slug) {
      console.log(`  ${c.green(ui.sym.ok)} ${a.name} is ready ${c.dim(`on ${pick.model.id}`)} ${c.dim(`${ui.sym.dot} arcflare run ${a.id}`)}`);
      return;
    }
    const b = pick.recommended;
    console.log(`  ${c.accent(a.name)} ${c.dim("on")} ${b.slug} ${c.dim(`(${b.license}, about ${b.gb} GB${freeGb ? `, ${freeGb.toFixed(1)} GB free here` : ""})`)}`);
    await runSelf(["pull", b.ref, ...argv.slice(3)]);
    return;
  }
  if (sub && sub !== "list" && !sub.startsWith("-")) {
    const a = arcs.find(sub);
    if (!a) die(`no Arc named "${sub}" · see: arcflare arcs`);
    const pick = arcs.pickBase(a, { local: all, freeGb });
    console.log("");
    console.log(`  ${c.bold(a.name)}  ${c.dim(a.focus)}`);
    console.log(`  ${a.description}`);
    if (a.side === "abliterated") for (const l of require("../lib/hub").UNCENSORED_NOTICE) console.log(`  ${c.accent(ui.sym.warn)} ${l}`);
    console.log("");
    for (const b of a.bases) {
      const here = arcs.matchLocal(b, all);
      console.log(`  ${here ? c.green(ui.sym.ok) : c.dim(ui.sym.dot)} ${ui.pad(b.slug, 40)} ${c.dim(`${String(b.gb).padStart(3)} GB · ${b.license}`)}${here ? c.dim(" · here") : ""}${b.slug === pick.base.slug ? c.accent("  ← runs on this") : ""}`);
    }
    console.log("");
    console.log(`  ${c.dim("chat:")} arcflare run ${a.id}   ${c.dim("agent:")} arcflare agent ${a.id}${pick.installed ? "" : `   ${c.dim("first:")} arcflare arcs pull ${a.id}`}`);
    console.log(`  ${c.dim("its Modelfile:")} arcflare arcs show ${a.id}`);
    return;
  }

  if (argv.includes("--json")) {
    process.stdout.write(JSON.stringify(list.map((a) => ({ ...arcs.publicView(a), pick: arcs.pickBase(a, { local: all, freeGb }) })), null, 2) + "\n");
    return;
  }
  console.log("");
  console.log(ui.section("arcs", "ArcFlare's own models"));
  const groups = [["standard", "general", "general"], ["standard", "task", "for one job"], ["standard", "security", "cybersecurity"],
    ["abliterated", null, "on abliterated bases"], ["yours", null, "yours (arcflare create)"]];
  for (const [side, group, title] of groups) {
    const rows = side === "yours" ? list.filter((a) => a.custom)
      : list.filter((a) => !a.custom && a.side === side && (!group || a.group === group));
    if (!rows.length) continue;
    console.log(`  ${c.dim(title)}`);
    for (const a of rows) {
      const pick = arcs.pickBase(a, { local: all, freeGb });
      const state = pick.installed ? c.green("ready")
        : a.custom ? c.dim(`needs ${a.from}`)
          : pick.fits ? c.dim(`needs ${pick.base.gb} GB`) : c.dim(`needs ${pick.base.gb} GB, more than is free`);
      console.log(`  ${ui.pad(c.accent(a.id), 20)}${ui.pad(a.focus, 34)}${state}${cfg.arc === a.id ? c.accent("  default") : ""}`);
    }
    console.log("");
  }
  console.log(`  ${c.dim("arcflare arcs <name>")} ${c.dim("details")} ${c.dim(ui.sym.dot)} ${c.dim("arcflare arcs pull <name>")} ${c.dim("get its base model")} ${c.dim(ui.sym.dot)} ${c.dim("arcflare run <name>")}`);
  console.log(`  ${c.dim("Each Arc is an open model (Apache-2.0 or MIT) with a Modelfile: its base, its sampling and ArcFlare's instructions.")}`);
  console.log(`  ${c.dim("Make your own from a Modelfile:")} ${c.dim("arcflare create <name> -f Modelfile")}`);
  console.log("");
}

// ------------------------------------------------------------- model list --

function modelLabel(m) {
  const meta = m.meta;
  const bits = [];
  if (meta && meta.quant) bits.push(meta.quant);
  bits.push(ui.fmtBytes(m.size));
  if (meta && meta.trainCtx) bits.push(ui.fmtTokens(meta.trainCtx) + " ctx");
  if (meta && meta.expertCount) bits.push(`MoE ${meta.expertUsed}/${meta.expertCount}`);
  return bits.join(" · ");
}

function displayName(m) {
  return (m.meta && m.meta.name) || m.id.split(":")[0];
}

function listModels(all) {
  if (!all.length) {
    console.log(`  ${c.dim("no GGUF models found")}`);
    console.log(`  ${c.dim("searched:")} ${models.roots().join(", ") || "(nothing)"}`);
    console.log(`  ${c.dim("set ARCFLARE_MODELS or LLAMA_CACHE to point at your models")}`);
    return;
  }
  // Anything `arcflare fit --run` has measured is worth more than anything the
  // header can tell you, so it goes on the same line rather than in its own
  // command someone has to know to run.
  const measured = fit.load().rows;
  const total = all.reduce((n, m) => n + (m.size || 0), 0);
  console.log("");
  console.log(ui.section("models", `${all.length} found ${ui.sym.dot} ${ui.fmtBytes(total)}`));
  const head = ["model", "quant", "size", "context", "", "speed"].map((h) => c.dim(h));
  const rows = all.map((m) => {
    const meta = m.meta || {};
    const r = measured[m.id];
    const rate = r && r.gen && typeof r.gen.tokPerSec === "number" ? c.green(fit.fmtRate(r.gen.tokPerSec)) : c.dim("-");
    return [
      c.accent(m.id),
      meta.quant || c.dim("?"),
      ui.fmtBytes(m.size),
      meta.trainCtx ? ui.fmtTokens(meta.trainCtx) : c.dim("?"),
      meta.expertCount ? c.dim(`MoE ${meta.expertUsed}/${meta.expertCount}`) : "",
      rate,
    ];
  });
  // Narrower terminals lose the MoE column first, then get one entry per model.
  const fits = (t) => t.split("\n").every((l) => ui.width(l) <= ui.cols());
  const full = ui.table([head, ...rows]);
  const slim = ui.table([head, ...rows].map((r) => r.filter((_, i) => i !== 4)));
  if (fits(full)) console.log(full);
  else if (fits(slim)) console.log(slim);
  else for (const m of all) console.log(`  ${c.accent(m.id)}\n      ${c.dim(modelLabel(m))}`);
  console.log("");
}

// --------------------------------------------------------------- context ----

function contextChoices(m, budget) {
  return serve.contextChoices(m, budget, { tokens: ui.fmtTokens, bytes: ui.fmtBytes });
}

// ---------------------------------------------------------------- server ----

async function ensureServer(cfg, opts = {}) {
  let spin = null;
  try {
    const r = await serve.ensureServer(cfg, {
      ...opts,
      onProgress: (p) => {
        if (p.stage !== "server-starting") return;
        const text = `starting ${engineName(cfg)}… ${Math.round(p.ms / 1000)}s`;
        if (!spin) spin = ui.spinner(text); else spin.update(text);
      },
    });
    if (spin) spin.stop(`${c.green(ui.sym.ok)} ${engineName(cfg)} ready on ${c.accent("127.0.0.1:" + r.port)}`);
    return r;
  } catch (e) {
    if (spin) spin.stop(c.red("✗ " + e.message));
    if (e.code === "NO_ENGINE") {
      if (await offerEngineInstall()) return ensureServer(loadConfig(), opts);
      die("llama.cpp isn't installed.\n" +
        `      ${c.accent("arcflare engine install")}   download it for this machine\n` +
        `      ${c.accent("arcflare set-engine <path>")}  if you already have llama-server`);
    }
    if (e.log) console.log(c.dim(e.log));
    if (!spin) die(e.message);
    process.exit(1);
  }
}



// ---------------------------------------------------------------- engine ----

/** `arcflare engine install [--vulkan|--cuda|--cpu|--rocm]`: get llama.cpp. Returns the server path. */
async function engineInstall(argv = []) {
  const ei = require("../lib/engine-install");
  const dl = require("../lib/download");
  const want = ["vulkan", "cuda", "cpu", "rocm", "metal"].find((v) => argv.includes(`--${v}`));
  const spin = ui.spinner("finding the latest llama.cpp build");
  let step = "";
  try {
    const r = await ei.install({
      home: HOME,
      want,
      onStep: (t) => { step = t; spin.update(t); },
      onProgress: (p) => spin.update(`${step}  ${dl.progressText(p, ui.fmtBytes)}`),
    });
    saveConfig({ ...loadConfig(), llamaServer: r.server, backend: undefined });
    spin.stop(`${c.green(ui.sym.ok)} llama.cpp ${c.accent(r.tag)} ${c.dim(`(${r.variant})`)} installed`);
    console.log(`  ${c.dim("engine")}  ${r.server}`);
    if (r.variant.includes("cpu") && !want) {
      console.log(`  ${c.dim("No GPU build matched this machine, so this is the CPU build. If you have a GPU, try")} ` +
        `${c.accent("arcflare engine install --vulkan")}`);
    }
    return r.server;
  } catch (e) {
    spin.stop(`${c.red(ui.sym.fail)} ${e.message}`);
    console.log(`  ${c.dim("You can also install llama.cpp yourself (https://github.com/ggml-org/llama.cpp/releases) and run")} ` +
      `${c.accent("arcflare set-engine <path>")}`);
    process.exitCode = 1;
    return null;
  }
}

/** When llama-server is missing: offer to install it (interactive terminals only). */
async function offerEngineInstall() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  console.log(`\n  ${c.accent("!")} llama.cpp isn't installed yet; ArcFlare needs it to run models.`);
  const yes = await ui.select("Download it for this machine now?", [
    { label: "Yes, install llama.cpp", value: true },
    { label: "No", value: false },
  ]);
  if (!yes) return false;
  return Boolean(await engineInstall());
}

// ------------------------------------------------------------------ chat ----

/** `signal` stops the reply: what had arrived by then is the answer. `onThink` runs once, when a model starts by thinking. */
function chatOnce(port, model, messages, onDelta, sampling = null, { signal, onThink } = {}) {
  let full = "";
  return new Promise((resolve, fail) => {
    const reject = (e) => (signal && signal.aborted ? resolve(full) : fail(e));
    // A Modelfile's PARAMETER lines, when the chat is with an Arc.
    const body = JSON.stringify({ model, messages, stream: true, ...(sampling || {}) });
    const req = http.request(
      {
        host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST", signal,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      },
      (res) => {
        let buf = "";
        // An error reply is JSON, not a stream: say what it was rather than show an empty answer.
        if (res.statusCode >= 400) {
          res.on("data", (d) => { buf += d; });
          res.on("end", () => {
            let msg = buf.trim().slice(0, 300);
            try { const j = JSON.parse(buf); msg = (j.error && (j.error.message || j.error)) || msg; } catch {}
            reject(new Error(`HTTP ${res.statusCode}${msg ? ": " + msg : ""}`));
          });
          return;
        }
        res.on("data", (d) => {
          buf += d.toString();
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (payload === "[DONE]") continue;
            try {
              const j = JSON.parse(payload);
              if (j.error) { req.destroy(); return reject(new Error(String(j.error.message || j.error))); }
              const d0 = j.choices && j.choices[0] && j.choices[0].delta;
              const piece = d0 && (d0.content || "");
              if (d0 && d0.reasoning_content && onThink) { onThink(); onThink = null; }
              if (piece) { full += piece; onDelta(piece); }
            } catch {}
          }
        });
        // A server that dies mid-answer ends the response without "end": settle on close.
        res.on("error", reject);
        res.on("close", () => (res.complete ? resolve(full) : reject(new Error("the server closed the answer early"))));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** A chat as Markdown, for /save. An Arc's instructions are left out: they are never shown. */
function chatMarkdown(history, name) {
  return history.filter((m) => m.role !== "system")
    .map((m) => `## ${m.role === "user" ? "You" : name}\n\n${m.content.trim()}\n`).join("\n");
}

/** Have `m` loaded, without the spinners. `ctx` is missing when the model was loaded already. Throws when it cannot be. */
async function loadQuietly(cfg, m, note) {
  const port = cfg.port || DEFAULT_PORT;
  // A model the running server already has is used as it is: a script asking ten questions loads it once.
  const id = !usesLmStudio(cfg) && (await engine.status(port)).running ? await engine.servedIdForFile(port, m.file) : null;
  if (id) return { port, id };
  note(`loading ${displayName(m)}`);
  const { best } = contextChoices(m, await planningBudget(cfg));
  const r = await serve.prepareModel(cfg, m, best.ctx, best.cacheType).catch((e) => ({ failed: true, error: e.message, log: e.log, code: e.code }));
  if (r.code === "NO_ENGINE") throw new Error("llama.cpp isn't installed: run arcflare engine install");
  if (r.log) process.stderr.write(r.log + "\n");
  if (r.failed) throw new Error(`could not load ${displayName(m)}: ${r.error}`);
  return { port: r.port, id: r.servedId, ctx: r.ctx };
}

/**
 * `arcflare run <model> "question"`: one answer, then exit. Text piped in is read as part of the question.
 * Only the answer goes to stdout, so it can be piped on or saved.
 */
async function askOnce(cfg, m, question, { system, sampling }) {
  const note = (t) => { if (process.stderr.isTTY) process.stderr.write(`  ${c.dim(t)}\n`); };
  let piped = "";
  if (!process.stdin.isTTY) {
    // A program that starts this one and leaves its input open would wait for ever: say so. Never guess that no more is coming.
    const waiting = setTimeout(() => process.stderr.write("  waiting for the piped text to end (nothing to pipe? add < /dev/null)\n"), 3000);
    for await (const d of process.stdin.setEncoding("utf8")) piped += d;
    clearTimeout(waiting);
  }
  const text = piped.trim() ? `${question}\n\n${piped.trim()}` : question;
  let port, id, ctx;
  try { ({ port, id, ctx } = await loadQuietly(cfg, m, note)); } catch (e) { die(e.message); }
  if (!ctx && require("../lib/arcproof").active()) ctx = await engine.servedContext(port, id);
  const first = system(ctx, text);
  const messages = [...(first ? [{ role: "system", content: first }] : []), { role: "user", content: text }];
  try {
    const out = await chatOnce(port, id, messages, (p) => process.stdout.write(p), sampling, { onThink: () => note("thinking") });
    if (!out.trim()) die("the model gave no answer");
    process.stdout.write("\n");
  } catch (e) { die("request failed: " + e.message); }
}

async function repl(port, modelId, opts = {}) {
  const readline = require("readline");
  const rc = require("../lib/rc");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  // An Arc's instructions go first and stay there; they are never printed. `opts.system` can be a function of the request being
  // answered: what is said about ArcProof depends on it (lib/arcproof.js, plan).
  const systemFor = typeof opts.system === "function" ? opts.system : () => opts.system || null;
  const first = systemFor("");
  const history = first ? [{ role: "system", content: first }] : [];
  console.log(`  ${c.dim("chatting with")} ${c.accent(opts.label || modelId)} ${c.dim("— /help for commands · /bye to exit")}\n`);
  updateBanner(loadConfig());
  // stdin can end under us — piped input running out, or Ctrl-D. readline
  // then never answers the question, and asking again throws
  // ERR_USE_AFTER_CLOSE. InputMux treats a close as an answer of null, and
  // also lets a browser connected with /rc type into the same conversation.
  const input = new rc.InputMux(rl, `${c.accent("❯")} `);
  // Ctrl-C stops the reply being written; at the prompt it leaves the chat.
  let reply = null;
  rl.on("SIGINT", () => (reply ? reply.abort() : rl.close()));
  const info = () => ({ kind: "chat", model: opts.label || modelId, host: os.hostname(), cwd: process.cwd(), version: VERSION });
  let remote = opts.rc ? await rc.command("/rc", null, { cfg: loadConfig(), info: info() }) : null;
  for (;;) {
    const got = await input.next(remote);
    if (got.text === null) break;
    const line = got.text.trim();
    if (!line) continue;
    if (got.from === "terminal") {
      if (line === "/bye" || line === "/exit" || line === "/quit") break;
      if (line === "/rc" || line.startsWith("/rc ")) {
        remote = await rc.command(line, remote, { cfg: loadConfig(), info: info() });
        continue;
      }
      if (line === "/update" || line.startsWith("/update ")) { await slashUpdate(line); continue; }
      if (line === "/report" || line.startsWith("/report ")) { await slashReport(line); continue; }
      if (line === "/help") { console.log(c.dim("  /clear start over · /save [file.md] keep this chat · Ctrl-C stop a reply\n  /rc remote control · /update · /report · /bye")); continue; }
      if (line === "/clear") { history.length = history[0] && history[0].role === "system" ? 1 : 0; console.log(c.dim("  the model has forgotten this chat")); continue; }
      if (line === "/save" || line.startsWith("/save ")) {
        const file = path.resolve(line.slice(5).trim() || `arcflare-chat-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.md`);
        const text = chatMarkdown(history, opts.label || modelId);
        if (!text) { console.log(c.dim("  nothing to save yet")); continue; }
        try { fs.writeFileSync(file, text, { flag: "wx" }); console.log(`  ${c.green(ui.sym.ok)} saved to ${file}`); }
        catch (e) { console.log(c.red(`  not saved: ${e.code === "EEXIST" ? `${file} already exists` : e.message}`)); }
        continue;
      }
    } else {
      console.log(`\n  ${c.accent("⇄")} ${c.dim("remote:")} ${line}`);
    }
    const live = remote && remote.active ? remote : null;
    if (live) live.emit({ type: "user", text: line, from: got.from });
    const sys = systemFor(require("../lib/arcproof").requestOf([...history, { role: "user", content: line }]));
    if (history[0] && history[0].role === "system") { if (sys) history[0].content = sys; else history.shift(); }
    else if (sys) history.unshift({ role: "system", content: sys });
    history.push({ role: "user", content: line });
    // Once per computer: how to get ArcProof, the first time someone asks for a new program and it is not here.
    const tip = got.from === "remote" ? "" : require("../lib/arcproof").offer(line);
    if (tip) console.log(c.dim(`  tip: ${tip}`));
    process.stdout.write("\n");
    let out = "";
    reply = new AbortController();
    try {
      out = await chatOnce(port, modelId, history, (p) => {
        process.stdout.write(p);
        if (live) live.emit({ type: "delta", kind: "content", text: p });
      }, opts.sampling || null, { signal: reply.signal, onThink: () => console.log(c.dim("  thinking")) });
    } catch (e) {
      console.log(c.red("  request failed: " + e.message));
      if (live) live.emit({ type: "error", text: "request failed: " + e.message });
      if (live) live.emit({ type: "turn_end" });
      history.pop();
      continue;
    } finally { reply = null; }
    if (out) history.push({ role: "assistant", content: out }); else history.pop();
    if (live) live.emit({ type: "turn_end" });
    process.stdout.write("\n\n");
  }
  rl.close();
  if (remote) await remote.close();
}

// ------------------------------------------------------------------ flow -----

async function interactive(argv) {
  const cfg = loadConfig();
  console.log(ui.banner());
  updateBanner(cfg);

  const all = models.discover({ meta: true });
  if (!all.length) {
    listModels(all);
    return;
  }

  // 1. harness
  const hs = harness.list();
  const hItems = hs.map((h) => ({
    label: h.label,
    hint: h.builtin ? "built in" : h.installed ? "" : c.dim("not installed"),
    note: h.installed && h.bin && !h.builtin ? "" : "",
    value: h.id,
    disabled: !h.installed,
  }));
  const hid = await ui.select("Choose a harness", hItems, {
    subtitle: "ArcFlare will point it at your local model",
    selected: cfg.lastHarness,
  });
  if (!hid) return;
  const chosen = harness.byId(hid);
  const det = chosen.detect();

  // 2. model
  const mItems = all.map((m) => ({
    label: displayName(m),
    hint: m.id.includes(":") ? m.id.split(":")[1] : "",
    note: modelLabel(m),
    value: m.id,
  }));
  const mid = await ui.select("Choose a model", mItems, { selected: cfg.lastModel });
  if (!mid) return;
  const model = all.find((m) => m.id === mid);

  // 3. context
  const budget = await planningBudget(cfg);
  const { items: cItems, best } = contextChoices(model, budget);
  const ctxPick = await ui.select("Context size", cItems, {
    subtitle: `${ui.fmtBytes(budget)} free on device · ${ui.fmtBytes(model.size)} of weights`,
  });
  if (!ctxPick) return;

  // 4. auto mode
  //
  // Every harness that runs tools is asked, because every one of them can be
  // started with its approvals off: opencode's --auto, Codex's bypass flag,
  // Hermes' --yolo, the agent's own mode. The plain chat is the one entry with
  // no tools to approve, so it is the one the question would be noise for. The
  // answer is remembered, because a person who wants auto mode wants it every
  // time — and left alone when we did not ask, so picking chat for one session
  // does not quietly turn the agent's auto mode off.
  let approve = "ask";
  if (chosen.auto) {
    const pick = await ui.select("Tool approval", [
      { label: "Ask first", hint: "confirm each command and tool call", value: "ask" },
      { label: "Auto mode", hint: "run tools without asking", value: "yolo",
        note: chosen.auto.note },
    ], {
      subtitle: chosen.builtin
        ? "the agent can edit files, run commands and test what it builds"
        : `ArcFlare starts ${chosen.label} with ${chosen.auto.label}`,
      selected: cfg.autoMode ? "yolo" : "ask",
    });
    if (!pick) return;
    approve = pick;
  }

  // 4b. the machine server, for the harness that would actually get one. Asked
  // after approval on purpose: the two answers are read together, and "run
  // tools without asking" means something different once one of the tools is
  // a camera pointed at the screen.
  const machine = chosen.id === "agent" ? await wantMachine(cfg) : machineSetting(cfg) !== false;

  // Persist the choice as a router preset so the setting survives a reload.
  const label = displayName(model);
  saveConfig({
    ...cfg, lastHarness: hid, lastModel: mid,
    autoMode: chosen.auto ? approve === "yolo" : cfg.autoMode,
    port: cfg.port || DEFAULT_PORT,
  });

  // 5. server, keyed preset, restart
  const { port, servedId, ctx, failed, error } = await prepareModel(cfg, model, ctxPick.ctx, ctxPick.cacheType);
  if (failed) die(`could not load ${label}: ${error}`);

  // 6. wire the harness up
  const target = { id: servedId, label, file: model.file };
  const res = chosen.configure({ port, model: target, ctx, apiKey: "arcflare", bin: det.bin });
  for (const n of res.notes || []) console.log(`  ${c.dim(n)}`);
  if (!res.ok) die("could not configure " + chosen.label);

  console.log(`  ${c.green(ui.sym.ok)} ${chosen.label} → ${c.accent(servedId)} @ ${ui.fmtTokens(ctx)} ctx` +
    (chosen.auto ? c.dim(`  ${approve === "yolo" ? "auto mode" : "approval: ask"}`) : "") + "\n");

  // 7. go
  if (chosen.id === "agent") {
    await require("../lib/agent/run").start({
      port,
      model: servedId,
      nCtx: ctx,
      sampling: (models.loadMeta(model) || {}).sampling || null,
      cwd: process.cwd(),
      approve,
      machine,
    });
    return;
  }
  if (chosen.builtin) {
    await repl(port, servedId, { system: (message) => require("../lib/arcproof").forChat({ nCtx: ctx, message }) || null });
    return;
  }
  const told = harness.arcproof(chosen, require("../lib/arcproof").forHarness(), { bin: det.bin });
  if (told.note) console.log(`  ${c.dim(told.note)}`);
  const child = await chosen.launch({ bin: det.bin, model: target, port, args: argv.slice(1), approve, env: told.env });
  if (child) {
    child.on("exit", (code) => process.exit(code || 0));
    await new Promise(() => {});
  }
}





/**
 * Load a model, stepping down if it does not fit (see lib/serve.js), with the
 * CLI's spinners on top.
 */
async function prepareModel(cfg, model, ctx, cacheType) {
  let spin = null;
  const r = await serve.prepareModel(cfg, model, ctx, cacheType, {
    onProgress: (p) => {
      if (p.stage === "loading") {
        spin = ui.spinner(`loading ${displayName(model)} @ ${ui.fmtTokens(p.ctx)} ctx…`);
      } else if (p.stage === "loaded" && spin) {
        spin.stop(`${c.green(ui.sym.ok)} loaded at ${c.accent(ui.fmtTokens(p.ctx))} context` +
          (p.reducedFrom ? c.dim(`  (reduced from ${ui.fmtTokens(p.reducedFrom)} — device could not fit it)`) : "") +
          (p.offloaded ? c.dim("\n  part of the model runs on the CPU, so replies are slower") : "") +
          (p.oldEngine ? c.dim("\n  a newer llama.cpp can stream it from memory or the SSD: arcflare engine install") : "") +
          (p.streamed ? c.dim("\n  too big for the GPU: the rest is read from memory or the SSD, so replies are slower") : ""));
      } else if (p.stage === "retry" && spin) {
        spin.stop(p.reason === "stream"
          ? `${c.dim(ui.sym.dot)} could not stream it — loading it the usual way`
          : p.reason === "batch"
          ? `${c.dim(ui.sym.dot)} did not fit — retrying with a smaller batch, same context`
          : p.reason === "offload"
            ? `${c.dim(ui.sym.dot)} too big for the GPU — retrying with part of the model on the CPU`
            : `${c.dim(ui.sym.dot)} did not fit — retrying at ${ui.fmtTokens(p.ctx)}`);
      } else if (p.stage === "failed" && spin) {
        spin.stop(`${c.red(ui.sym.fail)} ${String(p.error).slice(0, 120)}`);
        if (p.log) console.log(c.dim(p.log));
      }
    },
  }).catch((e) => {
    if (spin) spin.stop(c.red("✗ " + e.message));
    if (e.log) console.log(c.dim(e.log));
    if (!spin) die(e.message);
    process.exit(1);
  });
  return r;
}



// ------------------------------------------------------------------ cmds -----

// The help screen, grouped the way people look for things. Each row is
// [command, arguments, what it does]; columns are measured, so adding a
// command never breaks the alignment, and a narrow terminal gets the
// description on its own line instead of a wrapped mess.
const HELP_GROUPS = [
  ["get started", [
    ["arcflare", "", "open the menu: harness, model, context"],
    ["arcflare store", "[skills|mcp|models]", "the store: skills and MCP servers for the agent, and models"],
    ["arcflare shop", "[search]", "browse the hub: what fits your GPU, what to get"],
    ["arcflare shop best", "[--dry-run]", "download the general model that suits this GPU (--dry-run: only say which)"],
    ["arcflare pull", "<repo>[:Q]", "download a GGUF from Hugging Face"],
    ["arcflare ls", "", "list the models on this machine"],
    ["arcflare run", "<model>", "start the server and chat"],
    ["arcflare run", '<model> "question"', "one answer, then exit; reads piped text too: git diff | arcflare run <model> \"review this\""],
    ["arcflare fit", "[model]", "what fits; --run loads each one and times it"],
  ]],
  ["arcs (arcflare's own models)", [
    ["arcflare arcs", "[name]", "the Arcs: which are ready, and what each runs on"],
    ["arcflare arcs pull", "<name>", "download the base model that fits this GPU"],
    ["arcflare run", "arc-code", "chat with an Arc (arcflare agent arc-code: as an agent)"],
    ["arcflare arcs use", "<name>|off", "use an Arc's instructions on every model you run"],
    ["arcflare create", "<name> -f Modelfile", "a model of your own: FROM, PARAMETER, SYSTEM (Ollama's format)"],
    ["arcflare abliterate", "[model]", "a copy of a chat model with its refusals removed (--quant Q4_K_M)"],
    ["arcflare show", "<name>", "an Arc's Modelfile (arcflare arcs rm <name> deletes one of yours)"],
  ]],
  ["agent & harnesses", [
    ["arcflare agent", "[model]", "coding agent: tools, MCP, skills"],
    ["arcflare agent", "--resume", "pick up a saved session (--continue: the latest)"],
    ["arcflare sandbox", "[model] -p \"task\"", "a model with a browser and a shell in a closed container; needs Docker, or bubblewrap on Linux"],
    ["arcflare github", "[model] --repo <owner/name>", "answer your GitHub comments that start with /arc, also from your phone (--reviewer <account>: pick it for reviews; --work: /arc do opens draft pull requests; --merge: and merges them when the checks pass)"],
    ["arcflare skills", "[on|off <name>]", "list agent skills, or switch one on or off"],
    ["arcflare use", "<harness> [m]", "configure + launch (--no-launch, --yolo, --ask)"],
    ["arcflare harness update", "[id]", "update Codex, OpenCode, Hermes, DeepSeek agents, Claude Code"],
  ]],
  ["machine server (mcp)", [
    ["arcflare mcp", "[--install]", "run, open, build and test on this computer"],
    ["arcflare mcp", "enable|disable", "install the machine server, or leave it out"],
    ["arcflare mcp", "desktop | web", "only the screen and input tools, or only the web tools"],
    ["arcflare mcp enable", "desktop|web", "switch desktop control or the web on for the agent (disable: off)"],
    ["arcflare mcp trust", "", "allow this folder's .mcp.json to start servers"],
    ["arcflare mcp login", "[server]", "sign in to a hosted MCP server"],
    ["arcflare mcp logout", "<s|--all>", "delete stored sign-in tokens"],
  ]],
  ["generate", [
    ["arcflare gen", "", "the 3D, speech, picture and video models"],
    ["arcflare gen image", "\"prompt\"", "text to a picture (.png); --size, --steps, --seed"],
    ["arcflare gen video", "\"prompt\"", "text to .mp4; --image pic.png animates a picture; --size, --frames, -m"],
    ["arcflare gen edit", "\"prompt\" <clips>", "a local model edits your own clips; --style, --shape, --length, --music"],
    ["arcflare gen 3d", "<image>", "image to mesh (.glb); --prompt \"...\" for text"],
    ["arcflare say", "\"text\"", "speak it: --like clip.wav copies a voice, --describe \"...\" makes one, --as <saved>, --play"],
    ["arcflare voice", "[save|list|rm]", "saved voices: arcflare voice save narrator --like clip.wav"],
    ["arcflare gen tts", "\"text\"", "the same, with every option: -m model, --voice, --lang, --speed"],
    ["arcflare gen setup", "[model]", "install a generator (picks the right torch; --torch cuda|cpu to choose)"],
  ]],
  ["remote control", [
    ["arcflare rc", "", "QR code, key and relay (/rc inside a session)"],
    ["arcflare rc qr", "", "just the QR code, to scan with your phone"],
    ["arcflare rc relay", "<url>", "the site that relays sessions"],
  ]],
  ["phone hub (local network)", [
    ["arcflare phone user add", "<name>", "make an account, here at the keyboard"],
    ["arcflare phone root add", "<folder>", "let agents work in a folder"],
    ["arcflare phone", "[--port N]", "start the hub (QR = browser page; use pair for the app)"],
    ["arcflare phone tier set", "<tier> <model>", "light / standard / hard model"],
    ["arcflare phone relay on", "", "reach the hub away from home (end-to-end encrypted)"],
    ["arcflare phone lan", "[on|off|status]", "encrypted tunnel over your Wi-Fi, no internet (default on)"],
    ["arcflare phone pair", "", "QR to pair a phone (LAN and/or relay); confirm its code here"],
    ["arcflare phone devices", "[revoke <id>]", "paired phones; revoke cuts one off"],
    ["arcflare phone mute", "[on|off]", "stop agents ringing the phone or making it sound"],
    ["arcflare phone hours", "<07:00-23:00> [zone]", "the hours agents may ring the phone or make it sound, in a time zone such as Europe/Stockholm"],
    ["arcflare phone search", "[parallel|off]", "search the web in calls with Parallel, when DuckDuckGo asks for a captcha"],
    ["arcflare phone call setup", "", "let this computer call your phone and talk (speech runs on the CPU)"],
    ["arcflare phone call", "[--context <file>] [--urgent] <line>", "call the phone; the local model talks with you"],
    ["arcflare phone notify", "[--kind k] <title>", "a notice on the phone (kind: commit, push, done, failed)"],
  ]],
  ["server", [
    ["arcflare serve", "[--port N]", "start the server only"],
    ["arcflare ps", "", "server status and loaded models"],
    ["arcflare stop", "", "stop the server"],
    ["arcflare logs", "[-n N]", "tail the server log"],
    ["arcflare backend", "[kind]", "list or pick a llama.cpp backend"],
    ["arcflare memory", "[profile]", "lean | balanced | max"],
    ["arcflare batch", "[size]", "physical batch (prefill speed vs VRAM)"],
    ["arcflare spec", "[on|off]", "n-gram speculation (faster repeated code)"],
    ["arcflare stream", "[on|off]", "models too big for the GPU from memory or the SSD (off by default)"],
    ["arcflare team", "[set swarm|advisor <model> | think on|off]", "helper and advisor models for Team mode"],
    ["arcflare engine install", "", "download llama.cpp for this machine"],
    ["arcflare set-engine", "<path>", "remember where llama-server lives"],
    ["arcflare engine lmstudio", "", "run models in LM Studio (llamacpp: back)"],
    ["arcflare engine runtime", "", "pick LM Studio's runtime, e.g. Vulkan"],
    ["arcflare engine strata", "", "run models in Strata (or: basalt)"],
  ]],
  ["maintain", [
    ["arcflare doctor", "", "check engine, GPU and harnesses"],
    ["arcflare update", "", "install the latest (--check, --yes, --from, --pack)"],
    ["arcflare rust", "[remove]", "download the Rust version, to try beside this one"],
    ["arcflare arcproof", "[status|remove]", "get or update the compiler of ArcProof"],
    ["arcflare report", "", "send a bug, complaint or idea"],
    ["arcflare uninstall", "", "wipe ArcFlare (--dry-run to look, --models too)"],
    ["arcflare path", "", "print the ArcFlare home directory"],
    ["arcflare version", "", "print the version"],
  ]],
];

// What `arcflare <command> --help` adds to the command's rows above: [option, what it does].
const HELP_OPTIONS = {
  ls: [["--json", "the list as JSON"]],
  store: [["skills add|show|rm <name>", "add (or: add all), read or remove a skill"], ["mcp add <name> [arguments]", "add an MCP server (rm <name>: remove it)"],
    ["--yes", "add an MCP server without the question"], ["--refresh", "fetch the catalogue again"]],
  shop: [["show <model>", "one model in full"], ["--fits", "only what fits the free GPU memory"], ["--cat <category>", "chat, code, reasoning, vision, audio, image, video, 3d or embedding"],
    ["--json", "the list as JSON"], ["--refresh", "fetch the catalogue again"], ["hub [url]", "show or change where the catalogue comes from"]],
  pull: [["--accept-uncensored", "confirm the notice about an uncensored model without the question"]],
  run: [["--arc <name>", "use an Arc's instructions on this model"], ["--no-arc", "without the Arc that `arcflare arcs use` set"], ["--rc", "connect the chat to your phone"]],
  fit: [["--run", "load each model and time it (minutes)"], ["--quick", "with --run: shorter measurements"], ["--no-probes", "with --run: only speed, no test questions"],
    ["--json", "the result as JSON (with --run: after the progress lines)"], ["--clear", "forget every measurement"]],
  arcs: [["--json", "the Arcs as JSON"], ["sync", "fetch the Arcs again"], ["rm <name>", "delete one of yours"]],
  abliterate: [["--quant <type>", "the size of the copy, such as Q4_K_M"], ["--accept-uncensored", "confirm the notice without the question"]],
  agent: [["-p <task>", "do one task and exit; everything after -p is the task"], ["--yolo", "run tools without asking"], ["--ask", "ask before tools, also when auto mode is on"],
    ["--arc <name>", "work as this Arc (--no-arc: without one)"], ["--machine, --desktop, --web", "give it these tools for this run (--no-machine, ...: take them away)"], ["--rc", "connect the session to your phone"]],
  sandbox: [["-p <task>", "what to do; everything after -p is the task"], ["--folder <folder>", "copy this folder in"], ["--allow <site,site>", "the only sites it can open"],
    ["--rebuild", "build the container again"]],
  use: [["--no-launch", "configure it and stop there"], ["--yolo", "launch with approvals off"], ["--ask", "launch with approvals on"], ["anything else", "goes to the harness, such as: arcflare use codex --help"]],
  harness: [["--dry-run", "show the commands without running them"]],
  mcp: [["--install", "register it in ~/.arcflare/mcp.json (--project: in this folder; --yes or --no: no question)"]],
  gen: [["-m <model>", "which model"], ["-o <file>", "where to save it"], ["--seed <n>, --steps <n>", "the seed, and how many steps"], ["--device <name>", "where to run it, such as cuda or cpu"],
    ["--size <WxH>", "image, video: the size"], ["--frames <n>, --fps <n>, --guidance <n>", "video"], ["--image <file>", "video: the picture to animate"],
    ["--texture, --keep-background, --octree <n>, --faces <n>", "3d"], ["--torch <build>, --torch-from <python>", "setup: which PyTorch"],
    ["--no-install", "fail when the model is not set up, instead of setting it up"], ["check|default <model>", "test a model's setup, or make it the default"]],
  say: [["--like <clip.wav>", "copy this voice (--ref-text: what the clip says)"], ["--describe <words>", "make a voice from words"], ["--as <name>", "a saved voice"],
    ["--voice <name>, --lang <code>, --speed <n>", "one of the model's own voices, the language and the speed"], ["--file <file>", "read the text from a file"],
    ["--play", "play it when it is ready"], ["-m <model>, -o <file>", "which model, and where to save it"]],
  voice: [["--like <clip.wav>", "save: copy this voice (--ref-text: what the clip says)"], ["--describe <words>", "save: make a voice from words"], ["--force", "save: replace one of the same name"]],
  rc: [["--no-qr", "without the QR code"], ["rotate", "a new key; every paired device is cut off"]],
  phone: [["--no-qr", "without the QR code"], ["--host <address>, --local", "the address to listen on (--local: only this computer)"]],
  serve: [["--restart", "stop the running server first"]],
  backend: [["--probe", "ask each llama.cpp build again what it sees"]],
  engine: [["install --vulkan|--cuda|--cpu|--rocm", "choose the build"], ["install --if-missing", "do nothing when there is an engine already"],
    ["lmstudio --lms <path> --port <n>", "where LM Studio's lms is, and its port"], ["lmruntime", "LM Studio's llama.cpp build under ArcFlare's own server"],
    ["strata|basalt --path <path>", "where it is"], ["llamacpp", "back to llama.cpp"]],
  update: [["--check", "only look"], ["--yes", "without the question"], ["--from <file or folder>", "update from a copy, offline"], ["--pack [folder]", "make that copy"], ["--on, --off", "look for updates in the background, or not"]],
  report: [["--title <text> --body <text>", "send it without questions"], ["--kind <kind>, --where <part>", "what it is, and about which part"], ["--contact <text>", "how to reach you"]],
  uninstall: [["--dry-run", "only list what would go"], ["--models", "also ~/.arcflare/models"], ["--keep-cli", "keep the arcflare command"], ["--yes", "without the question"]],
};
const COMMAND_ALIASES = { list: "ls", models: "ls", status: "ps", backends: "backend", bench: "fit", generate: "gen", voices: "voice", upgrade: "update", arc: "arcs",
  hub: "shop", delete: "uninstall", remove: "uninstall", remote: "rc", bug: "report", harnesses: "harness" };

/** Help rows, [command, arguments, what it does], as printed lines; `cmdW` is the width of the first column. */
function helpRows(list, cmdW) {
  const narrow = ui.cols() - 4 < cmdW + 30;
  return list.flatMap(([cmd, args, what]) => {
    const left = `${c.accent(cmd)}${args ? " " + c.grey(args) : ""}`;
    return narrow ? [`  ${left}`, ...(what ? [`      ${c.dim(what)}`] : [])] : [`  ${ui.pad(left, cmdW)}${what}`];
  });
}
const helpWidth = (rows) => Math.max(...rows.map(([cmd, args]) => (cmd + (args ? " " + args : "")).length)) + 2;

/** The help for one command when the line asks for it, else null. --help after a prompt, or after a harness's name, is not for ArcFlare. */
function commandHelp(argv) {
  const at = argv.findIndex((a, i) => i > 0 && (a === "--help" || a === "-h"));
  const name = COMMAND_ALIASES[argv[0]] || argv[0];
  const before = argv.slice(1, Math.max(at, 1));
  if (at < 0 || (name === "use" && before.length) || (name === "run" && before.filter((a) => !a.startsWith("-")).length > 1) ||
    ((name === "agent" || name === "sandbox") && before.includes("-p"))) return null;
  const rows = HELP_GROUPS.flatMap(([, r]) => r).filter(([cmd]) => cmd.split(" ")[1] === name);
  if (!rows.length) return null;
  const options = (HELP_OPTIONS[name] || []).map(([option, what]) => [option, "", what]);
  const w = helpWidth([...rows, ...options]);
  return ["", ...helpRows(rows, w), "", ...(options.length ? [ui.section("options"), ...helpRows(options, w), ""] : [])].join("\n") +
    (name === "mcp" ? `\n${require("./arcflare-mcp.js").HELP}` : "");
}

function helpText() {
  const cmdW = helpWidth(HELP_GROUPS.flatMap(([, r]) => r));
  const out = [ui.banner()];
  for (const [title, list] of HELP_GROUPS) out.push(ui.section(title), ...helpRows(list, cmdW), "");
  out.push(`  ${c.dim("arcflare <command> --help: the options of one command.")}`);
  out.push(`  ${c.dim("Models are found in $ARCFLARE_MODELS, $LLAMA_CACHE, ~/.arcflare/models")}`);
  out.push(`  ${c.dim("and ~/llamacpp/models. The server speaks the OpenAI API on :11434.")}`);
  out.push("");
  return out.join("\n");
}

/**
 * Which model a command line asked for.
 *
 * Two things this has to get right, both of which were once wrong:
 * anything after the prompt flag is prose rather than a model name, and an
 * explicit name matching nothing is a typo — not licence to load whichever
 * model happens to sort first.
 */
function pickModel(all, argv, lastModel, promptFlag = "-p") {
  const i = argv.indexOf(promptFlag);
  const head = i > 0 ? argv.slice(1, i) : argv.slice(1);
  const wanted = head.find((a) => !a.startsWith("-"));
  const picked = wanted ? models.resolve(all, wanted) : null;
  if (wanted && !picked) return { error: `no model matching "${wanted}"` };
  return { model: picked || models.resolve(all, lastModel) || all[0] || null };
}

// ------------------------------------------------------------------- mcp ----

/** How another program should spawn our MCP server. */
function mcpSpawnSpec() {
  // `arcflare` on PATH is the readable form and survives the repo moving, but
  // a clone that was never linked has no such command — fall back to this file.
  const onPath = require("../lib/mcp/apps").onPath("arcflare");
  return onPath
    ? { command: "arcflare", args: ["mcp"] }
    : { command: process.execPath, args: [path.join(__dirname, "arcflare-mcp.js")] };
}

/** Register the machine server so harnesses pick it up without hand-editing JSON. */
async function installMcp(cfg, argv) {
  // Registering it *is* installing it, so this is the other place the question
  // belongs. `--yes` and `--no` answer it without a menu, for a script.
  const assume = argv.includes("--yes") ? true : argv.includes("--no") ? false : undefined;
  if (!(await wantMachine(cfg, { assume }))) {
    console.log(`  ${c.dim("machine server declined — nothing registered")}`);
    console.log(`  ${c.dim("change your mind with:")} arcflare mcp enable`);
    return;
  }

  const spec = mcpSpawnSpec();
  const file = argv.includes("--project")
    ? path.join(process.cwd(), ".arcflare", "mcp.json")
    : path.join(HOME, "mcp.json");

  let json = {};
  let seeded = null;
  let raw = "";
  try { raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""); json = JSON.parse(raw); }
  catch (e) {
    // A file that is there but unreadable or not valid JSON is the user's: refuse, never replace it.
    // Empty or whitespace-only (what a full disk left behind) holds nothing to lose, so it counts as missing.
    if (e.code !== "ENOENT" && !(e instanceof SyntaxError && !raw.trim())) die(`could not read ${file}: ${e.message}\n  Nothing was changed. Fix or move that file, then run this again.`);
    // Creating this file makes it the one the agent reads, and the search stops
    // at the first file that has servers — so a new file holding only ourselves
    // would silently hide every server the user already had. Carry them over.
    //
    // Only from another file of your own, though. A config found in the working
    // directory belongs to whatever repo is checked out there, and copying it
    // here would move it from `workspace` origin to `home` origin — past the
    // trust gate, permanently, for every directory you ever run in. It cannot
    // be hidden by this write in any case: the search reaches the working
    // directory first, so a repo's servers still win wherever they apply.
    const existing = require("../lib/agent/run").loadMcpConfig(process.cwd());
    const inherit = existing.origin === "home" && file === path.join(HOME, "mcp.json");
    if (inherit && existing.file !== file && Object.keys(existing.servers).length) {
      json = { mcpServers: { ...existing.servers } };
      seeded = existing.file;
    }
  }
  json.mcpServers = json.mcpServers || {};
  json.mcpServers.arcflare = spec;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");

  console.log(`  ${c.green(ui.sym.ok)} registered in ${c.dim(file)}`);
  if (seeded) {
    console.log(`  ${c.dim(`carried over ${Object.keys(json.mcpServers).length - 1} server(s) from ${seeded}`)}`);
  }
  console.log(`  ${c.dim("command:")} ${spec.command} ${spec.args.join(" ")}`);
  console.log("");
  console.log(`  ${c.dim("for Claude Code:")} claude mcp add arcflare -- ${spec.command} ${spec.args.join(" ")}`);
  console.log(`  ${c.dim("for anything else, in mcp.json:")}`);
  console.log(c.dim(`    { "mcpServers": { "arcflare": ${JSON.stringify(spec)} } }`));
}

/**
 * `arcflare mcp trust | untrust | trusted` — decide whether this directory's
 * MCP config is allowed to start processes.
 *
 * Connecting to a stdio server means spawning it, so a `.mcp.json` in a repo is
 * a list of commands that will run on this machine. It stays inert until this
 * says otherwise, and what gets recorded is the exact content approved — so the
 * question comes back if the repo changes it.
 */
async function mcpTrust(argv) {
  const trust = require("../lib/agent/trust");
  const { loadMcpConfig } = require("../lib/agent/mcp");
  const action = argv[1];

  if (action === "trusted") {
    const rows = trust.list();
    if (!rows.length) return console.log(`  ${c.dim("no directory MCP config has been trusted")}`);
    for (const r of rows) {
      console.log(`  ${c.accent(r.file)}\n    ${c.dim(`${r.servers.join(", ")} · trusted ${r.at.slice(0, 10)}`)}`);
    }
    return;
  }

  const loaded = loadMcpConfig(process.cwd());
  if (!loaded.file) die("no MCP config found here");
  if (loaded.origin !== "workspace") {
    return console.log(`  ${c.dim(`${loaded.file} is your own config — it is not gated, nothing to ${action}`)}`);
  }

  if (action === "untrust") {
    return console.log(trust.revoke(loaded.file)
      ? `  ${c.green(ui.sym.ok)} ${loaded.file} is no longer trusted`
      : `  ${c.dim(`${loaded.file} was not trusted`)}`);
  }

  // Print what is being approved. Approving a file you have not read is the
  // failure this whole mechanism exists to prevent, so the commands go on
  // screen rather than just the file name.
  console.log(`\n  ${c.bold(loaded.file)} would allow:\n`);
  for (const d of trust.describe(loaded.servers)) {
    console.log(`  ${c.accent(d.name)} ${c.dim(`(${d.kind})`)}`);
    // Secrets leaving the machine are the line to notice, so they are not dim.
    for (const l of d.lines) console.log(`    ${/^(sends|hands it)/.test(l) ? c.accent(l) : c.dim(l)}`);
  }
  if (!argv.includes("--yes") && !argv.includes("-y")) {
    if (!process.stdin.isTTY) die("not a terminal — rerun with --yes once you have read the above");
    const a = await ui.ask("Trust this config? [y/N]", "n");
    if (!/^y(es)?$/i.test(a)) return console.log(`  ${c.dim("not trusted — nothing will start")}`);
  }
  const rec = trust.trust(loaded.file, loaded.servers);
  console.log(`\n  ${c.green(ui.sym.ok)} trusted ${c.dim(rec.fingerprint)}`);
  console.log(`  ${c.dim("if the file changes, it will need trusting again")}`);
}

/**
 * `arcflare mcp login [server]` — sign in to a hosted MCP server.
 *
 * Everything up to the consent screen is automatic: discovery, dynamic client
 * registration, PKCE. The consent itself is a person clicking approve, which is
 * the whole point of it, so the browser opens and this waits.
 */
async function mcpAuth(argv) {
  const oauth = require("../lib/agent/oauth");
  const { loadMcpConfig, McpServer } = require("../lib/agent/mcp");
  const { servers, file, origin } = loadMcpConfig(process.cwd());
  const hosted = Object.entries(servers).filter(([, s]) => s && s.url);

  let name = argv[2];
  // Logging out never needs the server to still be configured: a token for a
  // server you removed is exactly the one you want gone.
  if (argv[1] === "logout" && (name === "--all" || (name && !servers[name]))) {
    if (name === "--all") {
      const gone = oauth.forgetAll();
      return console.log(gone.length
        ? `  ${c.green(ui.sym.ok)} forgot ${gone.length} sign-in(s): ${gone.join(", ")}`
        : `  ${c.dim("no stored sign-ins")}`);
    }
    return console.log(oauth.forget(name)
      ? `  ${c.green(ui.sym.ok)} forgot the credentials for ${c.accent(name)}`
      : `  ${c.dim(`nothing stored for ${name}`)}`);
  }
  if (!name) {
    if (!hosted.length) die("no hosted MCP servers in your config (they need a url)");
    if (hosted.length === 1) name = hosted[0][0];
    else {
      const pick = await ui.select("Which server?", hosted.map(([n, s]) => ({
        label: n, note: s.url, value: n,
      })));
      if (!pick) return;
      name = pick;
    }
  }
  const cfg = servers[name];
  if (!cfg || !cfg.url) die(`"${name}" is not a hosted server in ${file || "your config"}`);

  if (argv[1] === "logout") {
    console.log(oauth.forget(name)
      ? `  ${c.green(ui.sym.ok)} forgot the credentials for ${c.accent(name)}`
      : `  ${c.dim(`nothing stored for ${name}`)}`);
    return;
  }
  // A repo's own config could aim the sign-in, and the env vars in its headers,
  // at any host, so it is held to the same trust gate as starting the agent.
  const trust = require("../lib/agent/trust");
  const g = trust.gate({ file, origin, servers });
  if (g.blocked.includes(name)) die(trust.explain(g));

  console.log(`\n  ${c.bold("Signing in to")} ${c.accent(name)} ${c.dim(cfg.url)}`);
  const rec = await oauth.login({
    name,
    url: cfg.url,
    onUrl: async (url) => {
      console.log(`  ${c.dim("opening your browser — approve there, then come back")}\n`);
      console.log(`  ${c.dim(url)}\n`);
      try { require("../lib/mcp/apps").openWith(url); }
      catch { console.log(`  ${c.dim("(could not open a browser; paste the link above)")}`); }
      process.stdout.write(`  ${c.dim("waiting…")}\n`);
    },
  }).catch((e) => die(e.message));

  console.log(`  ${c.green(ui.sym.ok)} signed in ${c.dim(`scope: ${rec.scope}`)}` +
    (rec.refreshToken ? c.dim("  (refresh token stored)") : ""));

  // A token that cannot list tools is not a working connection, so prove it.
  const probe = new McpServer(name, cfg);
  try {
    await probe.start(30000);
    console.log(`  ${c.green(ui.sym.ok)} ${probe.tools.length} tools from ` +
      `${c.accent((probe.serverInfo && probe.serverInfo.name) || name)}`);
    console.log(`  ${c.dim(probe.tools.slice(0, 8).map((t) => t.name).join(", "))}`);
  } catch (e) {
    die(`signed in, but the server still refused us: ${e.message}`);
  } finally {
    probe.stop();
  }
}

// --------------------------------------------------------------- generate ----

/** `--name value` from argv, or undefined. */
function flag(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

const GEN_FLAGS_WITH_VALUES = ["--model", "-m", "--out", "-o", "--steps", "--seed", "--octree",
  "--faces", "--prompt", "-p", "--torch", "--torch-from", "--device",
  "--voice", "--ref", "--ref-text", "--lang", "--speed", "--instruct", "--file",
  "--image", "--size", "--frames", "--fps", "--guidance",
  "--style", "--shape", "--length", "--music"];

/** Positional arguments, skipping every flag and the value it takes. */
function positionals(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (GEN_FLAGS_WITH_VALUES.includes(argv[i])) { i++; continue; }
    if (argv[i].startsWith("-")) continue;
    out.push(argv[i]);
  }
  return out;
}

/** `arcflare voice [list | save <name> --like clip.wav | --describe "..." | rm <name>]`: the saved-voice library. */
function voiceCommand(argv) {
  const voices = require("../lib/gen/voices");
  const sub = argv[0] || "list";
  try {
    if (sub === "list" || sub === "ls") {
      const all = voices.list();
      if (!all.length) {
        console.log(`
  ${c.dim("No saved voices yet.")}`);
        console.log(`  arcflare voice save narrator --like clip.wav     ${c.dim("copy a voice from 3-10 s of clear speech")}`);
        console.log(`  arcflare voice save guide --describe "a calm, warm female voice"   ${c.dim("make one from words")}
`);
        return;
      }
      console.log("");
      const w = Math.max(...all.map((v) => v.name.length));
      for (const v of all) {
        const what = v.clipPath ? `copied from ${path.basename(v.clipPath)}` : `"${v.describe}"`;
        console.log(`  ${c.accent(v.name.padEnd(w))}  ${c.dim(what + (v.model ? ` · ${v.model}` : ""))}`);
      }
      console.log(`
  ${c.dim('use one: arcflare say "Hello there." --as ' + all[0].name)}
`);
      return;
    }
    if (sub === "save" || sub === "add") {
      const name = positionals(argv.slice(1))[0];
      const v = voices.save(name, {
        like: flag(argv, "--like") || flag(argv, "--ref"),
        refText: flag(argv, "--ref-text"),
        describe: flag(argv, "--describe") || flag(argv, "--instruct"),
        model: flag(argv, "--model") || flag(argv, "-m"),
        overwrite: argv.includes("--force"),
      });
      console.log(`  ${c.green(ui.sym.ok)} saved voice ${c.accent(v.name)} ${c.dim(`— arcflare say "Hello there." --as ${v.name}`)}`);
      return;
    }
    if (sub === "rm" || sub === "remove" || sub === "delete") {
      voices.remove(argv[1]);
      console.log(`  ${c.green(ui.sym.ok)} removed voice ${c.accent(String(argv[1]).toLowerCase())}`);
      return;
    }
    die("usage: arcflare voice [list | save <name> --like clip.wav | save <name> --describe \"...\" | rm <name>]");
  } catch (e) {
    die(e.message);
  }
}

/** arcflare abliterate [model]: choose a chat model and make a copy of it without its refusals. */
async function abliterateCommand(cfg, argv) {
  const abl = require("../lib/abliterate"), gen = require("../lib/gen"), hubmod = require("../lib/hub");
  const { data } = await hubmod.load({ cfg });
  const quant = flag(argv, "--quant");
  let name = argv.slice(1).find((a, i, all) => !a.startsWith("-") && !["--quant", "--torch", "--torch-from"].includes(all[i - 1]));
  if (!name) {
    if (!process.stdin.isTTY) die("usage: arcflare abliterate <model or user/repo> [--quant Q4_K_M]");
    name = await ui.select("Choose a model to abliterate", abl.choices(data.models)
      .map((m) => ({ label: m.name, hint: `${m.defaultSize} ${ui.sym.dot} ${m.license}`, value: m.slug })));
    if (!name) return;
  }
  const quantizer = abl.findQuantizer(engine.findServer(cfg.llamaServer, cfg.backend));
  let pick;
  try {
    pick = abl.resolve(name, data.models);
    abl.plan(pick.repo, { quant, quantizer });
  } catch (e) { die(e.message); }
  console.log(`\n  ${c.bold("Abliterate")} ${c.accent(pick.repo)}\n`);
  for (const l of [
    "This makes a copy of the model with its refusals removed. The original model is not changed.",
    "The copy may produce harmful, false or illegal content. For adults (18+) only, and only for lawful uses.",
    `The original model's licence still applies to the copy${pick.license ? `: ${pick.license}` : ". Read it on its Hugging Face page"}.`,
    "It downloads the original weights, and needs memory for all of them and free disk space of 3.5 times their size.",
  ]) console.log(`  ${c.accent(ui.sym.warn)} ${l}`);
  if (!argv.includes("--accept-uncensored") && process.env.ARCFLARE_ACCEPT_UNCENSORED !== "1") {
    if (!process.stdin.isTTY) die("re-run with --accept-uncensored to confirm you have read this");
    const a = await ui.ask("Type yes to continue");
    if (String(a).trim().toLowerCase() !== "yes") { console.log(`  ${c.dim("cancelled: nothing was downloaded")}`); return; }
  }
  if (!gen.installed(abl.ENV)) {
    console.log(`\n  ${c.dim("setting up Python and PyTorch, the first time only")}`);
    try {
      const { check } = await setupWithTorch(cfg, abl.ENV, argv);
      // No GPU is only slow here, so what counts is that everything imports.
      if (!gen.installed(abl.ENV)) die(`setup did not finish: ${(check.problems || []).join("; ")}`);
    } catch (e) { die(e.message); }
  }
  if (!quantizer) console.log(`  ${c.dim("this engine has no llama-quantize, so the copy will be Q8_0 (arcflare engine install adds it)")}`);
  const spin = ui.spinner("starting");
  try {
    const r = await abl.abliterate(cfg, { repo: pick.repo, quant, quantizer, onStage: (s) => spin.update(s) });
    spin.stop(`${c.green(ui.sym.ok)} refused ${r.before} of ${r.of} test requests before, ${r.after} after`);
    console.log(`    ${c.dim(r.file)}`);
    console.log(`  ${c.dim("Refusals are counted by their wording. How well it does everything else was not tested.")}`);
    console.log(`  ${c.dim(`the original weights stay in ${path.join(gen.HF_CACHE, "models--" + pick.repo.replace("/", "--"))}: delete them if you need the space`)}`);
    console.log(`  ${c.dim("next:")} ${c.accent(`arcflare run ${path.basename(r.file, ".gguf")}`)}`);
  } catch (e) {
    spin.stop(`${c.red(ui.sym.fail)} ${e.message}`);
    process.exitCode = 1;
  }
}

/** gen setup, choosing the torch build automatically unless --torch / --torch-from say otherwise. */
async function setupWithTorch(cfg, m, argv) {
  const gen = require("../lib/gen");
  let torch = flag(argv, "--torch"), torchFrom = flag(argv, "--torch-from");
  if (!torch && !torchFrom) {
    const pick = gen.autoTorch(cfg);
    torch = pick.torch;
    torchFrom = pick.torchFrom;
    console.log(`  ${c.dim(pick.why)}`);
  }
  return gen.setup(cfg, m, {
    torch, torchFrom,
    texture: argv.includes("--texture"),
    licensedTerritory: argv.includes("--licensed-territory"),
  });
}

/** Play a .wav where the user is: the OS's own player, waiting until it ends. Best effort. */
function playAudio(file) {
  const { spawnSync } = require("child_process");
  const tries = process.platform === "win32"
    ? [["powershell", ["-NoProfile", "-Command", `(New-Object Media.SoundPlayer ${JSON.stringify(file).replace(/"/g, "'")}).PlaySync()`]]]
    : process.platform === "darwin" ? [["afplay", [file]]]
    // PipeWire is the sound server on current distributions; PulseAudio and ALSA cover the rest.
    : [["pw-play", [file]], ["paplay", [file]], ["aplay", ["-q", file]], ["ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet", file]], ["mpv", ["--no-video", "--really-quiet", file]]];
  for (const [cmd, args] of tries) {
    const r = spawnSync(cmd, args, { stdio: "ignore", windowsHide: true });
    if (r.status === 0) return true;
  }
  console.log(`  ${c.dim("could not play it here; open the file instead")}`);
  return false;
}

/** First use: install a generator now instead of failing with "run setup first". */
async function ensureInstalled(cfg, m, rest) {
  const gen = require("../lib/gen");
  // First use: install it now instead of failing with "run setup first".
  if (!gen.installed(m) || !gen.findPython(cfg, m)) {
    if (rest.includes("--no-install")) die(`${m.label} is not installed — run \`arcflare gen setup ${m.id}\``);
    console.log(`\n  ${c.bold("First use of")} ${c.accent(m.label)} ${c.dim(`— installing it once (~${m.vram} GB of VRAM when running)`)}`);
    try {
      const r = await setupWithTorch(cfg, m, rest);
      const problems = (r.check && r.check.problems) || [];
      // No GPU is a warning, not a failure: on a machine without one the CPU build is the right install.
      const fatal = problems.filter((p) => !/sees no GPU/i.test(p));
      if (!r.check || (!r.check.ok && (fatal.length || !problems.length))) die(`${m.label} installed, but its check failed: ${fatal.join("; ") || "see above"}`);
      if (problems.length > fatal.length) console.log(`  ${c.dim("no GPU for this model: it will run on the CPU, which is slower")}`);
    } catch (e) {
      die(e.message);
    }
    console.log(`  ${c.green(ui.sym.ok)} installed\n`);
  }
}

async function genCommand(cfg, argv) {
  const gen = require("../lib/gen");
  const sub = argv[1];

  // `arcflare gen python <path>` — use an environment that already works.
  if (sub === "python") {
    const p = argv[2];
    if (!p) {
      const py = gen.findPython(cfg);
      console.log(py ? `  ${py.path} ${c.dim("(" + py.source + ")")}` : `  ${c.dim("none — arcflare gen setup creates one")}`);
      return;
    }
    if (!fs.existsSync(p)) die(`no such file: ${p}`);
    saveConfig({ ...cfg, genPython: path.resolve(p) });
    console.log(`  ${c.green(ui.sym.ok)} generators will run with ${c.dim(path.resolve(p))}`);
    return;
  }

  if (sub === "setup" || sub === "install") {
    const name = positionals(argv.slice(2))[0];
    const m = gen.byId(name) || (/^whisper/i.test(name) ? gen.WHISPER : null);
    if (!m) die(`unknown model. Known: ${[...gen.MODELS, gen.WHISPER].map((x) => x.id).join(", ")}`);
    console.log(`\n  ${c.bold("Setting up")} ${c.accent(m.label)}\n`);
    let r;
    try {
      r = await setupWithTorch(cfg, m, argv);
    } catch (e) {
      die(e.message);
    }
    const ch = r.check;
    console.log("");
    console.log(`  ${c.green(ui.sym.ok)} python  ${c.dim(r.python.path)}`);
    if (ch.torch) {
      console.log(`  ${ch.device === "cpu" ? c.dim(ui.sym.dot) : c.green(ui.sym.ok)} torch   ${c.dim(`${ch.torch} · ${ch.device}` +
        (ch.device_name ? ` · ${ch.device_name}` : "") + (ch.vram_free_gb ? ` · ${ch.vram_free_gb} GB free` : ""))}`);
    }
    for (const p of ch.problems || []) console.log(`  ${c.red("!")} ${p}`);
    if (!ch.torch) {
      console.log(`\n  ${c.dim("torch is not installed. Pick the build for your GPU:")}`);
      console.log(`    arcflare gen setup ${m.id} --torch cuda   ${c.dim("NVIDIA")}`);
      console.log(`    arcflare gen setup ${m.id} --torch cpu    ${c.dim("no GPU (slow)")}`);
      console.log(`    arcflare gen setup ${m.id} --torch-from <python>  ${c.dim("borrow GPU torch from another env (AMD on Windows)")}`);
    }
    if (ch.ok && m === gen.WHISPER) console.log(`\n  ${c.green(ui.sym.ok)} ready ${c.dim("— the hub uses it after each call from an agent")}`);
    else if (ch.ok) {
      const example = { tts: `arcflare gen tts "hello there" -m ${m.id}`, image: `arcflare gen image "a boat at sunrise" -m ${m.id}`, video: `arcflare gen video "a boat at sunrise" -m ${m.id}`,
        "3d": `arcflare gen 3d photo.png -m ${m.id}` }[gen.kindOf(m)];
      console.log(`\n  ${c.green(ui.sym.ok)} ready — ${c.accent(example)}`);
    }
    return;
  }

  if (sub === "check" || sub === "doctor") {
    const m = gen.byId(positionals(argv.slice(2))[0]);
    if (!m) die("unknown model");
    const ch = await gen.check(cfg, m);
    console.log(JSON.stringify(ch, null, 2));
    return;
  }

  if (sub === "3d" || sub === "mesh") {
    const rest = argv.slice(2);
    const image = positionals(rest)[0];
    const prompt = flag(rest, "--prompt") || flag(rest, "-p");
    const model = flag(rest, "--model") || flag(rest, "-m") || cfg.genModel || gen.DEFAULT_MODEL;
    const m = gen.byId(model);
    if (!m) die(`unknown model "${model}". Known: ${gen.MODELS.map((x) => x.id).join(", ")}`);
    try {
      gen.checkGenerate({ model: m.id, image, prompt, texture: rest.includes("--texture"), seed: flag(rest, "--seed") });
    } catch (e) { die(e.message); }
    if (!gen.weightsPresent(m)) {
      console.log(`  ${c.dim(`${m.label} weights are not downloaded yet — the first run fetches them from ${m.hf}`)}`);
    }
    const spin = ui.spinner(`${m.label} · starting`);
    const t0 = Date.now();
    let r;
    try {
      r = await gen.generate(cfg, {
        model: m.id, image, prompt,
        out: flag(rest, "--out") || flag(rest, "-o"),
        steps: flag(rest, "--steps"), seed: flag(rest, "--seed"),
        octree: flag(rest, "--octree"), faces: flag(rest, "--faces"),
        device: flag(rest, "--device"),
        texture: rest.includes("--texture"),
        removeBackground: !rest.includes("--keep-background"),
        onEvent: (ev) => {
          if (ev.event === "stage") spin.update(`${m.label} · ${ev.stage} · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
          if (ev.event === "info" && ev.device === "cpu") spin.update(`${m.label} · on the CPU — this will be slow`);
        },
      });
    } catch (e) {
      spin.stop(`${c.red(ui.sym.fail)} ${e.message}`);
      if (e.stderr) console.log(c.dim(e.stderr.split("\n").slice(-12).map((l) => "    " + l).join("\n")));
      process.exitCode = 1;
      return;
    }
    spin.stop(`${c.green(ui.sym.ok)} ${r.file}`);
    console.log(`  ${c.dim(`${r.faces != null ? r.faces.toLocaleString() + " faces · " : ""}` +
      `${ui.fmtBytes(r.bytes)} · ${(r.ms / 1000).toFixed(1)}s total` +
      (r.shape_seconds ? ` · ${r.shape_seconds}s shape` : "") + ` · ${r.device || ""}`)}`);
    return;
  }

  if (sub === "image" || sub === "picture") {
    const rest = argv.slice(2);
    const opts = {
      model: flag(rest, "--model") || flag(rest, "-m") || cfg.imageModel, prompt: positionals(rest).join(" ") || flag(rest, "--prompt") || flag(rest, "-p"),
      size: flag(rest, "--size"), steps: flag(rest, "--steps"), seed: flag(rest, "--seed"),
      out: flag(rest, "--out") || flag(rest, "-o"), device: flag(rest, "--device"),
    };
    // Refuse a bad request before a first-use install that downloads gigabytes.
    let m;
    try { m = gen.checkImage(opts).m; } catch (e) { die(e.message); }
    if (!gen.weightsPresent(m)) {
      if (m.gated) console.log(`  ${c.accent("!")} ${c.dim(`${m.label} is ${m.gated}: https://huggingface.co/${m.hf}`)}`);
      console.log(`  ${c.dim(`${m.label} weights are not downloaded yet — the first run fetches them from ${m.hf}`)}`);
    }
    await ensureInstalled(cfg, m, rest);
    const spin = ui.spinner(`${m.label} · starting`);
    const t0 = Date.now();
    try {
      const r = await gen.image(cfg, {
        ...opts,
        onEvent: (ev) => {
          if (ev.event === "stage") spin.update(`${m.label} · ${ev.stage}${ev.step != null ? ` ${ev.step}/${ev.steps}` : ""} · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
          if (ev.event === "info" && ev.device === "cpu") spin.update(`${m.label} · on the CPU — this will be very slow`);
        },
      });
      spin.stop(`${c.green(ui.sym.ok)} ${r.file}`);
      console.log(`  ${c.dim(`${r.width}x${r.height} · seed ${r.seed} · ${ui.fmtBytes(r.bytes)} · made in ${(r.ms / 1000).toFixed(1)}s · ${r.device || ""}`)}`);
    } catch (e) {
      spin.stop(`${c.red(ui.sym.fail)} ${e.message}`);
      if (e.stderr) console.log(c.dim(e.stderr.split("\n").slice(-12).map((l) => "    " + l).join("\n")));
      process.exitCode = 1;
    }
    return;
  }

  if (sub === "video" || sub === "clip") {
    const rest = argv.slice(2);
    const prompt = positionals(rest).join(" ") || flag(rest, "--prompt") || flag(rest, "-p");
    const image = flag(rest, "--image");
    const named = flag(rest, "--model") || flag(rest, "-m");
    const m = gen.byId(named || cfg.videoModel || gen.DEFAULT_VIDEO, "video");
    if (!m || gen.kindOf(m) !== "video") {
      die(`unknown video model "${named}". Known: ${gen.MODELS.filter((x) => gen.kindOf(x) === "video").map((x) => x.id).join(", ")}`);
    }
    // Refuse a bad request before a first-use install that downloads gigabytes.
    try {
      gen.checkVideo({ model: m.id, prompt, image, size: flag(rest, "--size"), frames: flag(rest, "--frames"), steps: flag(rest, "--steps"),
        fps: flag(rest, "--fps"), guidance: flag(rest, "--guidance"), seed: flag(rest, "--seed") });
    } catch (e) { die(e.message); }
    if (m.licenseWarning) console.log(`  ${c.red("!")} ${c.dim(`${m.label}: ${m.licenseWarning} (${m.license})`)}`);
    await ensureInstalled(cfg, m, rest);
    if (!gen.weightsPresent(m)) {
      console.log(`  ${c.dim(`${m.label} weights are not downloaded yet — the first run fetches them from ${m.hf}`)}`);
    }
    const spin = ui.spinner(`${m.label} · starting`);
    const t0 = Date.now();
    let r;
    try {
      r = await gen.video(cfg, {
        model: m.id, prompt, image,
        out: flag(rest, "--out") || flag(rest, "-o"),
        size: flag(rest, "--size"), frames: flag(rest, "--frames"), fps: flag(rest, "--fps"),
        steps: flag(rest, "--steps"), guidance: flag(rest, "--guidance"), seed: flag(rest, "--seed"),
        device: flag(rest, "--device"),
        onEvent: (ev) => {
          if (ev.event === "stage") {
            spin.update(`${m.label} · ${ev.stage}${ev.step != null ? ` ${ev.step}/${ev.steps}` : ""} · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
          }
          if (ev.event === "info" && ev.device === "cpu") spin.update(`${m.label} · on the CPU — this will take hours`);
        },
      });
    } catch (e) {
      spin.stop(`${c.red(ui.sym.fail)} ${e.message}`);
      if (e.stderr) console.log(c.dim(e.stderr.split("\n").slice(-12).map((l) => "    " + l).join("\n")));
      process.exitCode = 1;
      return;
    }
    spin.stop(`${c.green(ui.sym.ok)} ${r.file}`);
    console.log(`  ${c.dim(`${r.seconds}s · ${r.frames} frames · ${r.width}x${r.height} at ${r.fps} fps · ` +
      `${ui.fmtBytes(r.bytes)} · made in ${(r.ms / 1000).toFixed(1)}s · ${r.device || ""}`)}`);
    return;
  }

  if (sub === "edit") {
    const editor = require("../lib/gen/edit");
    const rest = argv.slice(2);
    const opts = { words: [...positionals(rest), flag(rest, "--prompt") || flag(rest, "-p") || ""], style: flag(rest, "--style"), shape: flag(rest, "--shape"), length: flag(rest, "--length"),
      music: flag(rest, "--music"), out: flag(rest, "--out") || flag(rest, "-o") };
    // Before a model is loaded: a request that cannot work, or no ffmpeg.
    try { editor.checkEdit(opts); await editor.abilities(); } catch (e) { die(e.message); }
    const all = models.discover({ meta: true });
    const want = flag(rest, "--model") || flag(rest, "-m");
    const m = want ? models.resolve(all, want) : models.resolve(all, cfg.lastModel) || all[0];
    if (!m) die(want ? `no model matching "${want}"` : "editing needs a chat model on this computer: arcflare shop shows what fits");
    let port, id;
    try { ({ port, id } = await loadQuietly(cfg, m, (t) => console.log(`  ${c.dim(t)}`))); } catch (e) { die(e.message); }
    if (!m.mmproj) console.log(`  ${c.dim(`${displayName(m)} cannot see pictures, so it chooses by file name, length, movement and sound. A vision model (-m) also looks at each shot.`)}`);
    const spin = ui.spinner("starting");
    const t0 = Date.now();
    // Ctrl+C ends the edit in order, so that its temporary files go too.
    const stop = new AbortController();
    process.once("SIGINT", () => stop.abort());
    let r;
    try {
      r = await editor.edit({ ...opts, signal: stop.signal, sees: Boolean(m.mmproj),
        // Thinking first would use up the room for the plan.
        ask: (messages, options) => chatOnce(port, id, messages, () => {}, { ...options, chat_template_kwargs: { enable_thinking: false } }, { signal: stop.signal }),
        onStage: (s) => spin.update(`${s} ${ui.sym.dot} ${((Date.now() - t0) / 1000).toFixed(0)}s`) });
    } catch (e) {
      spin.stop(`${c.red(ui.sym.fail)} ${stop.signal.aborted ? "stopped: no video was made" : e.message}`);
      process.exitCode = 1;
      return;
    }
    spin.stop(`${c.green(ui.sym.ok)} ${r.file}`);
    console.log(`  ${c.dim(`${r.seconds.toFixed(1)}s ${ui.sym.dot} ${r.width}x${r.height} at ${r.fps} fps ${ui.sym.dot} ${ui.fmtBytes(r.bytes)} ${ui.sym.dot} ${r.plan.style} style ${ui.sym.dot} made in ${((Date.now() - t0) / 1000).toFixed(0)}s`)}`);
    if (r.plan.title) console.log(`  title: ${r.plan.title}`);
    for (const p of r.pieces) console.log(`  ${p.at.toFixed(1).padStart(6)}s  ${path.basename(p.shot.clip.file)} ${c.dim(`from ${p.from.toFixed(1)}s for ${p.secs.toFixed(1)}s${p.speed !== 1 ? ` at ${p.speed}x` : ""}`)}${p.caption ? `  "${p.caption}"` : ""}${p.shot.seen ? `  ${c.dim(p.shot.seen.length > 70 ? p.shot.seen.slice(0, 67) + "..." : p.shot.seen)}` : ""}`);
    if (r.found > r.shots) console.log(`  ${c.dim(`the clips have ${r.found} shots; the model chose from the ${r.shots} longest`)}`);
    if (r.noText) console.log(`  ${c.red("!")} ${c.dim("your ffmpeg has no drawtext filter, so the title and captions are left out")}`);
    console.log(`  ${c.dim("your clips are not changed")}`);
    return;
  }

  if (sub === "tts" || sub === "say" || sub === "speak") {
    const rest = argv.slice(2);
    const file = flag(rest, "--file");
    let text = positionals(rest).join(" ");
    if (file) {
      if (!fs.existsSync(file)) die(`no such file: ${file}`);
      text = fs.readFileSync(file, "utf8");
    }
    // Plain words for the two things people want: copy a voice (--like clip.wav) or describe one (--describe "...").
    // --as <name>: a saved voice (arcflare voice save) fills in the rest; flags given here still win.
    let saved = {};
    if (flag(rest, "--as")) {
      try { saved = require("../lib/gen/voices").toSpeak(require("../lib/gen/voices").get(flag(rest, "--as"))); } catch (e) { die(e.message); }
    }
    const ref = flag(rest, "--like") || flag(rest, "--ref") || saved.ref;
    const describe = flag(rest, "--describe") || flag(rest, "--instruct") || saved.instruct;
    const named = flag(rest, "--model") || flag(rest, "-m") || saved.model;
    const m = named ? gen.byId(named, "tts") : gen.pickSpeechModel(cfg, { ref, describe });
    if (!m || gen.kindOf(m) !== "tts") {
      die(`unknown speech model "${named}". Known: ${gen.MODELS.filter((x) => gen.kindOf(x) === "tts").map((x) => x.id).join(", ")}`);
    }
    if (!named && m.id !== (cfg.ttsModel || gen.DEFAULT_TTS)) {
      console.log(`  ${c.dim(`using ${m.label} — it ${ref && describe ? "clones and restyles a voice" : ref ? "copies a voice from a clip" : "designs a voice from a description"}`)}`);
    }
    // Refuse a bad request before a first-use install that downloads gigabytes.
    try {
      gen.checkSpeak({ model: m.id, text, ref, refText: flag(rest, "--ref-text") || saved.refText, instruct: describe,
        voice: flag(rest, "--voice"), seed: flag(rest, "--seed") });
    } catch (e) { die(e.message); }
    if (m.nonCommercial) console.log(`  ${c.red("!")} ${c.dim(`${m.label}'s weights are licensed for non-commercial use only (${m.license})`)}`);
    await ensureInstalled(cfg, m, rest);
    if (!gen.weightsPresent(m)) {
      console.log(`  ${c.dim(`${m.label} weights are not downloaded yet — the first run fetches them from ${m.hf}`)}`);
    }
    const spin = ui.spinner(`${m.label} · starting`);
    const t0 = Date.now();
    let r;
    try {
      r = await gen.speak(cfg, {
        model: m.id, text,
        out: flag(rest, "--out") || flag(rest, "-o"),
        voice: flag(rest, "--voice"),
        ref,
        refText: flag(rest, "--ref-text") || saved.refText,
        lang: flag(rest, "--lang"),
        speed: flag(rest, "--speed"),
        instruct: describe,
        seed: flag(rest, "--seed"),
        device: flag(rest, "--device"),
        onEvent: (ev) => {
          if (ev.event === "stage") spin.update(`${m.label} · ${ev.stage} · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
          if (ev.event === "info" && ev.device === "cpu") spin.update(`${m.label} · on the CPU`);
        },
      });
    } catch (e) {
      spin.stop(`${c.red(ui.sym.fail)} ${e.message}`);
      if (e.stderr) console.log(c.dim(e.stderr.split("\n").slice(-12).map((l) => "    " + l).join("\n")));
      process.exitCode = 1;
      return;
    }
    spin.stop(`${c.green(ui.sym.ok)} ${r.file}`);
    console.log(`  ${c.dim(`${r.seconds}s of audio · ${(r.sample_rate / 1000).toFixed(1)} kHz · ` +
      `${ui.fmtBytes(r.bytes)} · made in ${(r.ms / 1000).toFixed(1)}s · ${r.device || ""}`)}`);
    if (rest.includes("--play")) playAudio(r.file);
    return;
  }

  if (sub === "default") {
    const m = gen.byId(argv[2]);
    if (!m) die("unknown model");
    const kind = gen.kindOf(m);
    saveConfig({ ...cfg, [{ tts: "ttsModel", video: "videoModel", image: "imageModel" }[kind] || "genModel"]: m.id });
    console.log(`  ${c.green(ui.sym.ok)} default ${{ tts: "speech model", video: "video model", image: "image model" }[kind] || "generator"} ${c.accent(m.id)}`);
    return;
  }

  if (sub && !sub.startsWith("-") && !["list", "ls"].includes(sub)) die(`unknown command "gen ${sub}". Use: arcflare gen image, video, edit, 3d, tts, setup, check, default or list`);

  // `arcflare gen` — the table, one section per kind.
  const rows = gen.status(cfg);
  const py = gen.findPython(cfg);
  const defs = { "3d": cfg.genModel || gen.DEFAULT_MODEL, tts: cfg.ttsModel || gen.DEFAULT_TTS, video: cfg.videoModel || gen.DEFAULT_VIDEO, image: cfg.imageModel || gen.DEFAULT_IMAGE };
  const w = Math.max(...rows.map((r) => r.id.length));
  const sections = [
    ["3d", "3D generation", "image → mesh", "arcflare gen 3d photo.png"],
    ["tts", "Speech", "text → .wav", 'arcflare gen tts "hello there"'],
    ["image", "Pictures", "text → .png", 'arcflare gen image "a boat at sunrise"'],
    ["video", "Video", "text or image → .mp4", 'arcflare gen video "a boat at sunrise"'],
  ];
  for (const [kind, title, what, example] of sections) {
    console.log(`\n  ${c.bold(title)} ${c.dim(what + ", on this machine")}\n`);
    for (const r of rows.filter((x) => x.kind === kind)) {
      const ready = r.repoPresent && r.python;
      const mark = ready ? (r.weights ? c.green(ui.sym.ok) : c.accent("·")) : c.dim(ui.sym.dot);
      const state = !ready ? "not installed" : r.weights ? "ready" : "installed · weights download on first run";
      const id = r.id.padEnd(w);
      const vram = `~${r.vram} GB` + (r.texture ? ` (${r.textureVram} textured)` : "") + (r.cloning ? " · clones" : "");
      console.log(`  ${mark} ${r.id === defs[kind] ? c.accent(id) : id}  ` +
        c.dim(`${r.params.padEnd(5)} ${vram.padEnd(20)} ${state}`));
      console.log(`    ${c.dim(r.note)}`);
    }
    console.log(`\n  ${c.dim("setup:")} arcflare gen setup ${defs[kind]}   ${c.dim("· run:")} ${example}`);
  }
  const wh = gen.WHISPER;
  const heard = gen.installed(wh) && gen.weightsPresent(wh) && gen.findPython(cfg, wh);
  console.log(`\n  ${c.bold("Speech to text")} ${c.dim("recording of a call → text, after the call")}\n`);
  console.log(`  ${heard ? c.green(ui.sym.ok) : c.dim(ui.sym.dot)} ${wh.id.padEnd(w)}  ${c.dim(`${wh.params.padEnd(5)} ${`~${wh.vram} GB`.padEnd(20)} ${heard ? "ready" : `not installed (${wh.download} download)`}`)}`);
  console.log(`    ${c.dim(wh.note)}`);
  console.log(`\n  ${c.dim("setup:")} arcflare gen setup ${wh.id}`);
  console.log(`\n  ${c.dim("python")} ${py ? c.dim(py.path) : c.dim("none yet")} ${c.dim("· speech models keep their own envs in ~/.arcflare/gen/envs")}\n`);
}

// ----------------------------------------------------------------- update ----

/** One line under a banner when there is something newer, like Claude Code does. */
function updateBanner(cfg) {
  const n = require("../lib/update").notice(cfg);
  if (n) console.log(`  ${c.accent("↑")} ${n.text} ${c.dim("· /update or arcflare update")}\n`);
}

/** `/update` inside a session: shows what is new; `/update --yes` installs it. */
async function slashUpdate(line) {
  await require("../lib/update").slash(line, c);
}

/** arcflare rust: download the Rust version, to try beside this one. arcflare rust remove deletes it. */
async function rustCommand(argv) {
  const rust = require("../lib/rust"), dl = require("../lib/download");
  if (argv[1] === "remove") {
    try { rust.remove(); } catch (e) { die(e.message); }
    return console.log(`  ${c.green(ui.sym.ok)} the Rust version is removed`);
  }
  if (argv[1]) die("usage: arcflare rust, or arcflare rust remove");
  const spin = ui.spinner("finding the Rust version");
  let step = "";
  try {
    const exe = await rust.install({
      onStep: (t) => { step = t; spin.update(t); },
      onProgress: (p) => spin.update(`${step}  ${dl.progressText(p, ui.fmtBytes)}`),
    });
    spin.stop(`${c.green(ui.sym.ok)} the Rust version of ${VERSION} is here, to try: arcflare itself stays as it is`);
    console.log(`  ${c.dim("try")}     ${process.platform === "win32" && /\s/.test(exe) ? `& "${exe}"` : /\s/.test(exe) ? `"${exe}"` : exe} ls`);
    console.log(`  ${c.dim("it does")} ls, ps, run, serve, stop and pull; the rest still goes to Node.js`);
    console.log(`  ${c.dim("remove")}  arcflare rust remove`);
  } catch (e) {
    spin.stop(`${c.red(ui.sym.fail)} ${e.message}`);
    process.exitCode = 1;
  }
}

/** arcflare arcproof: install or update the compiler of ArcProof. arcflare arcproof status only looks, and remove deletes it. */
async function arcproofCommand(argv) {
  const ap = require("../lib/arcproof-install");
  if (argv[1] === "remove") {
    try {
      const kept = ap.remove();
      console.log(`  ${c.green(ui.sym.ok)} ArcProof is removed`);
      if (kept.length) console.log(`  ${c.dim(`you had changed these, so they are still there: ${kept.join(", ")}`)}`);
    } catch (e) { die(e.message); }
    return;
  }
  const st = ap.status();
  if (argv[1] === "status") {
    if (!st.installed) return console.log(`  ArcProof is not installed ${c.dim("· arcflare arcproof gets it")}`);
    return console.log(`  ArcProof ${st.version || "is here, put there by hand, so its version is not known"} ${c.dim(st.compiler)}`);
  }
  if (argv[1]) die("usage: arcflare arcproof, arcflare arcproof status, or arcflare arcproof remove");
  if (!st.installed) console.log(`  ${c.dim(`ArcProof is ArcFlare's own language. This gets its compiler and its guide from ${ap.SOURCE.page}`)}`);
  await installArcproof(ap);
}

async function installArcproof(ap) {
  const dl = require("../lib/download");
  const spin = ui.spinner("looking for the newest ArcProof");
  let step = "";
  try {
    const r = await ap.install({
      onStep: (t) => { step = t; spin.update(t); },
      onProgress: (p) => spin.update(`${step}  ${dl.progressText(p, ui.fmtBytes)}`),
    });
    spin.stop(`${c.green(ui.sym.ok)} ArcProof ${r.version} ${!r.changed ? "is here, and it is the newest" : r.before.version ? `is installed (it was ${r.before.version})` : "is installed"}`);
    if (r.kept) console.log(`  ${c.dim("your own files that were in its place are now in")} ${r.kept}`);
    if (r.changed && !r.before.installed) console.log(`  ${c.dim("The models now write new programs in it. To switch that off:")} arcflare skills off arcproof`);
  } catch (e) {
    spin.stop(`${c.red(ui.sym.fail)} ${e.message}`);
    process.exitCode = 1;
  }
}

/** The part of `arcflare update` for ArcProof: only when it is here already. */
async function updateArcproof(ap) {
  const st = ap.status();
  if (!st.installed) return;
  try {
    const rel = await ap.latest();
    if (ap.isNewer(rel, st)) return await installArcproof(ap);
    if (st.byHand && rel && rel.program) console.log(`  ${c.dim(`ArcProof ${rel.version} is out. Yours was put there by hand, so it stays. To change to the release:`)} arcflare arcproof`);
  } catch (e) { console.log(`  ${c.dim(`ArcProof: ${e.message}`)}`); }
}

async function updateCommand(cfg, argv) {
  const upd = require("../lib/update");
  const arcproof = require("../lib/arcproof-install"); // now, because an update changes the files on disk

  // The detached background check: no output, ever — nobody is reading it.
  if (argv.includes("--check-quiet")) {
    const rec = await upd.check();
    upd.writeCache(rec);
    return;
  }
  if (argv.includes("--off") || argv.includes("--on")) {
    const on = argv.includes("--on");
    saveConfig({ ...cfg, updateCheck: on });
    console.log(`  ${c.green(ui.sym.ok)} update checks ${on ? "on" : "off"}`);
    return;
  }
  if (argv.includes("--pack")) {
    const dir = flag(argv, "--pack") && !flag(argv, "--pack").startsWith("-") ? flag(argv, "--pack") : process.cwd();
    try {
      const file = await upd.pack(dir);
      console.log(`  ${c.green(ui.sym.ok)} ${file}`);
      console.log(`  ${c.dim("carry it to the offline machine and run:")} arcflare update --from "${path.basename(file)}"`);
    } catch (e) { die(e.message); }
    return;
  }
  if (argv.includes("--check")) {
    const spin = ui.spinner("checking for updates");
    const rec = await upd.check();
    upd.writeCache(rec);
    if (rec.offline) return spin.stop(`${c.dim(ui.sym.dot)} offline (${rec.error}) — you have ${VERSION}`);
    spin.stop(rec.available
      ? `${c.accent("↑")} update available: ${upd.compareVersions(rec.latest, VERSION) > 0 ? `${VERSION} → ${rec.latest}` : "new commits on main"} · arcflare update`
      : `${c.green(ui.sym.ok)} up to date (${VERSION})`);
    const st = arcproof.status();
    if (rec.arcproof && st.byHand) console.log(`  ArcProof ${rec.arcproof.latest} is out ${c.dim("· yours was put there by hand · arcflare arcproof changes to the release")}`);
    else if (rec.arcproof && upd.compareVersions(rec.arcproof.latest, st.version) > 0) console.log(`  ${c.accent("↑")} ArcProof ${st.version} → ${rec.arcproof.latest} · arcflare update`);
    return;
  }

  const from = flag(argv, "--from");
  const source = flag(argv, "--source");
  const yes = argv.includes("--yes") || argv.includes("-y");
  console.log(`\n  ${c.bold("Updating ArcFlare")} ${c.dim(`${VERSION} · ${upd.installKind()} install`)}`);
  const r = await upd.apply({
    from, source, yes,
    // Show exactly what is about to run with your privileges, then ask.
    confirm: async (preview) => {
      for (const l of upd.describePreview(preview)) console.log(l);
      if (!process.stdin.isTTY) {
        console.log(`  ${c.dim("not a terminal — rerun with --yes to install")}`);
        return false;
      }
      return /^y(es)?$/i.test(await ui.ask("Install this update? [y/N]", "n"));
    },
  });
  if (r.cancelled) return console.log(`  ${c.dim(r.message)}`);
  if (!r.ok) {
    console.log(`  ${c.red(ui.sym.fail)} ${r.message}`);
    if (r.offlineHint) {
      console.log(`\n  ${c.dim("No network? Update from a copy instead:")}`);
      console.log(`    ${c.dim("on a connected machine:")}  arcflare update --pack`);
      console.log(`    ${c.dim("here:")}                    arcflare update --from <file.tgz | folder>`);
    }
    await offerFailureReport("update", r.message);
    process.exitCode = 1;
    return;
  }
  console.log(`  ${c.green(ui.sym.ok)} ${r.message}\n`);
  if (!from) await updateArcproof(arcproof);
  if (fs.existsSync(require("../lib/rust").program())) console.log(`  ${c.dim("The Rust version is still the one from before. For the new one:")} arcflare rust\n`);
}

// ----------------------------------------------------------------- report ----

/**
 * `arcflare report` — send a bug, complaint or idea to arcflare.net/report.
 * Flags for scripts, prompts for people. Version and OS are filled in.
 */
async function reportCommand(argv) {
  const rep = require("../lib/report");
  const interactive = process.stdin.isTTY && !flag(argv, "--title");
  let kind = flag(argv, "--kind");
  let where = flag(argv, "--where");
  let title = flag(argv, "--title");
  let body = flag(argv, "--body");
  const contact = flag(argv, "--contact");
  if (interactive) {
    console.log(`\n  ${c.bold("Report a problem")} ${c.dim("· goes to the private report list at arcflare.net (read by the developer, not published) — no keys or personal details")}\n`);
    kind = kind || await ui.select("What is it?", rep.KINDS.map((k) => ({ label: k, value: k })));
    if (!kind) return;
    where = where || await ui.select("Where?", rep.WHERES.map((w) => ({ label: w, value: w })));
    if (!where) return;
    title = title || await ui.ask("Title (one line)");
    body = body || await ui.ask("What happened? (expected vs. actual, error text)");
  }
  const v = rep.validate({ kind, where, title, body, contact, version: VERSION });
  if (v.error) die(`${v.error}${interactive ? "" : " — usage: arcflare report --title \"…\" --body \"…\" [--kind bug] [--where cli]"}`);
  const spin = ui.spinner("sending");
  const r = await rep.send(v.payload);
  spin.stop(rep.outcome(r, c));
  if (!r.ok && !r.issue) process.exitCode = 1;
}

/**
 * After a failure that is probably our bug: offer to send it. Never silent —
 * it asks first (and only on a terminal), and the text is scrubbed of the
 * home folder and user name before it goes anywhere.
 */
async function offerFailureReport(what, error) {
  if (!process.stdin.isTTY || process.env.ARCFLARE_NO_REPORT_PROMPT) return;
  const rep = require("../lib/report");
  const v = rep.failureReport({ what, error, version: VERSION });
  if (v.error) return;
  console.log(`\n  ${c.dim("This may be a bug in ArcFlare. It would send:")}\n    ${c.dim(v.payload.body.split("\n").join("\n    "))}`);
  if (!/^y(es)?$/i.test(await ui.ask("Send this as a bug report? [y/N]", "n"))) return;
  const r = await rep.send(v.payload);
  console.log(`  ${rep.outcome(r, c)}`);
}

/** `/report <what happened>` in a session: one line, sent as a CLI bug. */
async function slashReport(line) {
  const rep = require("../lib/report");
  const text = line.replace(/^\/report\s*/, "").trim();
  if (!text) return console.log(`  ${c.dim("usage: /report <what went wrong>  · or run")} arcflare report ${c.dim("for the full form")}`);
  const title = (text.split(/(?<=[.!?])\s/)[0] || text).slice(0, 120);
  const v = rep.validate({ kind: "bug", where: "cli", title, body: text, version: VERSION });
  if (v.error) return console.log(`  ${c.red(ui.sym.fail)} ${v.error}`);
  const r = await rep.send(v.payload);
  console.log(`  ${rep.outcome(r, c)}`);
}

// ---------------------------------------------------------------- harness ----

/** `arcflare harness update <id|all>` — update the coding agents themselves. */
async function harnessCommand(argv) {
  const hu = require("../lib/harness-update");
  if (argv[1] !== "update") {
    console.log(`  ${c.dim("usage:")} arcflare harness update <${hu.targets().map((t) => t.id).join("|")}|all> [--dry-run]`);
    return;
  }
  const dry = argv.includes("--dry-run") || argv.includes("-n");
  const want = argv.slice(2).find((a) => !a.startsWith("-")) || "all";
  const rows = hu.targets().filter((t) => want === "all" || t.id === want);
  if (!rows.length) die(`unknown harness "${want}"`);
  let failed = 0;
  for (const t of rows) {
    const p = hu.plan(t.id, t.bin);
    if (p.skip) {
      if (want !== "all" || p.skip !== "not installed") console.log(`  ${c.dim(ui.sym.dot)} ${t.label} ${c.dim(`— ${p.skip}`)}`);
      continue;
    }
    console.log(`\n  ${c.bold(t.label)} ${c.dim("→")} ${c.accent(p.show)}`);
    if (dry) continue;
    const r = await hu.runPlan(p);
    if (r.code === 0) console.log(`  ${c.green(ui.sym.ok)} ${t.label} updated`);
    else { failed++; console.log(`  ${c.red(ui.sym.fail)} ${t.label} ${c.dim(r.error || `exit ${r.code}`)}`); }
  }
  if (failed) process.exitCode = 1;
}

// -------------------------------------------------------------- uninstall ----

/**
 * `arcflare uninstall` (or `delete`): wipe ArcFlare off this machine.
 * Shows everything first; asks for the word "delete"; `--dry-run` only shows.
 */
async function uninstallCommand(cfg, argv) {
  const un = require("../lib/uninstall");
  const upd = require("../lib/update");
  const dry = argv.includes("--dry-run") || argv.includes("-n");
  const kind = upd.installKind();
  const plan = un.survey({
    withModels: argv.includes("--models"),
    modelRoots: models.roots(),
    harnesses: harness.list().map((h) => harness.byId(h.id)).filter(Boolean),
    install: { kind, root: upd.ROOT },
  });
  const keepCli = argv.includes("--keep-cli");

  console.log(`\n  ${c.bold(dry ? "Uninstall ArcFlare — dry run, nothing will change" : "Uninstall ArcFlare")}\n`);
  if (!plan.homeOk && plan.remove.length) {
    die(`${plan.home} does not look like an ArcFlare folder (ARCFLARE_HOME?) — refusing to touch it`);
  }

  const st = await engine.status(cfg.port || DEFAULT_PORT).catch(() => ({ running: false }));
  console.log(`  ${c.red("delete")}`);
  if (st.running) console.log(`    ${c.dim("stop")}  the running llama-server`);
  for (const i of plan.remove) {
    console.log(`    ${ui.fmtBytes(i.bytes).padStart(9)}  ${i.path} ${c.dim("· " + i.what)}`);
  }
  if (!keepCli) {
    console.log(`    ${"".padStart(9)}  the arcflare command ${c.dim(kind === "git"
      ? `(npm unlink; your clone at ${upd.ROOT} is left for you to delete)`
      : "(npm rm -g arcflare)")}`);
  }
  console.log(`    ${c.bold(ui.fmtBytes(plan.totalBytes).padStart(9))}  total`);

  if (plan.keep.length) {
    console.log(`\n  ${c.green("keep")}`);
    for (const k of plan.keep) console.log(`    ${ui.fmtBytes(k.bytes).padStart(9)}  ${k.path}\n               ${c.dim(k.why)}`);
  }
  if (plan.configs.length) {
    console.log(`\n  ${c.accent("left as they are")} ${c.dim("— other programs' settings that mention ArcFlare")}`);
    for (const h of plan.configs) {
      console.log(`    ${h.label.padEnd(10)} ${h.file}` + (h.noneBefore ? `\n               ${c.dim("there was no file before ArcFlare, so there is nothing to restore")}` : h.backup ? `\n               ${c.dim(`backup from before ArcFlare: ${h.backup}`)}` : ""));
    }
    console.log(`    ${c.dim("Hermes keeps its own settings: `hermes config` to change its model provider")}`);
  }
  console.log(`    ${c.dim("Claude Code: if you added the machine server, `claude mcp remove arcflare`")}`);

  if (dry) { console.log(`\n  ${c.dim("dry run — run without --dry-run to delete")}\n`); return; }

  if (!argv.includes("--yes")) {
    if (!process.stdin.isTTY) die("not a terminal — pass --yes to confirm, or --dry-run to look");
    console.log("");
    const typed = await ui.ask(`Type ${c.red("delete")} to remove all of the above`);
    if (typed !== "delete") { console.log(`  ${c.dim("nothing changed")}\n`); return; }
  }

  if (st.running) engine.stop();
  const failed = un.execute(plan, {
    removeCli: !keepCli,
    npm: upd.npmCommand,
    log: (p) => process.stdout.write(`  ${c.dim("removing")} ${p}\n`),
  });
  if (failed.length) {
    console.log(`\n  ${c.red(ui.sym.fail)} ${failed.length} item(s) could not be removed:`);
    for (const f of failed) console.log(`    ${f.path} ${c.dim(f.error)}`);
    process.exitCode = 1;
  }
  console.log(`\n  ${c.green(ui.sym.ok)} ArcFlare is uninstalled` +
    (plan.keep.length ? c.dim(" · your models were kept") : "") +
    (!keepCli && process.platform === "win32" ? c.dim(" · the command disappears in a few seconds") : ""));
  if (kind === "git" && !keepCli) console.log(`  ${c.dim(`delete the source folder too if you like: ${upd.ROOT}`)}`);
  console.log("");
}

// ------------------------------------------------------------------- shop ----

const FIT_MARK = {
  fits: () => c.green("✓ fits"),
  tight: () => c.accent("~ tight"),
  no: () => c.dim("✗ too big"),
  unknown: () => c.dim(ui.sym.dot),
};

/** Run another arcflare command in the foreground, as if typed. */
function runSelf(args) {
  const { spawnSync } = require("child_process");
  const r = spawnSync(process.execPath, [__filename, ...args], { stdio: "inherit" });
  return r.status === 0;
}

function shopLine(m, freeGb) {
  const f = require("../lib/hub").fit(m, freeGb);
  const nc = m.commercial === false ? c.red(" non-commercial") : "";
  return `${c.accent(m.name.padEnd(24))} ${c.dim(m.category.padEnd(10))} ${c.dim(m.defaultSize.padEnd(10))} ` +
    `${c.dim(m.vram.padEnd(9))} ${FIT_MARK[f]()}${nc}`;
}

/** For a name that is in the hub but not on this computer: the command that gets it, or "". */
async function hubHint(cfg, name) {
  const hub = require("../lib/hub");
  let m;
  try { m = name && hub.bySlug((await hub.load({ cfg })).data.models, name); } catch { return ""; }
  const plan = m ? hub.installPlan(m) : { kind: "none" };
  if (plan.kind === "none") return "";
  return ` — ${m.name} is in the hub: arcflare ${plan.argv.join(" ")}${plan.use ? `, then ${plan.use}` : ""}`;
}

function shopDetail(m, freeGb, url) {
  const hub = require("../lib/hub");
  const plan = hub.installPlan(m);
  const f = hub.fit(m, freeGb);
  console.log("");
  console.log(`  ${c.bold(m.name)} ${c.dim(`· ${m.author} · ${m.category}`)}`);
  console.log(`  ${m.description}`);
  console.log("");
  console.log(`  ${c.dim("size     ")} ${m.defaultSize}`);
  console.log(`  ${c.dim("vram     ")} ${m.vram}  ${FIT_MARK[f]()}${freeGb ? c.dim(` (${freeGb.toFixed(1)} GB free here)`) : ""}`);
  console.log(`  ${c.dim("licence  ")} ${m.license}${m.commercial === false ? c.red("  non-commercial") : m.commercial ? c.dim("  commercial use ok") : ""}`);
  if (m.versions && m.versions.length > 1) {
    console.log(`  ${c.dim("sizes    ")} ${m.versions.filter((v) => v.tag !== "latest").map((v) => `${v.tag} ${c.dim(v.size)}`).join(c.dim(" · "))}`);
  }
  console.log(`  ${c.dim("page     ")} ${m.url || `${url}/models/${m.slug}`}`);
  console.log("");
  if (plan.kind === "pull") console.log(`  ${c.dim("get it   ")} arcflare pull ${plan.ref}`);
  else if (plan.kind === "gen") console.log(`  ${c.dim("get it   ")} arcflare gen setup ${plan.id}   ${c.dim("then")} ${plan.use}`);
  else if (plan.kind === "arc") console.log(`  ${c.dim("get it   ")} arcflare arcs pull ${plan.id}   ${c.dim("then")} ${plan.use}`);
  else console.log(`  ${c.dim("get it   ")} ${c.dim("no install command in the hub yet — see the model page")}`);
  console.log("");
}

/**
 * `arcflare shop` — browse the model hub from the terminal.
 *
 *   arcflare shop                 the menu: category → model → install
 *   arcflare shop <words>         search, printed as a list
 *   arcflare shop show <model>    one model in full
 *   arcflare shop best            download the general model that fits (--dry-run)
 *   --cat <category> --fits --json --refresh · arcflare shop hub <url>
 */
// ------------------------------------------------------------------ store ----
//
// The ArcFlare Store: skills, MCP servers and models (lib/store.js).

const NEEDS_HINT = {
  npx: "npx comes with Node.js: https://nodejs.org",
  uvx: "uvx comes with uv: https://docs.astral.sh/uv/",
  docker: "Docker: https://docs.docker.com/get-docker/",
};

async function storeCommand(cfg, argv) {
  const store = require("../lib/store");
  const rest = argv.slice(1);
  const shelf = { skill: "skills", skills: "skills", mcp: "mcp", servers: "mcp", tools: "mcp", model: "models", models: "models" }[rest[0]] || null;
  if (shelf === "models") return shopCommand(cfg, ["shop", ...rest.slice(1)]);

  const { data, source, url: storeUrl } = await store.load({ cfg, refresh: rest.includes("--refresh") });
  const from = source === "live" ? c.dim(`live from ${String(storeUrl || "").replace(/^https?:\/\//, "")}`) : source === "cache" ? c.accent("offline · the last saved copy") : c.dim("the copy that ships with ArcFlare");
  const yes = rest.includes("--yes") || rest.includes("-y");
  const words = rest.slice(shelf ? 1 : 0).filter((a) => !a.startsWith("-"));
  const onPath = require("../lib/mcp/apps").onPath;

  const skillRow = (s) => {
    const st = store.skillState(s);
    const mark = st.installed ? (st.fromStore ? (st.current ? c.green("added") : c.accent("update")) : c.dim("yours")) : c.dim("·");
    return `${ui.pad(c.accent(s.id), 20)}${ui.pad(mark, 9)}${s.description}`;
  };
  const mcpRow = (m) => {
    const st = store.mcpState(m);
    return `${ui.pad(c.accent(m.id), 22)}${ui.pad(st.installed ? c.green("added") : c.dim("·"), 9)}${ui.pad(c.dim(m.ours ? "ArcFlare" : m.by), 26)}${m.description.split(". ")[0]}`;
  };

  const addSkill = (id) => {
    const s = data.skills.find((x) => x.id === id);
    if (!s) die(`no skill "${id}" in the store · see: arcflare store skills`);
    try {
      const r = store.addSkill(s);
      console.log(`  ${c.green(ui.sym.ok)} ${r.updated ? "updated" : "added"} ${c.accent(s.id)} ${c.dim(r.file)}`);
      if (s.uses && s.uses.length) console.log(`    ${c.dim("it uses ArcFlare's " + s.uses.join(", ") + " tools: arcflare mcp enable " + (s.uses.includes("desktop") ? "desktop" : "web"))}`);
    } catch (e) { die(e.message); }
  };
  const addMcp = async (id, extra) => {
    const m = data.mcp.find((x) => x.id === id);
    if (!m) die(`no MCP server "${id}" in the store · see: arcflare store mcp`);
    if (!m.ours) {
      if (m.argument && m.argument.required && !extra.length) die(`${m.name} needs ${m.argument.name}: arcflare store mcp add ${m.id} <${m.argument.name}>   (${m.argument.about})`);
      const spec = store.mcpSpec(m, extra);
      console.log("");
      console.log(`  ${c.bold(m.name)} ${c.dim("by " + m.by + " · not made by ArcFlare")}`);
      console.log(`  ${m.description}`);
      console.log(`  ${c.accent(ui.sym.warn)} Adding it means the agent runs this program each time it starts, downloading it first if needed:`);
      console.log(`      ${spec.command} ${spec.args.join(" ")}`);
      if (m.homepage) console.log(`  ${c.dim("its source:")} ${m.homepage}`);
      if (m.needs && !onPath(m.needs)) console.log(`  ${c.accent(ui.sym.warn)} ${m.needs} is not on this computer yet. ${NEEDS_HINT[m.needs] || ""}`);
      if (!yes) {
        if (!process.stdin.isTTY) die("re-run with --yes to confirm you have read this");
        const a = await ui.ask("Type yes to add it");
        if (String(a).trim().toLowerCase() !== "yes") { console.log(`  ${c.dim("cancelled: nothing was added")}`); return; }
      }
    }
    try {
      const r = store.addMcp(m, { extra });
      console.log(`  ${c.green(ui.sym.ok)} added ${c.accent(m.id)} ${c.dim("to " + r.file)}`);
      console.log(`    ${c.dim("the agent connects it from its next session · on the phone: Tools, then switch it on")}`);
    } catch (e) { die(e.message); }
  };

  // ---- skills
  if (shelf === "skills") {
    const sub = rest[1];
    if (sub === "add" || sub === "install") {
      const ids = rest.slice(2).filter((a) => !a.startsWith("-"));
      if (!ids.length) die("usage: arcflare store skills add <name>...   (or: all)");
      for (const id of ids[0] === "all" ? data.skills.map((s) => s.id) : ids) addSkill(id);
      return;
    }
    if (sub === "rm" || sub === "remove") {
      console.log(store.removeSkill(rest[2])
        ? `  ${c.green(ui.sym.ok)} removed ${rest[2]}`
        : `  ${c.dim(ui.sym.dot)} no skill from the store is called "${rest[2] || ""}" here ${c.dim("(skills you wrote yourself are left alone)")}`);
      return;
    }
    if (sub === "show") {
      const s = data.skills.find((x) => x.id === rest[2]);
      if (!s) die(`no skill "${rest[2] || ""}" in the store`);
      process.stdout.write(s.text.endsWith("\n") ? s.text : s.text + "\n");
      return;
    }
    const found = store.search(data.skills, words.join(" "));
    console.log("");
    console.log(ui.section("store · skills", `${found.length} of ${data.skills.length}`));
    console.log(`  ${from}\n`);
    for (const s of found) console.log(`  ${skillRow(s)}`);
    if (!found.length) { console.log(`  ${c.dim("nothing matched")}`); process.exitCode = 1; }
    console.log(`\n  ${c.dim("arcflare store skills add <name> · add all · show <name> · rm <name>")}`);
    console.log(`  ${c.dim("A skill is instructions the agent loads when a task calls for it. They go in ~/.arcflare/skills.")}\n`);
    return;
  }

  // ---- mcp
  if (shelf === "mcp") {
    const sub = rest[1];
    if (sub === "add" || sub === "install") {
      const args = rest.slice(2).filter((a) => !a.startsWith("-"));
      if (!args.length) die("usage: arcflare store mcp add <name> [arguments]");
      return addMcp(args[0], args.slice(1));
    }
    if (sub === "rm" || sub === "remove") {
      let removed;
      try { removed = store.removeMcp(rest[2]); } catch (e) { die(e.message); }
      console.log(removed
        ? `  ${c.green(ui.sym.ok)} removed ${rest[2]} ${c.dim("from ~/.arcflare/mcp.json")}`
        : `  ${c.dim(ui.sym.dot)} ${rest[2] || "that"} is not in ~/.arcflare/mcp.json`);
      return;
    }
    const found = store.search(data.mcp, words.join(" "));
    console.log("");
    console.log(ui.section("store · mcp servers", `${found.length} of ${data.mcp.length}`));
    console.log(`  ${from}\n`);
    for (const m of found) console.log(`  ${mcpRow(m)}`);
    if (!found.length) { console.log(`  ${c.dim("nothing matched")}`); process.exitCode = 1; }
    console.log(`\n  ${c.dim("arcflare store mcp add <name> [arguments] · rm <name>")}`);
    console.log(`  ${c.dim("An MCP server gives the agent tools. ArcFlare's own are part of this program; the others are run with npx or uvx.")}\n`);
    return;
  }

  // ---- the front of the store
  if (!process.stdin.isTTY || !process.stdout.isTTY || words.length) {
    const q = words.join(" ");
    const skills = store.search(data.skills, q), mcp = store.search(data.mcp, q);
    if (!skills.length && !mcp.length) process.exitCode = 1;
    console.log("");
    console.log(ui.section("arcflare store", q ? `matching "${q}"` : "skills · mcp servers · models"));
    console.log(`  ${from}\n`);
    console.log(`  ${c.bold("skills")} ${c.dim(`${skills.length}`)}`);
    for (const s of skills.slice(0, q ? 50 : 6)) console.log(`  ${skillRow(s)}`);
    if (!q && skills.length > 6) console.log(`  ${c.dim(`… ${skills.length - 6} more: arcflare store skills`)}`);
    console.log(`\n  ${c.bold("mcp servers")} ${c.dim(`${mcp.length}`)}`);
    for (const m of mcp.slice(0, q ? 50 : 6)) console.log(`  ${mcpRow(m)}`);
    if (!q && mcp.length > 6) console.log(`  ${c.dim(`… ${mcp.length - 6} more: arcflare store mcp`)}`);
    console.log(`\n  ${c.bold("models")}  ${c.dim("arcflare store models   (the hub: what fits your GPU) · arcflare arcs   (ArcFlare's own)")}\n`);
    return;
  }

  console.log(ui.banner());
  console.log(`  ${c.bold("ArcFlare Store")} ${c.dim("·")} ${from}\n`);
  for (;;) {
    const pick = await ui.select("What are you looking for?", [
      { label: "Skills", hint: `${data.skills.length} · instructions the agent loads for a task`, value: "skills" },
      { label: "MCP servers", hint: `${data.mcp.length} · tools for the agent`, value: "mcp" },
      { label: "Models", hint: "the hub: what fits your GPU", value: "models" },
      { label: "Arcs", hint: "ArcFlare's own models", value: "arcs" },
    ]);
    if (!pick) return;
    if (pick === "models") { await shopCommand(cfg, ["shop"]); continue; }
    if (pick === "arcs") { await arcsCommand(cfg, ["arcs"]); continue; }
    for (;;) {
      const items = pick === "skills"
        ? data.skills.map((s) => { const st = store.skillState(s); return { label: s.id, hint: (st.installed ? "added · " : "") + s.description, value: s.id }; })
        : data.mcp.map((m) => { const st = store.mcpState(m); return { label: m.name, hint: (st.installed ? "added · " : "") + (m.ours ? "ArcFlare" : m.by), value: m.id }; });
      const id = await ui.select(pick === "skills" ? "Skills" : "MCP servers", items);
      if (!id) break;
      if (pick === "skills") {
        const s = data.skills.find((x) => x.id === id);
        const st = store.skillState(s);
        console.log(`\n  ${c.bold(s.id)}  ${s.description}\n`);
        const act = await ui.select(s.id, [
          { label: st.installed && st.fromStore ? "Add again (update)" : "Add it", hint: "to ~/.arcflare/skills", value: "add" },
          { label: "Read it", value: "show" },
          ...(st.installed && st.fromStore ? [{ label: "Remove it", value: "rm" }] : []),
        ]);
        if (act === "add") addSkill(id);
        else if (act === "show") console.log("\n" + s.text.split("\n").map((l) => "  " + l).join("\n") + "\n");
        else if (act === "rm") console.log(store.removeSkill(id) ? `  ${c.green(ui.sym.ok)} removed ${id}` : `  ${c.dim("not removed")}`);
      } else {
        const m = data.mcp.find((x) => x.id === id);
        const st = store.mcpState(m);
        console.log(`\n  ${c.bold(m.name)} ${c.dim("by " + (m.ours ? "ArcFlare" : m.by))}\n  ${m.description}\n`);
        const act = await ui.select(m.name, [
          { label: st.installed ? "Add again" : "Add it", hint: "to ~/.arcflare/mcp.json", value: "add" },
          ...(st.installed ? [{ label: "Remove it", value: "rm" }] : []),
        ]);
        if (act === "add") {
          let extra = [];
          if (!m.ours && m.argument) {
            const a = await ui.ask(`${m.argument.name} (${m.argument.about})`);
            extra = String(a || "").trim() ? [String(a).trim()] : [];
            if (m.argument.required && !extra.length) { console.log(`  ${c.dim("cancelled: it needs " + m.argument.name)}`); continue; }
          }
          await addMcp(id, extra);
        } else if (act === "rm") {
          let removed;
          try { removed = store.removeMcp(id); } catch (e) { console.log(`  ${c.red(ui.sym.fail)} ${e.message}`); continue; }
          console.log(removed ? `  ${c.green(ui.sym.ok)} removed ${id}` : `  ${c.dim("not removed")}`);
        }
      }
    }
  }
}

/** `arcflare shop best`: the general Arc's base model that fits the memory free now. The installers run it, so it fails when it picks nothing. */
async function shopBest(cfg, dry) {
  const arcs = require("../lib/arcs");
  await arcs.sync({ cfg });
  const { freeBytes, totalBytes } = deviceMemory(cfg);
  const freeGb = freeBytes / 1e9;
  const arc = arcs.find("arc");
  // Without a GPU this is the computer's own memory, where a large model fits but is too slow to start with.
  const bases = totalBytes ? arc.bases : [...arc.bases].sort((a, b) => a.gb - b.gb).slice(0, 1);
  const local = models.discover();
  const b = arcs.pickBase({ ...arc, bases }, { local, freeGb }).recommended;
  const free = `${freeGb.toFixed(1)} GB free ${totalBytes ? "on the GPU" : "in memory, no GPU found"}`;
  if (b.gb > freeGb) die(`no model picked: the smallest one needs about ${b.gb} GB, and there is ${free}. Smaller ones: arcflare shop --fits`);
  const here = arcs.matchLocal(b, local);
  if (here) { console.log(`  ${c.green(ui.sym.ok)} ${c.accent(here.id)} ${c.dim(`is the best fit (${free}) and is already here:`)} arcflare run ${here.id}`); return; }
  console.log(`  ${c.dim(dry ? "would download" : "best fit:")} ${c.accent(b.slug)} ${c.dim(`(${b.license}, about ${b.gb} GB, ${free})`)}`);
  if (dry) console.log(`  ${c.dim("the same as:")} arcflare pull ${b.ref}`);
  else if (!runSelf(["pull", b.ref])) process.exitCode = 1;
}

async function shopCommand(cfg, argv) {
  const hub = require("../lib/hub");
  const rest = argv.slice(1);

  if (rest[0] === "best") return shopBest(cfg, rest.includes("--dry-run"));

  if (rest[0] === "hub") {
    if (!rest[1]) { console.log(`  ${hub.hubUrl(cfg)}`); return; }
    let u;
    try { u = new URL(rest[1]); } catch { die(`not a URL: ${rest[1]}`); }
    saveConfig({ ...cfg, hub: u.toString().replace(/\/+$/, "") });
    console.log(`  ${c.green(ui.sym.ok)} hub ${c.accent(u.toString().replace(/\/+$/, ""))}`);
    return;
  }

  const spin = process.stdout.isTTY && !rest.includes("--json") ? ui.spinner("loading the hub") : null;
  let loaded;
  try {
    loaded = await hub.load({ cfg, refresh: rest.includes("--refresh") });
  } catch (e) {
    if (spin) spin.stop();
    die(e.message);
  }
  if (spin) spin.stop();
  const { data, source, url, age } = loaded;
  const freeGb = (() => { try { return freeDeviceBytes(cfg) / 1e9; } catch { return 0; } })();

  let list = data.models;
  const cat = flag(rest, "--cat");
  if (cat) list = list.filter((m) => m.category.toLowerCase() === cat.toLowerCase());
  if (rest.includes("--fits")) list = list.filter((m) => hub.fit(m, freeGb) === "fits");
  const words = rest.filter((a, i) => !a.startsWith("-") && rest[i - 1] !== "--cat" && a !== "show");

  if (rest.includes("--json")) {
    const found = words.length ? hub.search(list, words.join(" ")) : list;
    process.stdout.write(JSON.stringify(found, null, 2) + "\n");
    if (!found.length) process.exitCode = 1;
    return;
  }

  const from = source === "live" ? c.dim(`live from ${url.replace(/^https?:\/\//, "")}`)
    : source === "cache" ? c.accent(`offline · saved copy from ${hub.ageText(age)}`)
      : c.accent("offline · the copy that shipped with this version");

  if (rest[0] === "show") {
    const m = hub.bySlug(data.models, rest[1]);
    if (!m) die(`no model "${rest[1] || ""}" in the hub — try: arcflare shop ${rest[1] || ""}`);
    shopDetail(m, freeGb, url);
    return;
  }

  // Search, or a terminal that cannot show a menu: print the list.
  if (words.length || !process.stdin.isTTY || !process.stdout.isTTY) {
    const found = words.length ? hub.search(list, words.join(" ")) : list;
    console.log("");
    console.log(ui.section("hub", `${found.length} of ${data.models.length}`));
    console.log(`  ${c.dim(from)}\n`);
    if (found.length) {
      console.log(`  ${c.dim(`${"model".padEnd(24)} ${"category".padEnd(10)} ${"size".padEnd(10)} ${"vram".padEnd(9)} here`)}`);
    }
    for (const m of found) console.log(`  ${shopLine(m, freeGb)}`);
    if (!found.length) { console.log(`  ${c.dim("nothing matched — try fewer words, or arcflare shop with no arguments")}`); process.exitCode = 1; }
    console.log(`\n  ${c.dim("arcflare shop show <model> · --fits · --cat code · --refresh")}\n`);
    return;
  }

  // The menu.
  console.log(ui.banner());
  console.log(`  ${c.bold("Model hub")} ${c.dim(`· ${data.models.length} models ·`)} ${from}` +
    (freeGb ? c.dim(` · ${freeGb.toFixed(1)} GB free on this GPU`) : "") + "\n");
  for (;;) {
    const cats = [...new Set(list.map((m) => m.category))];
    const fitting = list.filter((m) => hub.fit(m, freeGb) === "fits");
    const view = await ui.select("Browse", [
      { label: "Featured", hint: `${list.filter((m) => m.featured).length}`, value: "featured" },
      ...(freeGb ? [{ label: "Fits my GPU", hint: `${fitting.length}`, value: "fits", note: `${freeGb.toFixed(0)} GB free` }] : []),
      { label: "Everything", hint: `${list.length}`, value: "all" },
      ...cats.map((cname) => ({ label: cname, hint: `${list.filter((m) => m.category === cname).length}`, value: `cat:${cname}` })),
      { label: "Search…", value: "search" },
    ], { subtitle: "pick a shelf" });
    if (!view) return;

    let shelf;
    if (view === "search") {
      const q = await ui.ask("search");
      if (!q) continue;
      shelf = hub.search(list, q);
    } else if (view === "featured") shelf = list.filter((m) => m.featured);
    else if (view === "fits") shelf = fitting;
    else if (view === "all") shelf = list;
    else shelf = list.filter((m) => m.category === view.slice(4));
    if (!shelf.length) { console.log(`  ${c.dim("nothing here")}\n`); continue; }

    // Smallest first: the shop's real question is "what can I run".
    shelf = [...shelf].sort((a, b) => (hub.vramGb(a.vram) ?? 1e9) - (hub.vramGb(b.vram) ?? 1e9));
    for (;;) {
      const slug = await ui.select("Models", shelf.map((m) => {
        const f = hub.fit(m, freeGb);
        return {
          label: m.name,
          hint: `${m.defaultSize} · ${m.vram}`,
          note: (f === "fits" ? "✓ fits" : f === "tight" ? "~ tight" : f === "no" ? "✗ too big" : "") +
            (m.commercial === false ? " · non-commercial" : ""),
          value: m.slug,
        };
      }), { subtitle: `${shelf.length} · smallest first · esc to go back` });
      if (!slug) break;
      const m = shelf.find((x) => x.slug === slug);
      shopDetail(m, freeGb, url);
      const plan = hub.installPlan(m);
      const action = await ui.select(m.name, [
        ...(plan.kind === "pull" ? [{ label: "Download it", hint: `arcflare pull ${plan.ref}`, value: "install" }] : []),
        ...(plan.kind === "gen" ? [{ label: "Set it up", hint: `arcflare gen setup ${plan.id}`, value: "install" }] : []),
        ...(plan.kind === "arc" ? [{ label: "Download its base model", hint: `arcflare arcs pull ${plan.id}`, value: "install" }] : []),
        { label: "Open its page", hint: "in the browser", value: "open" },
        { label: "Back", value: "back" },
      ]);
      if (action === "install") {
        if (hub.fit(m, freeGb) === "no") {
          console.log(`  ${c.accent("!")} ${m.vram} is more than the ${freeGb.toFixed(1)} GB free here — it may not load on this GPU`);
        }
        runSelf(plan.argv);
        console.log("");
      } else if (action === "open") {
        const page = m.url || `${url}/models/${m.slug}`;
        try { require("../lib/mcp/apps").openWith(page); console.log(`  ${c.dim("opened")} ${page}\n`); }
        catch { console.log(`  ${page}\n`); }
      }
    }
  }
}

// ----------------------------------------------------------------- remote ----

function rcCommand(cfg, argv) {
  const rc = require("../lib/rc");
  const sub = argv[1];
  if (sub === "relay") {
    if (!argv[2]) { console.log(`  ${rc.relayUrl(cfg)}`); return; }
    try {
      console.log(`  ${c.green(ui.sym.ok)} relay ${c.accent(rc.setRelay(argv[2]))}`);
    } catch (e) { die(e.message); }
    return;
  }
  if (sub === "rotate" || sub === "new") {
    const key = rc.getKey({ rotate: true });
    console.log(`  ${c.green(ui.sym.ok)} new key ${c.accent(key)}`);
    console.log(`  ${c.dim("every device paired with the old key is cut off")}`);
    return;
  }
  const relay = rc.relayUrl(cfg);
  const key = rc.getKey();
  if (sub === "qr") {
    console.log("\n" + rc.qrBlock(rc.linkFor(relay, key)));
    console.log(`  ${c.dim("scan with your phone camera, then turn a session on with /rc")}\n`);
    return;
  }
  console.log(`\n  ${c.bold("Remote control")}\n`);
  if (!argv.includes("--no-qr")) {
    console.log(rc.qrBlock(rc.linkFor(relay, key)));
    console.log(`  ${c.dim("scan with your phone camera — the page connects once a session is on with /rc")}\n`);
  }
  console.log(`  ${c.dim("key")}    ${c.accent(key)}`);
  console.log(`  ${c.dim("relay")}  ${relay}`);
  console.log(`  ${c.dim("link")}   ${rc.linkFor(relay, key)}\n`);
  console.log(`  ${c.dim("Type")} /rc ${c.dim("inside")} arcflare agent ${c.dim("or")} arcflare run ${c.dim("to connect that session,")}`);
  console.log(`  ${c.dim("or start one connected:")} arcflare agent --rc\n`);
  console.log(`  ${c.dim("arcflare rc qr · arcflare rc relay <url> · arcflare rc rotate · --no-qr")}\n`);
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const help = commandHelp(argv);
  if (help) { console.log(help); return; }
  const cfg = loadConfig();

  // Look for an update in the background — never for the MCP server, whose
  // stdout is a protocol, and never from inside the check itself.
  if (cmd !== "mcp" && cmd !== "update" && cmd !== "upgrade") require("../lib/update").refreshInBackground(cfg);

  if (!cmd) return interactive(argv);

  switch (cmd) {
    case "ls":
    case "list":
    case "models": {
      const all = models.discover({ meta: true });
      if (!argv.includes("--json")) { listModels(all); return; }
      const measured = fit.load().rows;
      console.log(JSON.stringify(all.map((m) => {
        const meta = m.meta || {}, gen = (measured[m.id] || {}).gen;
        return { id: m.id, name: displayName(m), file: m.file, sizeBytes: m.size, quant: meta.quant || null, contextLength: meta.trainCtx || null, tokensPerSecond: (gen && gen.tokPerSec) || null };
      }), null, 2));
      return;
    }

    case "ps":
    case "status": {
      if (usesLmStudio(cfg)) {
        const port = portFor(cfg);
        if (!(await lmstudio.health(port))) { console.log(`  ${c.dim("LM Studio's server is not running")}`); return; }
        console.log(`  ${c.green("●")} LM Studio on ${c.accent("127.0.0.1:" + port)}`);
        for (const s of await lmstudio.listLoaded(port)) console.log(`    ${c.dim(ui.sym.dot)} ${s}`);
        return;
      }
      const port = cfg.port || DEFAULT_PORT;
      const st = await engine.status(port);
      if (!st.running) { console.log(`  ${c.dim("not running")}`); return; }
      console.log(`  ${c.green("●")} ${engineName(cfg)} on ${c.accent("127.0.0.1:" + port)}` +
        (st.pid ? c.dim(`  pid ${st.pid}`) : ""));
      const served = await engine.listServed(port);
      for (const s of served) console.log(`    ${c.dim(ui.sym.dot)} ${s}`);
      return;
    }

    case "stop":
      if (usesLmStudio(cfg)) {
        console.log(lmstudio.stop(cfg) ? `  ${c.green(ui.sym.ok)} unloaded ${c.dim("(LM Studio's server keeps running)")}`
          : `  ${c.dim("nothing to stop")}`);
        return;
      }
      console.log(engine.stop() ? `  ${c.green(ui.sym.ok)} stopped` : `  ${c.dim("nothing to stop")}`);
      return;

    case "serve": {
      const i = argv.indexOf("--port");
      const port = i >= 0 ? Number(argv[i + 1]) : portFor(cfg);
      if (!Number.isInteger(port) || port < 1 || port > 65535) die(`not a port: "${argv[i + 1] ?? ""}"`);
      await ensureServer(cfg, { port, restart: argv.includes("--restart") });
      console.log(`  ${c.dim("OpenAI endpoint:")} http://127.0.0.1:${port}/v1`);
      return;
    }

    case "run": {
      const all = models.discover({ meta: true });
      const got = await arcFor(cfg, argv);
      const at = argv.findIndex((x, i) => i > 0 && !x.startsWith("-"));
      const want = at > 0 ? argv[at] : undefined;
      // A question comes straight after the model. After an option it could be that option's value (--port 8080), so that opens the chat.
      const after = at > 0 ? argv.slice(at + 1).filter((x) => x !== "--rc") : [];
      const words = after.length && !after[0].startsWith("-") ? after : [];
      const m = got && (got.named || !want) ? arcModel(got.arc, all, cfg) : models.resolve(all, want);
      if (!m) die(`no model matching "${want || ""}"${await hubHint(cfg, want)}`);
      // `message`: the request being answered, which decides how much is said about ArcProof (lib/arcproof.js, plan).
      const system = (nCtx, message) => (got ? require("../lib/arcs").compose(got.arc, { surface: "chat", nCtx, message }) : require("../lib/arcproof").forChat({ nCtx, message })) || null;
      // Same rule as the agent: what the model file declares (its authors' tuning, top_k included) beats the Arc's general setting.
      const sampling = got ? { ...(got.arc.sampling || {}), ...((models.loadMeta(m) || {}).sampling || {}) } : null;
      if (words.length) return askOnce(cfg, m, words.join(" "), { system, sampling });
      const budget = await planningBudget(cfg);
      const { best } = contextChoices(m, budget);
      const { port, servedId: id, ctx, failed, error } = await prepareModel(cfg, m, best.ctx, best.cacheType);
      if (failed) die(`could not load ${displayName(m)}: ${error}`);
      console.log(`  ${c.green(ui.sym.ok)} ${got ? `${c.accent(got.arc.name)} ${c.dim("on")} ` : ""}${c.accent(id)} @ ${ui.fmtTokens(ctx)} ctx\n`);
      await repl(port, id, {
        rc: argv.includes("--rc"),
        system: (message) => system(ctx, message),
        label: got ? got.arc.name : null,
        sampling,
      });
      return;
    }

    case "use": {
      // --no-launch wires the config and stops there. Setting a machine up
      // should not mean four editors opening on top of each other.
      const noLaunch = argv.includes("--no-launch");
      // Auto mode is remembered from the menu; --yolo and --ask win for one run.
      // Both are consumed here rather than passed on: --yolo is also Hermes' own
      // spelling of it, and every harness gets whichever flag it actually wants
      // from its auto descriptor.
      const wantAuto = argv.includes("--yolo") || (cfg.autoMode && !argv.includes("--ask"));
      const rest = argv.slice(1)
        .filter((a) => a !== "--no-launch" && a !== "--yolo" && a !== "--ask");
      const h = harness.byId(rest[0]);
      if (!h) die(`unknown harness "${rest[0] || ""}". Try: ` +
        harness.list().map((x) => x.id).join(", "));
      const det = h.detect();
      if (!det.installed) die(`${h.label} is not installed`);
      const all = models.discover({ meta: true });
      // The model is optional, so anything starting with a dash in its place is
      // an argument for the harness — `arcflare use codex -s read-only` means
      // the remembered model and Codex's own flag, not a model called "-s".
      const want = rest[1] && !rest[1].startsWith("-") ? rest[1] : null;
      const extra = rest.slice(want ? 2 : 1);
      const m = models.resolve(all, want || cfg.lastModel) || all[0];
      if (!m) die("no models found");
      const budget = await planningBudget(cfg);
      const { best } = contextChoices(m, budget);
      const { port, servedId: id, ctx, failed, error } =
        await prepareModel(cfg, m, best.ctx, best.cacheType);
      if (failed) die(`could not load ${displayName(m)}: ${error}`);
      const r = h.configure({ port, model: { id, label: displayName(m) }, ctx,
        apiKey: "arcflare", bin: det.bin });
      for (const n of r.notes || []) console.log(`  ${c.dim(n)}`);
      const approve = h.auto && wantAuto ? "yolo" : "ask";
      console.log(`  ${c.green(ui.sym.ok)} ${h.label} → ${c.accent(id)} @ ${ui.fmtTokens(ctx)} ctx` +
        (h.auto ? c.dim(`  ${approve === "yolo" ? "auto mode" : "approval: ask"}`) : ""));
      saveConfig({ ...cfg, lastHarness: h.id, lastModel: m.id });
      if (noLaunch) return;
      // `use agent` means the agent, not the chat REPL that both builtins would
      // otherwise fall through to.
      if (h.id === "agent") {
        await require("../lib/agent/run").start({
          port, model: id, nCtx: ctx,
          sampling: (models.loadMeta(m) || {}).sampling || null,
          cwd: process.cwd(), approve,
        });
        return;
      }
      if (h.builtin) { await repl(port, id, { system: (message) => require("../lib/arcproof").forChat({ nCtx: ctx, message }) || null }); return; }
      const told = harness.arcproof(h, require("../lib/arcproof").forHarness(), { bin: det.bin });
      if (told.note) console.log(`  ${c.dim(told.note)}`);
      const child = await h.launch({ bin: det.bin, model: { id }, port, args: extra, approve, env: told.env });
      if (child) child.on("exit", (code) => process.exit(code || 0));
      return;
    }

    case "pull": {
      const ref = argv[1];
      if (!ref) die('usage: arcflare pull <user>/<repo>[:QUANT]   e.g. unsloth/Qwen3.6-35B-A3B-GGUF:Q5_K_XL');
      // Native download (lib/hf.js): no llama.cpp needed, resumable, checksummed,
      // written in the same cache layout llama.cpp's -hf uses. Models go where
      // existing ones already are, else llama.cpp's default cache folder.
      // Abliterated builds: say what they are and ask first (also when the shop installs one through here).
      const hint = ref.includes("/") ? "" : await hubHint(cfg, ref);
      if (hint) die(`"${ref}" is not a Hugging Face repo${hint}`);
      const hubmod = require("../lib/hub");
      if (hubmod.uncensoredRef(ref) && !argv.includes("--accept-uncensored") && process.env.ARCFLARE_ACCEPT_UNCENSORED !== "1") {
        console.log("");
        for (const l of hubmod.UNCENSORED_NOTICE) console.log(`  ${c.accent(ui.sym.warn)} ${l}`);
        if (!process.stdin.isTTY) die("re-run with --accept-uncensored to confirm you have read this");
        const a = await ui.ask("Type yes to continue");
        if (String(a).trim().toLowerCase() !== "yes") { console.log(`  ${c.dim("cancelled: nothing was downloaded")}`); return; }
      }
      const hf = require("../lib/hf");
      const dlmod = require("../lib/download");
      const hfRoot = models.roots().find((r) => {
        try { return fs.readdirSync(r).some((n) => n.startsWith("models--")); } catch { return false; }
      });
      const cacheRoot = process.env.LLAMA_CACHE || cfg.modelsRoot || hfRoot || hf.defaultCache();
      console.log(`  ${c.dim("pulling")} ${c.accent(ref)} ${c.dim("→ " + cacheRoot)}`);
      const spin = ui.spinner("looking up the repo on Hugging Face");
      let label = "";
      try {
        const r = await hf.pull(ref, {
          cache: cacheRoot,
          onFile: (f) => {
            label = `${path.basename(f.name)}${f.count > 1 ? c.dim(` (${f.index + 1}/${f.count})`) : ""}`;
            spin.update(label);
          },
          onProgress: (p) => spin.update(`${label}  ${dlmod.progressText(p, ui.fmtBytes)}`),
        });
        const note = r.skipped === r.files.length ? " (already here)" : "";
        spin.stop(`${c.green(ui.sym.ok)} pulled ${c.accent(r.repo)}${r.quant ? c.dim(":" + r.quant) : ""}${c.dim(note)}`);
        for (const f of r.files) console.log(`    ${c.dim(f)}`);
        if (!engine.findServer(cfg.llamaServer, cfg.backend)) {
          console.log(`  ${c.dim("next:")} ${c.accent("arcflare engine install")} ${c.dim("(llama.cpp isn't installed yet), then")} ${c.accent("arcflare ls")}`);
        } else {
          console.log(`  ${c.dim("next:")} ${c.accent("arcflare ls")}`);
        }
      } catch (e) {
        spin.stop(`${c.red(ui.sym.fail)} ${e.message}`);
        process.exitCode = 1;
      }
      return;
    }

    case "backend":
    case "backends": {
      const backend = require("../lib/backend");
      const cacheFile = path.join(HOME, "backends.json");
      const fresh = argv.includes("--probe") || argv.includes("--fresh");
      const want = argv.slice(1).find((a) => !a.startsWith("-"));
      const surveyed = backend.survey(cacheFile, { fresh });

      if (want) {
        const pick = backend.choose(surveyed, want);
        if (!pick) die(`no backend matching "${want}"`);
        if (!pick.ok) {
          console.log(`  ${c.red("!")} ${pick.id} sees no usable device — selecting it anyway`);
        }
        saveConfig({ ...cfg, backend: pick.id, llamaServer: undefined });
        console.log(`  ${c.green(ui.sym.ok)} backend set to ${c.accent(pick.id)} ${c.dim(pick.server)}`);
        return;
      }

      const active = backend.choose(surveyed, cfg.backend);
      for (const b of surveyed) {
        const mark = b.ok ? c.green(ui.sym.ok) : c.red(ui.sym.fail);
        const here = active && b.id === active.id ? c.accent(" ← active") : "";
        console.log(`  ${mark} ${b.id.padEnd(20)} ${c.dim(b.dir)}${here}`);
        if (b.ok) {
          for (const d of b.devices) {
            console.log(`      ${c.dim(d.handle + "  " + d.name)} ` +
              `${c.dim("(" + (d.totalMiB / 1024).toFixed(1) + " GB, " +
                (d.freeMiB / 1024).toFixed(1) + " GB free)")}`);
          }
        } else {
          console.log(`      ${c.dim(b.note || b.error || "no devices")}`);
          if (b.kind === "rocm") {
            const t = backend.hipTargets(b);
            if (t.length) {
              console.log(`      ${c.dim("kernels present: " + t.join(" "))}`);
              console.log(`      ${c.dim("the build is fine — the driver is not exposing the GPU to HIP.")}`);
              console.log(`      ${c.dim("update the AMD driver, or stay on Vulkan.")}`);
            }
          }
        }
      }
      console.log(`
  ${c.dim("arcflare backend <kind|id>   select    ·   --probe   re-probe")}`);
      return;
    }

    case "batch": {
      const want = argv[1];
      if (want) {
        const n = Number(want);
        if (!Number.isFinite(n) || n < 64 || n > 16384) {
          die(`batch size must be between 64 and 16384 (got "${want}")`);
        }
        saveConfig({ ...cfg, ubatch: Math.floor(n) });
        console.log(`  ${c.green(ui.sym.ok)} physical batch set to ${c.accent(String(Math.floor(n)))} ` +
          c.dim("(restart the server to apply)"));
        return;
      }
      const cur = ubatchFor(cfg);
      for (const n of UBATCH_SIZES) {
        const mark = n === cur ? c.accent("❯") : " ";
        const note = n === MIN_UBATCH
          ? "llama.cpp default · best on long prompts"
          : n === DEFAULT_UBATCH
            ? "ArcFlare default · ~39% faster on ~1k prompts, ~6% slower at 8k"
            : "";
        console.log(`  ${mark} ${String(n).padEnd(10)} ${c.dim(note)}`);
      }
      console.log(`\n  ${c.dim("Larger batches also cost VRAM. If a model will not fit,")}`);
      console.log(`  ${c.dim("ArcFlare drops the batch before it reduces context.")}`);
      return;
    }

    // Self-speculative decoding (n-gram drafts): faster when the model repeats text it has seen.
    case "spec": {
      const want = argv[1];
      if (want === "on" || want === "off") {
        saveConfig({ ...cfg, spec: want });
        console.log(`  ${c.green(ui.sym.ok)} n-gram speculation ${c.accent(want)} ${c.dim("(applies the next time a model loads)")}`);
        return;
      }
      if (want) die(`usage: arcflare spec [on|off]`);
      const on = require("../lib/serve").specFor(cfg);
      console.log(`  n-gram speculation: ${on ? c.accent("on") : "off"} ${c.dim(`(--spec-type ${require("../lib/serve").SPEC_TYPE})`)}`);
      console.log(`  ${c.dim("Drafts tokens from text already in the conversation, with no extra model. Measured on Flint:")}`);
      console.log(`  ${c.dim("+14% on code from the start, +45% once it has seen it, no change on fresh text.")}`);
      console.log(`  ${c.dim("Models with an MTP draft head (a mtp-*.gguf beside them, or built into the file) use that instead.")}`);
      return;
    }

    // Mixture-of-experts models that are too big for the GPU: llama.cpp's MoE cache.
    case "stream": {
      const want = argv[1];
      if (want === "on" || want === "off") {
        saveConfig({ ...cfg, stream: want });
        console.log(`  ${c.green(ui.sym.ok)} streaming ${c.accent(want)} ${c.dim("(applies the next time a model loads)")}`);
        return;
      }
      if (want) die(`usage: arcflare stream [on|off]`);
      const s = require("../lib/serve");
      const exe = engine.findServer(cfg.llamaServer, cfg.backend);
      console.log(`  streaming: ${s.streamFor(cfg) ? c.accent("on") : "off"}`);
      console.log(`  ${c.dim("A mixture-of-experts model that is too big for the GPU keeps the parts in use there, and reads")}`);
      console.log(`  ${c.dim("the rest from memory, or from the SSD when memory is too small as well. Other models do not change.")}`);
      console.log(`  ${c.dim("We have not measured it on a graphics card: it can be faster or slower. arcflare stream on|off")}`);
      if (exe && !s.canStream(exe)) console.log(`  ${c.red("!")} ${c.dim("this llama.cpp is too old for it:")} arcflare engine install`);
      return;
    }

    // Agent skills: list them, or switch one on or off.
    case "skills": {
      const sk = require("../lib/agent/skills");
      const [, sub, name] = argv;
      if (sub === "on" || sub === "off") {
        if (!name) die(`usage: arcflare skills [on|off <name>]`);
        if (!sk.toggle(name, sub === "on")) die(`no installed skill called "${name}" (see: arcflare skills)`);
        console.log(`  ${c.green(ui.sym.ok)} skill ${c.accent(name)} ${sub} ${c.dim("(applies the next time an agent starts)")}`);
        return;
      }
      if (sub) die(`usage: arcflare skills [on|off <name>]`);
      const all = sk.discover(process.cwd(), { all: true });
      if (!all.length) console.log(`  ${c.dim("no skills installed (see: arcflare store skills)")}`);
      for (const s of all) {
        const d = s.description.replace(/\s+/g, " ").slice(0, 70);
        console.log(`  ${s.name.padEnd(24)} ${s.enabled ? c.accent("on ") : "off"} ${c.dim(d)}`);
      }
      return;
    }

    // Team mode's helper models: which small model takes the swarm jobs, which one advises.
    case "team": {
      const T = require("../lib/agent/team");
      const all = models.discover({ meta: true });
      const tcfg = T.loadConfig();
      const [, sub, role, id] = argv;
      if (sub === "set") {
        if (!["swarm", "advisor"].includes(role) || !id) die("usage: arcflare team set swarm|advisor <model>");
        const mdl = models.resolve(all, id);
        if (!mdl) die(`no installed model matches ${id} (see arcflare list)`);
        T.saveConfig({ ...tcfg, [role]: mdl.id });
        console.log(`  ${c.green(ui.sym.ok)} team ${role}: ${c.accent(mdl.id)} ${c.dim("(used the next time a Team agent starts)")}`);
        return;
      }
      if (sub === "think") {
        if (!["on", "off"].includes(role)) die("usage: arcflare team think on|off");
        T.saveConfig({ ...tcfg, think: role === "on" });
        console.log(`  ${c.green(ui.sym.ok)} advisor reasoning ${role} ${c.dim(role === "on" ? "(deeper, 3-4x slower reviews)" : "(fast reviews, the default)")}`);
        return;
      }
      if (sub === "reset") { T.saveConfig({}); console.log(`  ${c.green(ui.sym.ok)} team settings back to automatic`); return; }
      if (sub) die("usage: arcflare team [set swarm|advisor <model> | think on|off | reset]");
      const lead = cfg.defaultModel || null;
      const p = T.pick(all, lead, tcfg);
      const gb = (x) => x ? ` ${c.dim(`(${(x.size / 1e9).toFixed(1)} GB${tcfg.swarm === x.id || tcfg.advisor === x.id ? ", set" : ", automatic"})`)}` : "";
      console.log(`  Team mode (turn it on per agent with TEAM in the phone app):`);
      console.log(`    lead     the agent's own model; the only one that edits files and runs commands`);
      console.log(`    swarm    ${p.swarm ? c.accent(p.swarm.id) + gb(p.swarm) : c.red("none: pull a model up to 7 GB")}  read-only jobs, up to 4 at once`);
      console.log(`    advisor  ${p.advisor ? c.accent(p.advisor.id) + gb(p.advisor) : c.red("none")}  plans, reviews before done, never writes code`);
      console.log(`    reasoning ${tcfg.think ? "on (deeper, slower)" : "off (fast; arcflare team think on for deeper reviews)"}`);
      console.log(`  ${c.dim("Slower answers: the advisor reads the session before and after each task (10-30 s each), and")}`);
      console.log(`  ${c.dim("swarm and advisor take turns in a second model server, 5-15 s per swap. Change: arcflare team set swarm|advisor <model>")}`);
      return;
    }

    // Which model actually runs best here. Static fit is arithmetic and free;
    // measuring means loading every model in turn, so it only happens on --run.
    case "fit":
    case "bench": {
      if (argv.includes("--clear")) {
        console.log(fit.clear()
          ? `  ${c.green(ui.sym.ok)} forgot every measurement`
          : `  ${c.dim("nothing measured yet")}`);
        return;
      }
      const all = models.discover({ meta: true });
      const wantJson = argv.includes("--json");
      if (!all.length && !wantJson) { listModels(all); return; }

      const quick = argv.includes("--quick");
      const probes = !argv.includes("--no-probes");
      const run = argv.includes("--run") || argv.includes("-r");
      const db = fit.load();

      // A named model measures just that one. `arcflare fit qwen3.8` is a
      // reasonable thing to type when only one model has changed.
      const want = argv.slice(1).find((a) => !a.startsWith("-"));
      const one = want ? models.resolve(all, want) : null;
      if (want && !one) die(`no model matching "${want}"`);
      const targets = one ? [one] : all;

      if (!run || !all.length) {
        // Report against memory as it is *now*, with our own server included in
        // whatever is using it — stopping someone's loaded model to print a
        // table would be a rude way to answer a question about arithmetic.
        const mem = deviceMemory(cfg);
        const fits = targets.map((m) => fit.staticFit(m, mem.freeBytes));
        const rows = fit.rowsFor(db, targets);
        if (wantJson) {
          console.log(JSON.stringify({ freeBytes: mem.freeBytes, fits, measured: rows }, null, 2));
          return;
        }
        console.log(ui.banner());
        const st = await engine.status(cfg.port || DEFAULT_PORT);
        for (const l of fit.renderStatic(fits, mem.freeBytes,
          st.running ? "server running — a model is holding some of it" : "")) console.log(l);
        for (const l of fit.renderMeasured(rows)) console.log(l);
        for (const l of fit.renderVerdict(rows)) console.log(l);
        console.log("");
        return;
      }

      console.log(ui.banner());
      console.log(`  ${c.dim(`measuring ${targets.length} model${targets.length > 1 ? "s" : ""} — ` +
        `each one is loaded for real, so this takes minutes, not seconds`)}\n`);

      for (const m of targets) {
        // Budget is re-measured per model with the server stopped: the model we
        // measured a minute ago is still resident until the next restart, and
        // counting its VRAM as unavailable would hand the next model a tiny
        // context and call the result a measurement.
        const budget = await planningBudget(cfg);
        const { best } = contextChoices(m, budget);
        const t0 = Date.now();
        const prep = await prepareModel(cfg, m, best.ctx, best.cacheType);
        const loadMs = Date.now() - t0;

        let row;
        if (prep.failed) {
          row = { id: m.id, error: "did not load" };
        } else {
          const spin = ui.spinner(`${displayName(m)} — measuring…`);
          try {
            row = await fit.measure({
              port: prep.port, id: prep.servedId, quick, probes,
              onStep: (s) => spin.update(`${displayName(m)} — ${s}`),
            });
            spin.stop(`  ${c.green(ui.sym.ok)} ${c.accent(m.id)} ${c.dim(
              `${fit.fmtRate(row.gen && row.gen.tokPerSec)} generate · ` +
              `${fit.fmtRate(row.prefill && row.prefill.tokPerSec)} prefill` +
              (row.probes ? ` · ${row.probes.passed}/${row.probes.total} probes` : ""))}`);
          } catch (e) {
            row = { id: m.id, error: e.message };
            spin.stop(`  ${c.red(ui.sym.fail)} ${m.id} ${c.dim(e.message.slice(0, 80))}`);
          }
        }
        Object.assign(row, {
          id: m.id, size: m.size, ctx: prep.ctx, loadMs, at: Date.now(),
        });
        // Saved after every model, not at the end: a twenty-minute run that is
        // interrupted at model four should keep the three it already paid for.
        fit.save(fit.record(db, row));
      }

      const rows = fit.rowsFor(db, all);
      if (wantJson) { console.log(JSON.stringify({ measured: rows }, null, 2)); return; }
      for (const l of fit.renderMeasured(rows)) console.log(l);
      for (const l of fit.renderVerdict(rows)) console.log(l);
      console.log("");
      return;
    }

    case "memory": {
      const want = argv[1];
      if (want) {
        if (!MEMORY_PROFILES[want]) {
          die(`unknown profile "${want}". Try: ${Object.keys(MEMORY_PROFILES).join(", ")}`);
        }
        saveConfig({ ...cfg, memoryProfile: want });
        console.log(`  ${c.green(ui.sym.ok)} memory profile set to ${c.accent(want)} ` +
          c.dim("(restart the server to apply)"));
        return;
      }
      const cur = cfg.memoryProfile || DEFAULT_PROFILE;
      for (const [name, p] of Object.entries(MEMORY_PROFILES)) {
        const mark = name === cur ? c.accent("❯") : " ";
        console.log(`  ${mark} ${name.padEnd(10)} ${c.dim(
          `prompt cache ${p.cacheRamMiB} MiB · ${p.modelsMax} model${p.modelsMax > 1 ? "s" : ""} resident · ` +
          (p.sleepIdleSeconds > 0 ? `sleeps after ${p.sleepIdleSeconds / 60} min idle` : "never sleeps"))}`);
      }
      return;
    }

    case "agent": {
      // --resume [id] / --continue: settled before the model, so a resumed
      // session comes back on the model it used unless one is named.
      const resumed = await require("../lib/agent/run").resolveResume(argv, process.cwd());
      if (resumed.cancelled) return;
      if (resumed.none) console.log(`  ${c.dim("no saved sessions for this folder · starting a new one")}`);
      argv.splice(0, argv.length, ...resumed.argv);
      const all = models.discover({ meta: true });
      const got = await arcFor(cfg, argv);
      const sel = got && got.named
        ? { model: arcModel(got.arc, all, cfg) }
        : pickModel(all, argv, (resumed.session && resumed.session.modelRef) || cfg.lastModel);
      if (sel.error) die(sel.error);
      const m = sel.model;
      if (!m) die("no models found");
      const pIdx = argv.indexOf("-p");
      const budget = await planningBudget(cfg);
      const { best } = contextChoices(m, budget);
      const prep = await prepareModel(cfg, m, best.ctx, best.cacheType);
      if (prep.failed) die("could not load the model");
      saveConfig({ ...cfg, lastModel: m.id });
      const prompt = pIdx > 0 ? argv.slice(pIdx + 1).join(" ") : null;
      // Auto mode is remembered from the menu; --yolo and --ask still win.
      const auto = argv.includes("--yolo") ||
        (cfg.autoMode && !argv.includes("--ask"));
      await require("../lib/agent/run").start({
        port: prep.port,
        model: prep.servedId,
        nCtx: prep.ctx,
        // What the model file declares beats the Arc's general setting: its authors tuned it for these weights.
        sampling: { ...(got ? got.arc.sampling || {} : {}), ...((models.loadMeta(m) || {}).sampling || {}) },
        systemPrompt: got ? require("../lib/arcs").compose(got.arc, { surface: "agent", nCtx: prep.ctx }) : undefined,
        arcName: got ? got.arc.name : null,
        cwd: process.cwd(),
        prompt,
        approve: auto ? "yolo" : "ask",
        rc: argv.includes("--rc"),
        cfg,
        session: resumed.session,
        modelRef: m.id,
        // --machine and --no-machine answer for this run and settle the
        // question; otherwise the stored answer stands, and an unasked one is
        // asked here rather than assumed.
        machine: argv.includes("--no-machine") ? false
          : await wantMachine(cfg, { assume: argv.includes("--machine") ? true : undefined }),
        // Desktop control and the web each have their own switch (arcflare mcp
        // enable|disable desktop|web); a flag answers for this run only.
        ...(() => {
          const flag = (name) => (argv.includes(`--no-${name}`) ? false : argv.includes(`--${name}`) ? true : undefined);
          const now = loadConfig();
          const sw = require("../lib/agent/run").toolSwitches(
            { ...now, machine: argv.includes("--no-machine") ? false : now.machine },
            { desktop: flag("desktop"), web: flag("web") });
          return { desktop: sw.desktop, web: sw.web };
        })(),
      });
      return;
    }

    case "sandbox": {
      const value = (name) => { const i = argv.indexOf(name); if (i < 0) return null; const v = argv[i + 1]; if (!v || v.startsWith("-")) die(`${name} needs a value`); argv.splice(i, 2); return v; };
      const pAt = argv.indexOf("-p");
      const prompt = pAt > 0 ? argv.splice(pAt).slice(1).join(" ") : null;
      const allow = (value("--allow") || "").split(",").map((x) => x.trim()).filter(Boolean);
      const folder = value("--folder");
      const fresh = argv.includes("--rebuild");
      if (!prompt && !process.stdin.isTTY && !fresh) die('say what to do: arcflare sandbox [model] -p "task"');
      const sandbox = require("../lib/sandbox");
      let ready;
      try { ready = sandbox.prepare({ allow, folder, fresh }); } catch (e) { die(e.message); }
      if (fresh && !prompt) { console.log(`  ${c.green(ui.sym.ok)} sandbox rebuilt`); return; }
      const sel = pickModel(models.discover({ meta: true }), argv, cfg.lastModel);
      if (sel.error) die(sel.error);
      if (!sel.model) die("no models found");
      const { best } = contextChoices(sel.model, await planningBudget(cfg));
      const prep = await prepareModel(cfg, sel.model, best.ctx, best.cacheType);
      if (prep.failed) die("could not load the model");
      const r = await sandbox.start({
        ready, prompt, port: prep.port, model: prep.servedId, nCtx: prep.ctx,
        sampling: (models.loadMeta(sel.model) || {}).sampling || {},
      }).catch((e) => die(e.message));
      if (!r.ok) process.exitCode = 1;
      return;
    }

    // Questions in GitHub comments, answered by the model here (lib/github.js).
    case "github": {
      const github = require("../lib/github");
      const at = argv.indexOf("--repo");
      const repos = at > 0 ? (argv.splice(at, 2)[1] || "").split(",").map((x) => x.trim()).filter(Boolean) : [];
      if (!repos.length || !repos.every((r) => /^[\w-]+\/[\w.-]+$/.test(r))) die("say which repositories: arcflare github [model] --repo owner/name,owner/other");
      const aAt = argv.indexOf("--allow");
      const allow = aAt > 0 ? (argv.splice(aAt, 2)[1] || "").split(",").map((x) => x.trim()).filter(Boolean) : [];
      const wAt = argv.indexOf("--work");
      const works = wAt > 0 && !!argv.splice(wAt, 1);
      if (allow.length && !works) die("--allow is for --work: the sites that its sandbox may reach");
      const mAt = argv.indexOf("--merge");
      const merges = mAt > 0 && !!argv.splice(mAt, 1);
      if (merges && !works) die("--merge is for --work: it merges what the model made, when GitHub's checks pass");
      const cAt = argv.indexOf("--checker");
      const checker = cAt > 0 ? Number(argv.splice(cAt, 2)[1]) : 0;
      if (cAt > 0 && !(Number.isInteger(checker) && checker > 0 && checker < 65536)) die("--checker needs the port on this computer where a second model answers");
      if (checker && !works) die("--checker is for --work: a second model that reviews each change before it is sent");
      const rAt = argv.indexOf("--reviewer");
      const name = rAt > 0 ? argv.splice(rAt, 2)[1] || "" : null;
      if (name !== null && !/^[a-z\d][a-z\d-]*$/i.test(name)) die("--reviewer needs the name of a GitHub account");
      const sel = pickModel(models.discover({ meta: true }), argv, cfg.lastModel);
      if (sel.error) die(sel.error);
      if (!sel.model) die("no models found");
      const token = github.findToken();
      if (!token) die("not signed in to GitHub: run gh auth login, or set GH_TOKEN");
      const api = github.client(token);
      const conn = await github.connect(api, repos).catch((e) => die(e.message));
      let reviewer = null;
      if (name) {
        if (conn.me.login.toLowerCase() === name.toLowerCase()) die(`${name} is the account in use, and the reviewer has to be another one: run gh auth switch to go back to your own`);
        const own = process.env.ARCFLARE_REVIEWER_TOKEN || github.findToken(name);
        if (!own) die(`no sign-in for ${name}: set ARCFLARE_REVIEWER_TOKEN to a token of that account, or run gh auth login with it and then gh auth switch`);
        const as = github.client(own);
        reviewer = { api: as, me: (await as("/user").catch((e) => die(e.message))).data };
        if (reviewer.me.login.toLowerCase() !== name.toLowerCase()) die(`GitHub says that the sign-in for ${name} belongs to ${reviewer.me.login}`);
      }
      let ready = null;
      if (works) try { ready = require("../lib/sandbox").prepare({ allow }); } catch (e) { die(e.message); }
      const log = (t) => console.log(`  ${c.dim(new Date().toLocaleTimeString())} ${t.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")}`);
      console.log(`  ${c.green(ui.sym.ok)} waiting for comments by ${c.accent(conn.me.login)} that start with ${c.accent("/arc")} on ${repos.join(", ")}`);
      if (reviewer) console.log(`  ${c.green(ui.sym.ok)} and for your review requests to ${c.accent(reviewer.me.login)}`);
      console.log(`  ${c.dim(`${displayName(sel.model)} loads at the first question. ${works ? `It works in a closed container and opens ${merges ? "pull requests" : "draft pull requests. It never merges"}.` : "It can only answer, not change anything."} Ctrl-C stops.`)}`);
      if (works) console.log(`  ${c.green(ui.sym.ok)} ${c.accent("/arc do <task>")} makes a draft pull request; sites it may reach: ${ready.sites.join(", ") || "none"}`);
      if (merges) console.log(`  ${c.accent(ui.sym.warn)} what it makes is merged without you when GitHub's checks pass. Ctrl-C stops that too`);
      if (conn.open.length) console.log(`  ${c.accent(ui.sym.warn)} anyone can read the answers on ${conn.open.join(", ")}`);
      await github.watch({
        ...conn, api, repos, reviewer, log, model: displayName(sel.model), pending: merges ? new Set() : null, web: works && ready.sites.length > 0,
        work: works ? (job) => require("../lib/github-work").work({
          ...job, ready,
          load: async () => {
            const { port, id, ctx } = await loadQuietly(cfg, sel.model, log);
            return { port, id, ctx: ctx || await engine.servedContext(port, id) || 4096, sampling: (models.loadMeta(sel.model) || {}).sampling || {} };
          },
          check: checker ? async () => {
            const [id] = await engine.listServed(checker);
            if (!id) throw new Error(`no model answers on port ${checker}`);
            return { port: checker, id, ctx: await engine.servedContext(checker, id) || 8192, sampling: { temperature: 0.3 } };
          } : null,
        }) : null,
        ask: async ({ system, build }) => {
          const { port, id, ctx } = await loadQuietly(cfg, sel.model, log);
          const nCtx = ctx || await engine.servedContext(port, id) || 4096;
          // A third of the context is for the answer and its thinking. Code is about 2.5 characters a token.
          const room = Math.min(github.MAX_TEXT, Math.floor((nCtx * 2 / 3 - 600) * 2.5));
          const messages = [{ role: "system", content: system }, { role: "user", content: await build(room) }];
          return chatOnce(port, id, messages, () => {}, { max_tokens: Math.floor(nCtx / 3) }, { signal: AbortSignal.timeout(20 * 60000) });
        },
      });
      return;
    }

    // The machine server: a client spawns `arcflare mcp` and talks JSON-RPC on
    // stdio, so nothing here may print to stdout.
    case "mcp": {
      if (argv.includes("--install")) return installMcp(cfg, argv);
      if (argv[1] === "login" || argv[1] === "logout") return mcpAuth(argv);
      if (["trust", "untrust", "trusted"].includes(argv[1])) return mcpTrust(argv);
      if (argv[1] === "enable" || argv[1] === "disable") {
        const on = argv[1] === "enable";
        const part = argv[2];
        if (part === "desktop" || part === "web") {
          saveConfig({ ...cfg, [part]: on });
          const what = part === "web" ? "web search and page reading" : "desktop control";
          const note = part === "web" ? "searches the web · reads pages · public internet only" : "sees the screen · moves the mouse · types";
          console.log(`  ${c.green(ui.sym.ok)} ${what} ${on ? "on" : "off"} ${c.dim(on ? note : "for the agent, from the next session")}`);
          return;
        }
        if (part && part !== "machine") die("usage: arcflare mcp enable|disable [machine|desktop|web]");
        saveConfig({ ...cfg, machine: on });
        console.log(on
          ? `  ${c.green(ui.sym.ok)} machine server on ${c.dim(MACHINE_NOTE)}`
          : `  ${c.green(ui.sym.ok)} machine server off ${c.dim("the agent keeps files, search and the shell")}`);
        return;
      }
      require("./arcflare-mcp.js").main(argv.slice(1));
      return;
    }

    case "abliterate":
      return abliterateCommand(cfg, argv);

    case "gen":
    case "generate":
      return genCommand(cfg, argv);
    // `arcflare say "hi"` is `arcflare gen tts "hi"`: the short way to the most common request.
    case "say":
      return genCommand(cfg, ["gen", "tts", ...argv.slice(1)]);
    case "voice":
    case "voices":
      return voiceCommand(argv.slice(1));

    case "update":
    case "upgrade":
      return updateCommand(cfg, argv);
    case "rust":
      return rustCommand(argv);
    case "arcproof":
      return arcproofCommand(argv);

    case "arcs":
    case "arc":
      return arcsCommand(cfg, argv);
    // The names Ollama uses for the same things.
    case "create":
      return arcsCommand(cfg, ["arcs", "create", ...argv.slice(1)]);
    case "show":
      return arcsCommand(cfg, ["arcs", "show", ...argv.slice(1)]);

    case "store":
      return storeCommand(cfg, argv);

    case "shop":
    case "hub":
      return shopCommand(cfg, argv);

    case "uninstall":
    case "delete":
    case "remove":
      return uninstallCommand(cfg, argv);

    case "rc":
    case "remote":
      return rcCommand(cfg, argv);
    case "phone":
      return require("../lib/hub/cli").command(cfg, argv);
    case "report":
    case "bug":
      return reportCommand(argv);
    case "harness":
    case "harnesses":
      return harnessCommand(argv);

    case "logs": {
      const i = argv.indexOf("-n");
      console.log(engine.tailLog(i >= 0 ? Number(argv[i + 1]) : 40));
      return;
    }

    case "doctor": {
      // One table per area, a status mark on every row, and a closing tally,
      // so the one red line stands out instead of hiding in a list.
      const ok = (yes) => (yes ? c.green(ui.sym.ok) : c.red(ui.sym.fail));
      const idle = c.dim(ui.sym.dot);
      let problems = 0;
      const mark = (state) => { if (state === false) problems++; return state === null ? idle : ok(state); };
      const block = (title, rows) => {
        console.log(ui.section(title));
        console.log(ui.table(rows.map(([state, label, value]) => [mark(state), label, value])));
        console.log("");
      };

      const backend = require("../lib/backend");
      const surveyed = backend.survey(path.join(HOME, "backends.json"));
      const active = backend.choose(surveyed, cfg.backend);
      const exe = engine.findServer(cfg.llamaServer, cfg.backend);
      const budget = freeDeviceBytes(cfg);
      const all = models.discover({ meta: true });
      console.log(ui.banner(c.dim("doctor")));

      const lms = lmstudio.findLms(cfg.lmsPath);
      const lmsUp = lms ? await lmstudio.health(portFor({ ...cfg, engine: "lmstudio" })) : false;
      const lmsRt = lms && usesLmStudio(cfg) ? lmstudio.runtime(cfg) : null;
      block("engine", [
        [true, "engine", usesLmStudio(cfg) || packKind(cfg) ? `${engineName(cfg)} ${c.dim("· arcflare engine llamacpp to switch")}`
          : `llama.cpp ${c.dim("· arcflare engine lmstudio to switch")}`],
        [usesLmStudio(cfg) ? !!lms : (lms ? true : null), "LM Studio",
          c.dim(lms ? lms + (lmsUp ? " · server up" : "") + (lmsRt ? " · " + lmsRt : "") : "not found")],
        ...Object.keys(packEngine.ENGINES).map((k) => [k, packEngine.find(k, cfg)]).filter(([k, at]) => at || k === packKind(cfg))
          .map(([k, at]) => [!!at, packEngine.ENGINES[k].name, c.dim(at || "not found")]),
        [usesLmStudio(cfg) || packKind(cfg) ? (exe ? true : null) : !!exe, "llama-server", c.dim(exe || "not installed: arcflare engine install")],
        ...surveyed.map((b) => [
          b.ok ? true : null,
          `backend ${b.kind}`,
          (b.ok ? c.dim(b.devices.map((d) => d.name).join(", ")) : c.dim(b.note || "no devices")) +
            (active && b.id === active.id ? ` ${c.accent("active")}` : ""),
        ]),
        [true, "memory", c.dim(`${cfg.memoryProfile || DEFAULT_PROFILE} profile`)],
        [true, "device memory", `${ui.fmtBytes(budget)} ${c.dim("free")}`],
        [all.length > 0, "models", all.length ? `${all.length} ${c.dim("found")}` : c.dim("none: arcflare shop")],
      ]);

      block("harnesses", harness.list().map((h) => [
        h.installed ? true : null,
        h.label,
        c.dim(h.builtin ? "built in" : h.bin || "not installed"),
      ]));

      const mcpTools = require("../lib/mcp/tools").createServer({}).list().length;
      // Blender is the one application ArcFlare knows about by name, because
      // the Blender MCP tools are unusable until a live one answers and the
      // failure otherwise reads as a broken server.
      const bl = require("../lib/mcp/blender");
      const install = bl.find();
      const toolRows = [[true, "mcp server", `${mcpTools} ${c.dim("tools · arcflare mcp")}`]];
      if (install) {
        const live = await bl.bridgeStatus({ timeoutMs: 1500 });
        toolRows.push([true, "blender", c.dim(install.path)]);
        toolRows.push([live.reachable ? true : null, "blender bridge", c.dim(live.reachable
          ? `answering on port ${live.port}`
          : `port ${live.port}: not running (headless still works)`)]);
      } else {
        toolRows.push([null, "blender", c.dim("not found")]);
      }
      // Desktop control and the browser lean on programs outside ArcFlare, and on Linux those are not a
      // given: say which are here and exactly what to install for the ones that are not.
      const desk = require("../lib/mcp/desktop");
      const ds = desk.support();
      const helpers = ds.ok ? desk.helpers() : null;
      const lacking = helpers ? [
        !helpers.screenshot && "screenshots need ImageMagick, maim, scrot or gnome-screenshot",
        !helpers.clipboard && "the clipboard needs xclip, xsel or wl-clipboard",
      ].filter(Boolean) : [];
      toolRows.push([ds.ok ? (lacking.length ? null : true) : null, "desktop control",
        c.dim(ds.ok ? [ds.how, ds.note, ...lacking].filter(Boolean).join(` ${ui.sym.dot} `) : ds.how)]);
      const bs = new (require("../lib/mcp/browser").Browser)().support();
      toolRows.push([bs.ok ? true : null, "browser", c.dim(bs.how)]);
      block("tools", toolRows);

      const up = usesLmStudio(cfg) ? lmsUp : (await engine.status(cfg.port || DEFAULT_PORT)).running;
      block("server", [[up ? true : null, `port ${portFor(cfg)}`, up ? c.green("running") : c.dim("stopped")]]);

      console.log(problems
        ? `  ${c.red(ui.sym.fail)} ${problems} ${problems === 1 ? "problem" : "problems"} ${c.dim("above")}\n`
        : `  ${c.green(ui.sym.ok)} ${c.dim("all good")}\n`);
      return;
    }

    case "engine": {
      if (argv[1] === "install") {
        // The installers pass this on every run, also over an install whose owner chose an engine.
        const here = argv.includes("--if-missing") && (usesLmStudio(cfg) || packKind(cfg) ? engineName(cfg) : engine.findServer(cfg.llamaServer, cfg.backend));
        if (here) { console.log(`  ${c.green(ui.sym.ok)} there is an engine already ${c.dim(here)}`); return; }
        await engineInstall(argv.slice(2));
        return;
      }
      if (argv[1] === "lmstudio" || argv[1] === "lm-studio") {
        const li = argv.indexOf("--lms");
        const lmsPath = li >= 0 ? argv[li + 1] : cfg.lmsPath;
        const pi = argv.indexOf("--port");
        const lmstudioPort = pi >= 0 ? Number(argv[pi + 1]) : cfg.lmstudioPort;
        if (pi >= 0 && !(lmstudioPort > 0 && lmstudioPort < 65536)) die(`not a port: "${argv[pi + 1]}"`);
        const lms = lmstudio.findLms(lmsPath);
        if (li >= 0 && !lms) die(`no lms at ${lmsPath}`);
        saveConfig({ ...cfg, engine: "lmstudio", lmsPath: lmsPath || undefined,
          lmstudioPort: lmstudioPort || undefined });
        console.log(`  ${c.green(ui.sym.ok)} engine set to ${c.accent("LM Studio")} ` +
          c.dim(`port ${lmstudioPort || lmstudio.DEFAULT_PORT}`));
        if (lms) {
          console.log(`  ${c.dim("lms: " + lms)}`);
          const rt = lmstudio.runtime({ lmsPath });
          if (rt) console.log(`  ${c.dim("runtime:")} ${rt}`);
          console.log(`  ${c.dim("pick the runtime (Vulkan recommended on AMD):")} ${c.accent("arcflare engine runtime")}`);
        } else {
          console.log(`  ${c.red("!")} ${c.dim("lms not found. Install LM Studio (https://lmstudio.ai) and open it once,")}`);
          console.log(`    ${c.dim("or point at it: arcflare engine lmstudio --lms <path-to-lms>")}`);
        }
        return;
      }
      if (packEngine.ENGINES[argv[1]]) {
        const kind = argv[1], e = packEngine.ENGINES[kind], i = argv.indexOf("--path");
        const set = i >= 0 ? path.resolve(argv[i + 1] || die(`usage: arcflare engine ${kind} --path <path>`)) : cfg[e.setting];
        const exe = packEngine.find(kind, { [e.setting]: set });
        if (i >= 0 && !exe) die(`no ${kind} at ${set}`);
        if (usesLmStudio(cfg)) lmstudio.stop(cfg);
        else engine.stop();
        saveConfig({ ...cfg, engine: kind, [e.setting]: set });
        console.log(`  ${c.green(ui.sym.ok)} engine set to ${c.accent(e.name)} ${c.dim(exe || "")}`);
        console.log(`  ${c.dim(`It runs ${e.takes} files, on ${e.needs}.`)}`);
        if (kind === "strata") console.log(`  ${c.dim("A first start can download Strata's own files for your card and the model, without asking.")}`);
        if (!exe) console.log(`  ${c.red(ui.sym.fail)} ${c.dim(`${kind} not found. Install it from ${e.url}, or say where it is: arcflare engine ${kind} --path <path>`)}`);
        console.log(`  ${c.dim("back to llama.cpp:")} ${c.accent("arcflare engine llamacpp")}`);
        return;
      }
      if (argv[1] === "lmruntime") {
        // LM Studio's llama.cpp build under ArcFlare's own router, following LM Studio's selected runtime.
        const exe = lmstudio.runtimeServer();
        if (!exe) die("LM Studio's runtime was not found. Install LM Studio, open it once, and pick a runtime in it");
        if (usesLmStudio(cfg)) lmstudio.stop(cfg);
        if (packKind(cfg)) engine.stop();
        saveConfig({ ...cfg, engine: undefined, llamaServer: engine.LMSTUDIO_RUNTIME, backend: undefined });
        console.log(`  ${c.green(ui.sym.ok)} engine set to ${c.accent("LM Studio's llama.cpp")} ${c.dim(exe)}`);
        console.log(`  ${c.dim("It follows the runtime LM Studio has selected. It cannot download from Hugging Face; use")} ${c.accent("arcflare pull")}`);
        return;
      }
      if (argv[1] === "llamacpp" || argv[1] === "llama.cpp" || argv[1] === "llama-server") {
        if (usesLmStudio(cfg)) lmstudio.stop(cfg);
        if (packKind(cfg)) engine.stop();
        saveConfig({ ...cfg, engine: undefined,
          llamaServer: cfg.llamaServer === engine.LMSTUDIO_RUNTIME ? undefined : cfg.llamaServer });
        console.log(`  ${c.green(ui.sym.ok)} engine set to ${c.accent("llama.cpp")} ${c.dim("(ArcFlare's own llama-server)")}`);
        return;
      }
      if (argv[1] === "runtime") {
        // LM Studio picks its runtime interactively, so hand over the terminal.
        const lms = lmstudio.findLms(cfg.lmsPath);
        if (!lms) die("LM Studio's lms command was not found");
        const sub = argv[2] || "select";
        const r = require("child_process").spawnSync(lms, ["runtime", sub, ...argv.slice(3)], { stdio: "inherit" });
        process.exitCode = r.status || 0;
        return;
      }
      if (usesLmStudio(cfg)) {
        const lms = lmstudio.findLms(cfg.lmsPath);
        console.log(`  ${lms ? c.green(ui.sym.ok) : c.red(ui.sym.fail)} engine ${c.accent("LM Studio")} ` +
          c.dim(lms || "lms not found"));
        const rt = lms && lmstudio.runtime(cfg);
        if (rt) console.log(`  ${c.dim("runtime:")} ${rt}`);
        console.log(c.dim("  arcflare engine runtime    pick LM Studio's runtime (Vulkan, ROCm, CUDA, CPU)"));
        console.log(c.dim("  arcflare engine llamacpp   switch back to ArcFlare's own llama-server"));
        return;
      }
      if (packKind(cfg)) {
        const at = packEngine.find(packKind(cfg), cfg);
        console.log(`  ${at ? c.green(ui.sym.ok) : c.red(ui.sym.fail)} engine ${c.accent(engineName(cfg))} ${c.dim(at || "not found")}`);
        console.log(c.dim("  arcflare engine llamacpp   switch back to ArcFlare's own llama-server"));
        return;
      }
      const exe = engine.findServer(cfg.llamaServer, cfg.backend);
      if (exe) console.log(`  ${c.green(ui.sym.ok)} llama-server ${c.dim(exe)}`);
      else console.log(`  ${c.red(ui.sym.fail)} llama.cpp isn't installed: ${c.accent("arcflare engine install")}`);
      console.log(c.dim("  arcflare engine install [--vulkan|--cuda|--cpu|--rocm]   download llama.cpp for this machine"));
      console.log(c.dim("  arcflare engine lmstudio [--lms <path>] [--port N]     run models in LM Studio instead"));
      console.log(c.dim("  arcflare engine lmruntime                              use LM Studio's llama.cpp build with ArcFlare"));
      console.log(c.dim("  arcflare engine strata|basalt [--path <path>]          run models in Strata or Basalt instead"));
      return;
    }

    case "set-engine": {
      const p = argv[1];
      if (!p) die("usage: arcflare set-engine <path-to-llama-server>");
      const found = engine.findServer(p);
      if (!found) die(`no llama-server at ${p}`);
      saveConfig({ ...cfg, llamaServer: found });
      console.log(`  ${c.green(ui.sym.ok)} engine set to ${c.dim(found)}`);
      return;
    }

    case "path":
      console.log(HOME);
      return;

    case "version":
    case "--version":
    case "-v":
      console.log("arcflare " + VERSION);
      return;

    case "help":
    case "--help":
    case "-h":
      console.log(helpText());
      return;

    default:
      // `arcflare qwen3.8` is a friendly alias for `arcflare run qwen3.8`
      if (!cmd.startsWith("-")) {
        process.argv.splice(2, 0, "run");
        return main();
      }
      console.log(helpText());
      process.exitCode = 1;
  }
}

// Guarded so the tests can require this file for its pure helpers without
// the CLI running itself on import.
if (require.main === module) {
  // `arcflare shop --json | head` closes the pipe early. That is not an error.
  process.stdout.on("error", (e) => { if (e.code !== "EPIPE") throw e; process.exit(); });
  main().catch((e) => die(e && e.stack ? e.stack : String(e)));
}

module.exports = { pickModel, ubatchFor, chatOnce, chatMarkdown, DEFAULT_UBATCH, MIN_UBATCH };
