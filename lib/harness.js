// Harness integration: detect the coding agents installed on this machine,
// point them at ArcFlare's OpenAI-compatible endpoint, and launch them.
//
// Rules of engagement for other people's config files:
//   * back up before the first write
//   * prefer the tool's own config command over editing its file by hand
//   * only touch the keys we own; never rewrite the whole document

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const EXE = process.platform === "win32" ? ".exe" : "";
const HOME = os.homedir();

function which(cmd) {
  const w = process.platform === "win32" ? "where" : "which";
  const r = spawnSync(w, [cmd], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const first = (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  return first || null;
}

// With shell:true, Node hands cmd.exe the bare words joined by spaces, so a
// folder named `a & calc` would run calc. Quote each argument for the program
// (backslashes before a quote doubled), then caret-escape cmd.exe's
// metacharacters - twice for a .cmd/.bat shim, which re-reads its %* once more.
// A % is refused instead (see below).
const CMD_META = /[()[\]!^"`<>&|;, *?]/g;
function cmdLine(bin, args) {
  if (process.platform !== "win32") return [bin, args];
  // cmd.exe expands %VAR% before it reads carets, so no escaping makes % safe.
  const bad = [bin, ...args].find((a) => String(a).includes("%"));
  if (bad !== undefined) {
    throw new Error(`On Windows, ArcFlare cannot pass a "%" safely through cmd.exe. Rename the folder or drop the % from: ${bad}`);
  }
  const times = /\.(cmd|bat)$/i.test(bin) ? 2 : 1;
  const esc = (s, n) => { for (let i = 0; i < n; i++) s = s.replace(CMD_META, "^$&"); return s; };
  const quote = (a) => `"${String(a).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return [[esc(bin, 1), ...args.map((a) => esc(quote(a), times))].join(" "), []];
}

function firstExisting(...paths) {
  for (const p of paths) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// Keeps the file as it was before ArcFlare first touched it. When there was none, an
// empty backup records that, so a later run never copies ArcFlare's own file over it.
function backup(file) {
  const bak = file + ".arcflare-bak";
  if (fs.existsSync(bak)) return bak;
  if (fs.existsSync(file)) fs.copyFileSync(file, bak);
  else { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(bak, ""); }
  return bak;
}

// Write to a temp file in the same folder, then rename over the target, so a crash
// or a full disk leaves the old file whole. A symlinked config (dotfile managers)
// is written through, and the existing file mode (0600 on a file holding keys) is kept.
function writeFile(file, text) {
  try { file = fs.realpathSync(file); } catch { /* new file */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // One temp file per process, so two writers never share one. A write takes milliseconds,
  // so a temp file older than 10 minutes is a crash's leftover, whichever machine wrote it.
  const tmp = `${file}.arcflare-tmp-${process.pid}`;
  const dir = path.dirname(file), stem = path.basename(file) + ".arcflare-tmp-";
  for (const n of fs.readdirSync(dir)) {
    if (!n.startsWith(stem)) continue;
    let age = 0;
    try { age = Date.now() - fs.statSync(path.join(dir, n)).mtimeMs; } catch { /* gone already */ }
    if (age > 10 * 60e3) fs.rmSync(path.join(dir, n), { force: true });
  }
  let mode;
  try { mode = fs.statSync(file).mode & 0o777; } catch { /* new file: default mode */ }
  try {
    fs.writeFileSync(tmp, text, mode === undefined ? {} : { mode });
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw e;
  }
}

/** Strip // and /* *​/ comments so JSONC can go through JSON.parse. */
function parseJsonc(text) {
  // Strings are matched whole (an escaped backslash may end one) so a // or a
  // ",}" inside a value is never mistaken for a comment or a trailing comma.
  const str = '"(?:\\\\.|[^"\\\\])*"';
  const stripped = text.replace(/^\uFEFF/, "")   // Notepad and PowerShell can put a byte-order mark first
    .replace(new RegExp(`${str}|(//[^\\n\\r]*|/\\*[\\s\\S]*?\\*/)`, "g"), (m, g) => (g ? "" : m))
    .replace(new RegExp(`${str}|,(?=\\s*[}\\]])`, "g"), (m) => (m === "," ? "" : m));
  return JSON.parse(stripped);
}

/** A TOML basic string: JSON escaping is valid TOML, so a quote or newline in a model id cannot add keys. */
const tomlStr = (v) => JSON.stringify(String(v));

const BASE = (port) => `http://127.0.0.1:${port}/v1`;

// ---------------------------------------------------------------- auto mode --
//
// Every harness that runs tools has its own name for the same thing - do it
// without stopping to ask - and every one of them can be told at launch. That
// is where we want it: which commands a person is willing to wave through is
// their standing policy, and an argument we pass for one run cannot outlive the
// run. Nothing here writes an approval setting into anyone's config file.
//
// Each harness that has one carries an `auto` descriptor:
//
//   flags      what to pass on the command line
//   env        the same switch for a harness that has no flag to pass
//   conflicts  arguments that mean the user already answered, so we say nothing
//   label      what we actually do, shown in the menu
//   note       what auto mode costs, in that tool's own terms

/** Launch arguments that put a harness into auto mode. */
function autoArgs(auto, approve, extra = []) {
  if (!auto || !auto.flags || approve !== "yolo") return [];
  // An explicit approval argument from the user wins. They answered the
  // question themselves, and two answers on one command line is how you end up
  // running under the one you did not mean.
  const owned = new Set([...auto.flags, ...(auto.conflicts || [])]);
  if ((extra || []).some((a) => owned.has(String(a).split("=")[0]))) return [];
  return [...auto.flags];
}

/** Environment for a harness whose auto mode is a variable rather than a flag. */
function autoEnv(auto, approve) {
  if (!auto || !auto.env || approve !== "yolo") return {};
  return { ...auto.env };
}

// ---------------------------------------------------------------- opencode --

const opencode = {
  id: "opencode",
  label: "OpenCode",
  detect() {
    const bin = which("opencode") ||
      firstExisting(path.join(process.env.LOCALAPPDATA || "", "hermes", "node", "opencode" + EXE));
    return { installed: Boolean(bin), bin };
  },
  configFile() {
    const dir = process.env.XDG_CONFIG_HOME || path.join(HOME, ".config");
    return firstExisting(
      path.join(dir, "opencode", "opencode.jsonc"),
      path.join(dir, "opencode", "opencode.json"),
    ) || path.join(dir, "opencode", "opencode.json");
  },
  configure({ port, model, ctx, apiKey }) {
    const file = this.configFile();
    const notes = [];
    let cfg = {};
    if (fs.existsSync(file)) {
      try { cfg = parseJsonc(fs.readFileSync(file, "utf8")); }
      catch (e) { return { ok: false, notes: [`could not parse ${file}: ${e.message}`] }; }
      backup(file);
    } else backup(file);
    cfg.$schema = cfg.$schema || "https://opencode.ai/config.json";
    cfg.provider = cfg.provider || {};
    const models = {};
    models[model.id] = {
      name: `${model.label} (ArcFlare)`,
      tool_call: true,
      limit: { context: ctx, output: Math.min(32768, Math.floor(ctx / 4)) },
    };
    cfg.provider.arcflare = {
      npm: "@ai-sdk/openai-compatible",
      name: "ArcFlare (local)",
      options: { baseURL: BASE(port), apiKey: apiKey || "arcflare" },
      models,
    };
    cfg.model = `arcflare/${model.id}`;
    // .jsonc and .json both parse as JSON once written plainly.
    writeFile(file, JSON.stringify(cfg, null, 2) + "\n");
    notes.push(`wrote ${file}`);
    return { ok: true, notes, file };
  },
  // opencode's own flag, in its own words: "auto-approve permissions that are
  // not explicitly denied". Anything denied in their config stays denied.
  auto: {
    label: "--auto",
    note: "approves anything not explicitly denied",
    flags: ["--auto"],
  },
  launch({ bin, args, approve }) {
    const extra = args || [];
    return spawn(...cmdLine(bin, [...autoArgs(this.auto, approve, extra), ...extra]),
      { stdio: "inherit", shell: process.platform === "win32" });
  },
};

// ------------------------------------------------------------------- codex --

const codex = {
  id: "codex",
  label: "Codex CLI",
  detect() {
    const bin = which("codex");
    return { installed: Boolean(bin), bin };
  },
  configFile() {
    return path.join(process.env.CODEX_HOME || path.join(HOME, ".codex"), "config.toml");
  },
  configure({ port, model, ctx }) {
    const file = this.configFile();
    let text = "";
    if (fs.existsSync(file)) {
      text = fs.readFileSync(file, "utf8");
      backup(file);
    } else backup(file);
    // Drop any block we previously wrote, then re-add it.
    // The block runs until the next line that opens a table, so a "[" inside a value cannot cut it short.
    text = text.replace(/\n*^\[model_providers\.arcflare\][^\n]*(?:\n(?![ \t]*\[).*)*/gm, "\n");
    // Only the top-level keys are ours: a `model = …` under [profiles.x] or another table is the user's and stays.
    const firstTable = text.search(/^[ \t]*\[/m);
    let top = firstTable < 0 ? text : text.slice(0, firstTable);
    const tables = firstTable < 0 ? "" : text.slice(firstTable);
    for (const k of ["model", "model_provider", "model_context_window", "model_auto_compact_token_limit"]) {
      top = top.replace(new RegExp(`^[ \\t]*${k}[ \\t]*=.*(?:\\r?\\n|$)`, "gm"), "");
    }
    text = (top.trim() ? top.trim() + "\n\n" : "") + tables;
    text = text.trimStart();

    const head =
      `model = ${tomlStr(model.id)}\n` +
      `model_provider = "arcflare"\n` +
      `model_context_window = ${ctx}\n` +
      // Codex has no metadata entry for a local model, so it falls back to a
      // compaction point meant for far smaller windows. Leave 20% headroom and
      // it compacts on our terms rather than the fallback's.
      `model_auto_compact_token_limit = ${Math.floor(ctx * 0.8)}\n`;
    const block =
      `\n[model_providers.arcflare]\n` +
      `name = "ArcFlare (local)"\n` +
      `base_url = ${tomlStr(BASE(port))}\n` +
      // Codex 0.152+ dropped the chat wire API and refuses to load a config
      // that still asks for it. llama-server implements /v1/responses, so the
      // API Codex now requires is one we can actually serve.
      `wire_api = "responses"\n` +
      `env_key = "ARCFLARE_API_KEY"\n`;

    writeFile(file, head + (text ? "\n" + text.trim() + "\n" : "") + block);
    return { ok: true, notes: [`wrote ${file}`], file };
  },
  // Codex splits the question in two - an approval policy and a sandbox - and
  // `-a never` alone still runs every command inside the sandbox, where a write
  // outside the workspace fails instead of asking. Only the bypass flag means
  // what the menu says. It is a real sandbox on every platform Codex supports,
  // Windows included (`codex sandbox` runs under a restricted token there), so
  // this genuinely takes the walls down rather than just silencing a prompt.
  auto: {
    label: "--dangerously-bypass-approvals-and-sandbox",
    note: "and drops Codex's sandbox",
    flags: ["--dangerously-bypass-approvals-and-sandbox"],
    conflicts: ["-a", "--ask-for-approval", "-s", "--sandbox", "--approve-for-me"],
  },
  // Codex talks to the model through lib/codex-shim.js, which folds Codex's
  // developer message into the system prompt so chat templates that allow only
  // one system message (Qwen's, and others) do not fail with a 500. The shim
  // lives in this process, so it is only there while ArcFlare launched Codex.
  // A bare TOML value that does not parse is taken as a string by `codex -c`,
  // which keeps quotes (and cmd.exe's handling of them) out of the argument.
  async launch({ bin, args, port, approve }) {
    const extra = args || [];
    const shim = await require("./codex-shim").start(port);
    const via = ["-c", `model_providers.arcflare.base_url=${BASE(shim.address().port)}`];
    return spawn(...cmdLine(bin, [...via, ...autoArgs(this.auto, approve, extra), ...extra]), {
      stdio: "inherit",
      shell: process.platform === "win32",
      env: { ...process.env, ARCFLARE_API_KEY: process.env.ARCFLARE_API_KEY || "arcflare" },
    });
  },
};

// ------------------------------------------------------------------ hermes --

function hermesBin() {
  return which("hermes") ||
    firstExisting(path.join(process.env.LOCALAPPDATA || "", "hermes", "bin", "hermes" + EXE));
}

// Where `hermes desktop` leaves its packaged Electron app, derived from the
// CLI's own location. Finding nothing is not an error - it just means we let
// Hermes build rather than assert a layout we cannot see.
function desktopPrebuilt(bin) {
  const exe = bin || hermesBin();
  if (!exe) return false;
  const release = path.join(path.dirname(path.dirname(exe)),
    "hermes-agent", "apps", "desktop", "release");
  for (const n of ["win-unpacked", "linux-unpacked", "mac", "mac-arm64"]) {
    try {
      const d = path.join(release, n);
      if (fs.existsSync(d) && fs.readdirSync(d).length) return true;
    } catch { /* unreadable is the same as absent */ }
  }
  return false;
}

function hermesSet(bin, key, value) {
  const r = spawnSync(...cmdLine(bin, ["config", "set", key, String(value), "--force"]),
    { encoding: "utf8", shell: process.platform === "win32" });
  return r.status === 0;
}

const hermes = {
  id: "hermes",
  label: "Hermes Agent",
  session: "hermes",
  detect() {
    const bin = hermesBin();
    return { installed: Boolean(bin), bin };
  },
  configure({ port, model, apiKey, bin, cwd }) {
    const exe = bin || hermesBin();
    if (!exe) return { ok: false, notes: ["hermes not found"] };
    const notes = [];
    // Use Hermes' own config command rather than editing its YAML by hand.
    const pairs = [
      ["providers.arcflare.base_url", BASE(port)],
      ["providers.arcflare.api", BASE(port)],
      ["providers.arcflare.default_model", model.id],
      ["providers.arcflare.model", model.id],
      ["providers.arcflare.discover_models", "true"],
      ["model.provider", "arcflare"],
      ["model.base_url", BASE(port)],
      ["model.api_key", apiKey || "arcflare"],
      ["model.default", model.id],
      // Where Hermes' tools actually operate. Neither the process working
      // directory nor `--in` moves them - the default `terminal.cwd: .`
      // resolves to the user's home, so `arcflare use hermes` inside a project
      // would otherwise hand you an agent editing files in ~. Re-pointed on
      // every `use`, so it tracks whichever project you ran it from.
      ["terminal.cwd", cwd || process.cwd()],
    ];
    let failed = 0;
    for (const [k, v] of pairs) if (!hermesSet(exe, k, v)) failed++;
    notes.push(failed
      ? `hermes config: ${pairs.length - failed}/${pairs.length} keys set`
      : `hermes config updated (${pairs.length} keys)`);
    return { ok: failed < pairs.length, notes };
  },
  // Hermes' own flag. Its hardline blocklist still refuses what it refuses -
  // `--yolo` skips the approval prompts, it does not unlock the commands the
  // tool will not run at all.
  auto: {
    label: "--yolo",
    note: "its hardline blocklist still applies",
    flags: ["--yolo"],
    conflicts: ["--safe-mode"],
  },
  launch({ bin, model, args, approve, env }) {
    const extra = args || [];
    // Scopes session restore to this project, so `--resume`/`-c` picks up the
    // work you did here rather than the last thing you touched anywhere.
    // Measured: this does NOT move where the tools operate - `terminal.cwd`,
    // set in configure() above, is the only thing that does.
    const where = extra.includes("--in") || extra.includes("--no-restore-cwd")
      ? []
      : ["--in", process.cwd()];
    const a = ["--provider", "arcflare", "-m", model.id, ...where,
      ...autoArgs(this.auto, approve, extra), ...extra];
    return spawn(...cmdLine(bin, a), { stdio: "inherit", shell: process.platform === "win32", env: { ...process.env, ...(env || {}) } });
  },
};

const hermesDesktop = {
  ...hermes,
  id: "hermes-desktop",
  session: null,  // not tested in the window: see arcproof() below
  label: "Hermes Desktop",
  detect() {
    const bin = hermesBin();
    return { installed: Boolean(bin), bin, note: "launches `hermes desktop`" };
  },
  // Desktop has no --yolo to pass: in the app the switch is /yolo or the status
  // bar. HERMES_YOLO_MODE is the same switch thrown before the process starts -
  // `hermes desktop` hands its environment to Electron, Electron hands it to the
  // Python backend it spawns, and the backend freezes the value at import - so
  // the window opens already in auto mode rather than waiting to be toggled.
  auto: {
    label: "HERMES_YOLO_MODE=1",
    note: "the window opens with approvals off",
    env: { HERMES_YOLO_MODE: "1" },
  },
  launch({ bin, model, args, approve }) {
    const extra = args || [];
    // `hermes desktop` reinstalls workspace deps and rebuilds the Electron app
    // on every launch, silently, for minutes - even when the packaged app is
    // sitting right there. Skip it when we can see the built artefact; if we
    // cannot find it, let Hermes build as usual rather than guess.
    const skip = extra.includes("--skip-build") || extra.includes("--force-build") ||
      !desktopPrebuilt(bin) ? [] : ["--skip-build"];
    const a = ["desktop", ...skip, ...extra];
    return spawn(...cmdLine(bin, a), {
      stdio: "inherit",
      shell: process.platform === "win32",
      env: { ...process.env, ...autoEnv(this.auto, approve) },
    });
  },
};

// --------------------------------------------------------------- ArcProof --
//
// When the ArcProof compiler is here, a harness's agent is told for this one session to write new programs in it
// (lib/arcproof.js, forHarness). Only in the harness's own documented way, only where that way was tried with the real
// program, and never by writing into its settings or into the user's project. Where there is no such way, or the user
// has a system prompt of their own there, ArcFlare says so in one line and changes nothing.
//
//   Hermes Agent   HERMES_EPHEMERAL_SYSTEM_PROMPT ("never persisted to sessions"), tried with 0.23.6: it is added at the
//                  end of the system prompt. It takes the place of a personality or agent.system_prompt, so it is only
//                  set when the user has neither.
//   the others     no documented way for one session that we could try: OpenCode's `instructions` live in its config
//                  files, Codex was not here to try `developer_instructions` with, and Hermes Desktop, dsh, CodeWhale
//                  and Deep Code have none we found.

/** Does Hermes have a system prompt of the user's: a personality or agent.system_prompt? Unknown counts as yes. */
function hermesOwnPrompt(bin) {
  for (const key of ["display.personality", "agent.system_prompt"]) {
    const r = spawnSync(...cmdLine(bin, ["config", "get", key]), { encoding: "utf8", shell: process.platform === "win32", timeout: 30000 });
    // Hermes 0.23 answers a key that is not set with "Config key not set: ..." on stderr and exit code 1.
    const out = String(r.stdout || "").trim();
    if (/not set/i.test(out + String(r.stderr || ""))) continue;
    if (r.status !== 0 || out) return true;
  }
  return false;
}

/**
 * How a harness hears of ArcProof for this session: environment for its launch, and a note for the user (either may be empty).
 * @param {string} rule  lib/arcproof.js forHarness(): "" when the compiler is not here, and then nothing is said at all
 */
function arcproof(h, rule, { bin, ownPrompt = hermesOwnPrompt, guide } = {}) {
  if (!rule || !h || h.builtin) return { env: {}, note: "" };
  const where = guide || path.join(ARCFLARE_HOME, "arcproof", "guide.md");
  if (h.session === "hermes") {
    if (process.env.HERMES_EPHEMERAL_SYSTEM_PROMPT || ownPrompt(bin)) {
      return { env: {}, note: `${h.label} keeps your own system prompt, so it was not told to write in ArcProof.` };
    }
    return { env: { HERMES_EPHEMERAL_SYSTEM_PROMPT: rule }, note: `${h.label} writes new programs in ArcProof in this session.` };
  }
  return { env: {}, note: `${h.label} was not told about ArcProof: it has no way we tested to add instructions for one session. The guide is ${where}.` };
}

// --------------------------------------------------------------- deepseek --
//
// Three DeepSeek-flavoured agents, each pointed at the local server its own way.

/** Windows npm shims are .cmd files; spawn them through the shell like the rest. */
const SHELL = process.platform === "win32";

// Deep Code CLI (npm @vegamo/deepcode-cli, binary `deepcode`). Settings live in
// ~/.deepcode/settings.json; endpoint, model and key go under `env`, and a
// top-level `model` would override `env.MODEL`, so we own both.
const deepcode = {
  id: "deepcode",
  label: "Deep Code CLI",
  // No auto descriptor: there is no launch flag or variable to pass.
  approvals: "set by `permissions` in ~/.deepcode/settings.json (default: allow all)",
  detect() {
    const bin = which("deepcode");
    return { installed: Boolean(bin), bin };
  },
  configFile() {
    return path.join(HOME, ".deepcode", "settings.json");
  },
  configure({ port, model, ctx, apiKey }) {
    const file = this.configFile();
    let cfg = {};
    if (fs.existsSync(file)) {
      try { cfg = parseJsonc(fs.readFileSync(file, "utf8")); }
      catch (e) { return { ok: false, notes: [`could not parse ${file}: ${e.message}`] }; }
      backup(file);
    } else backup(file);
    cfg.env = { ...(cfg.env || {}), MODEL: model.id, BASE_URL: BASE(port), API_KEY: apiKey || "arcflare" };
    cfg.model = model.id;
    cfg.contextWindow = ctx;
    // Same headroom Codex gets: compact at 80% rather than at the wall.
    cfg.autoCompactWindow = Math.floor(ctx * 0.8);
    writeFile(file, JSON.stringify(cfg, null, 2) + "\n");
    return {
      ok: true, file,
      // Deep Code has no launch flag for approvals: it follows `permissions`
      // in its settings (default allowAll), which is the user's to set.
      notes: [`wrote ${file}`, "approvals follow `permissions` in that file (Deep Code's default: allow all)"],
    };
  },
  launch({ bin, args }) {
    return spawn(...cmdLine(bin, [...(args || [])]), { stdio: "inherit", shell: SHELL });
  },
};

// CodeWhale, formerly DeepSeek-TUI (npm `codewhale`, binary `codewhale`). One
// `[providers.arcflare]` table in ~/.codewhale/config.toml; the provider is
// chosen with --provider at launch, so the user's default provider stays theirs.
const codewhale = {
  id: "codewhale",
  label: "Codewhale (formerly DeepSeek-TUI)",
  detect() {
    const bin = which("codewhale") || which("codew");
    return { installed: Boolean(bin), bin };
  },
  configFile() {
    const home = process.env.CODEWHALE_HOME || path.join(HOME, ".codewhale");
    return path.join(home, "config.toml");
  },
  configure({ port, model, ctx }) {
    const file = this.configFile();
    let text = "";
    if (fs.existsSync(file)) {
      text = fs.readFileSync(file, "utf8");
      backup(file);
    } else backup(file);
    text = text.replace(/\n*\[providers\.arcflare\][^\[]*/g, "\n").trim();
    const block =
      `[providers.arcflare]\n` +
      `kind = "openai-compatible"\n` +
      `base_url = ${tomlStr(BASE(port))}\n` +
      `model = ${tomlStr(model.id)}\n` +
      `api_key_env = "ARCFLARE_API_KEY"\n` +
      `context_window = ${ctx}\n`;
    writeFile(file, (text ? text + "\n\n" : "") + block);
    return { ok: true, notes: [`wrote ${file}`], file };
  },
  // CodeWhale's own words: --full-access is "the same as yolo = true" - it
  // drops CodeWhale's sandbox too. Hard policy blocks still hold.
  auto: {
    label: "--full-access",
    note: "and drops CodeWhale's sandbox",
    flags: ["--full-access"],
    conflicts: ["--sandbox", "--yolo"],
  },
  launch({ bin, args, approve }) {
    const extra = args || [];
    const prov = extra.includes("--provider") ? [] : ["--provider", "arcflare"];
    return spawn(...cmdLine(bin, [...prov, ...autoArgs(this.auto, approve, extra), ...extra]), {
      stdio: "inherit",
      shell: SHELL,
      env: { ...process.env, ARCFLARE_API_KEY: process.env.ARCFLARE_API_KEY || "arcflare" },
    });
  },
};

// DeepSeek Harness (npm @deepseek-ai/dsh, binary `dsh`): DeepSeek's own agent
// runtime, a web UI in the browser. Its profile config is the user's; we hand
// it our own overlay with --patch instead, so nothing of theirs is rewritten.
const ARCFLARE_HOME = process.env.ARCFLARE_HOME || path.join(HOME, ".arcflare");

function yamlStr(s) { return JSON.stringify(String(s)); } // JSON strings are valid YAML

const dsh = {
  id: "dsh",
  label: "DeepSeek Harness",
  detect() {
    const bin = which("dsh");
    return { installed: Boolean(bin), bin, note: "opens the web UI" };
  },
  configFile() {
    return path.join(ARCFLARE_HOME, "harness", "dsh.patch.yml");
  },
  configure({ port, model, ctx }) {
    const file = this.configFile();
    const text =
      "# Written by ArcFlare on every `arcflare use dsh`; passed as `dsh web --patch`.\n" +
      "# Your own profile config is not touched.\n" +
      "- id: llm-pi-ai\n" +
      "  config:\n" +
      "    providers:\n" +
      "      arcflare:\n" +
      "        apiKeyEnv: ARCFLARE_API_KEY\n" +
      "        api: openai-completions\n" +
      `        baseURL: ${yamlStr(BASE(port))}\n` +
      // llama-server takes max_tokens and has no developer role.
      "        compat:\n" +
      "          supportsDeveloperRole: false\n" +
      "          maxTokensField: max_tokens\n" +
      "        models:\n" +
      `          - id: ${yamlStr(model.id)}\n` +
      `            contextWindow: ${ctx}\n` +
      `            maxTokens: ${Math.min(32768, Math.floor(ctx / 4))}\n` +
      "- id: agent-default-model\n" +
      "  config:\n" +
      "    provider: arcflare\n" +
      `    model: ${yamlStr(model.id)}\n`;
    writeFile(file, text);
    return { ok: true, notes: [`wrote ${file}`], file };
  },
  // dsh's approval policy reads DSH_PERMISSION_MODE when it boots; the
  // danger-full-access preset is no sandbox and no prompts.
  auto: {
    label: "DSH_PERMISSION_MODE=danger-full-access",
    note: "no sandbox, no prompts",
    env: { DSH_PERMISSION_MODE: "danger-full-access" },
  },
  launch({ bin, args, approve }) {
    const extra = args || [];
    const profile = extra[0] && !extra[0].startsWith("-") ? [] : ["web"];
    return spawn(...cmdLine(bin, [...profile, "--patch", this.configFile(), ...extra]), {
      stdio: "inherit",
      shell: SHELL,
      env: {
        ...process.env,
        ARCFLARE_API_KEY: process.env.ARCFLARE_API_KEY || "arcflare",
        ...autoEnv(this.auto, approve),
      },
    });
  },
};

// ------------------------------------------------------------------- plain --

const chat = {
  id: "chat",
  label: "ArcFlare chat",
  builtin: true,
  detect() { return { installed: true, bin: null }; },
  configure() { return { ok: true, notes: [] }; },
  launch() { return null; }, // handled by the CLI itself
};

// The same thing `arcflare agent` runs, reachable from the menu. It is the one
// harness here whose tools ArcFlare runs itself, so its auto mode is a mode the
// agent is started in rather than an argument handed to someone else's binary.
const agent = {
  id: "agent",
  label: "ArcFlare agent",
  builtin: true,
  tools: true,
  auto: {
    label: "auto mode",
    note: "edits files, runs commands, opens apps",
  },
  detect() { return { installed: true, bin: null }; },
  configure() { return { ok: true, notes: [] }; },
  launch() { return null; },
};

const ALL = [chat, agent, opencode, hermes, hermesDesktop, codex, dsh, codewhale, deepcode];

function list() {
  return ALL.map((h) => {
    let d = { installed: false };
    try { d = h.detect(); } catch {}
    return { ...h, ...d, harness: h };
  });
}

function byId(id) {
  return ALL.find((h) => h.id === id) || null;
}

module.exports = {
  list, byId, ALL, BASE, arcproof, parseJsonc, backup, desktopPrebuilt, autoArgs, autoEnv, cmdLine,
};
