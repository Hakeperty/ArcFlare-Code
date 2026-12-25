// ArcProof, ArcFlare's own language: when its compiler is on this computer, the models are told to write new programs in it.
//
// The compiler comes with its own documentation, in ~/.arcflare/arcproof, so that what a model reads always belongs to the
// compiler that will check its code (`arcflare arcproof` puts it there, see lib/arcproof-install.js):
//
//   bin/arcproof               the compiler
//   guide.md                   the language on one page, for the prompt
//   skills/arcproof/SKILL.md   the guide with worked examples, loaded on demand
//   library/                   proven functions to copy beside a program
//
// Without it nothing is said about ArcProof: code that nobody here can compile helps no one. The switch is the one that every
// skill has (`arcflare skills`, or the Skills screen): with the skill "arcproof" off, nothing is said either.
//
// The rule is the same everywhere: a new program is written in ArcProof unless the person names another language; work in a
// project keeps its language; what ArcProof cannot do yet is written in another language, with one sentence on why; and nothing
// is called proven that the compiler did not prove. How much a model is told around that rule is decided in one place, plan()
// below. rust/src/arcproof.rs does the same for `arcflare run`.

const fs = require("fs");
const os = require("os");
const path = require("path");

const NAME = "arcproof";
const HEAD = "## ArcProof first";
// The guide takes about 2,000 tokens. A model with less room than this needs it for the conversation.
const ROOM = 16384;

const homeDir = () => process.env.ARCFLARE_HOME || path.join(os.homedir(), ".arcflare");
const folder = (home = homeDir()) => path.join(home, "arcproof");

/** The compiler and its guide, or null when they are not here or switched off. */
function active(home = homeDir()) {
  const compiler = path.join(folder(home), "bin", process.platform === "win32" ? "arcproof.exe" : "arcproof");
  try {
    if (!fs.statSync(compiler).isFile()) return null;
    if (require("./agent/skills").off(home).includes(NAME)) return null;
    const guide = read(path.join(folder(home), "guide.md"));
    return guide ? { compiler, guide, skill: path.join(folder(home), "skills", NAME, "SKILL.md") } : null;
  } catch { return null; }
}

const quote = (p) => (/\s/.test(p) ? `"${p}"` : p);

function text(file, on) {
  return read(path.join(__dirname, "arcproof", `${file}.md`))
    .replaceAll("{compiler}", () => quote(on.compiler)).replaceAll("{skill}", () => quote(on.skill));
}

const withGuide = (rule, on) => `${rule}\n\nThe ArcProof guide:\n\n${on.guide}`;
// A file that Git or an editor on Windows wrote has other line ends.
const read = (file) => fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n").trim();
const roomy = (nCtx) => !nCtx || nCtx >= ROOM;

// Which requests ArcProof is not for. A word test on this computer, no model: it names another language or shows code in
// one, or it needs what ArcProof cannot do yet. Small models need it: with the 2,000 tokens of guide in front of them they
// wrote ArcProof for a web page, a window and SQL, whatever the rule said. A word test misses some requests, and then the
// rule beside the guide has to do.
const LANGS = new RegExp([
  /\b(python|javascript|typescript|node\.?js|rust|golang|java|kotlin|ruby|php|bash|zsh|powershell|sql|html|css|lua|perl|haskell|scala|elixir|matlab|vba)\b/,
  /\b(c\+\+|c#|csharp)(?!\w)/, /\bshell\b(?! ?sort)/, /\breact (app|component|hook)/, /\b(in|with|using) (c|go|r|swift|dart|julia|react)\b(?!\+|#)/,
].map((r) => r.source).join("|"), "i");
// Code in a fence that names its language; a bare fence says nothing, and a closing one neither.
const FENCE = /```[ \t]*(?!(arcproof|arcp)\b)[a-z][\w+#-]*/i;
const CANNOT = new RegExp([
  /\b(web ?(page|site|app)s?|browser|gui|desktop app|buttons?|text ?box|database|floats?|floating[- ]point|(?<!without )recursi(on|ve(ly)?))\b/,
  /(?<!(sliding|time|moving) )\bwindow\b(?! (size|of))/, /\bdecimals\b|\bdecimal (numbers?|places?|points?)\b(?! to (binary|hex|octal))/,
  /(?<![\d.]|version )\d+\.\d+(?![\d.])/,
].map((r) => r.source).join("|"), "i");
const NAMED = /(?<!\b(not|no|without|instead of|than) )\b(arc ?proof\b|\w*\.arcp\b)/i;

/** Does this request call for another language than ArcProof? */
function wantsOther(message) {
  const t = String(message || "");
  return !NAMED.test(t) && (LANGS.test(t) || FENCE.test(t) || CANNOT.test(t));
}

/** The request that decides in a conversation: "make it faster" says nothing by itself, so then an earlier one does. */
function requestOf(messages = []) {
  const asked = messages.filter((m) => m && m.role === "user" && typeof m.content === "string").map((m) => m.content);
  for (let i = asked.length - 1; i >= 0; i--) if (NAMED.test(asked[i]) || wantsOther(asked[i]) || asksForProgram(asked[i])) return asked[i];
  return asked.at(-1) || "";
}

/**
 * How much a model is told: the one place where it is decided. Returns the rule to use (a file in lib/arcproof) and whether
 * the guide comes along, or null for nothing.
 *
 * @param {boolean} o.arc      an Arc, ArcFlare's own model, which is told more firmly
 * @param {"chat"|"agent"|"harness"} o.surface  chat: no tools; agent: ArcFlare's agent, which can load the skill and run the
 *                             compiler; harness: another program's agent, which can read files and run commands
 * @param {number} [o.nCtx]    the model's context, when it is known: a small one has no room for the guide
 * @param {boolean} [o.adapter] the model runs with the ArcProof adapter (a LoRA trained on the language). It knows the language
 *                             better without the guide than with it, so it gets a few lines and never the guide, whatever its context
 * @param {string} [o.message] in a chat, the request being answered: one that calls for another language gets a short rule
 *                             that says so, without the guide. An agent's instructions stay the same for the whole session
 *                             (they are the cached prefix), so it gets turnNote() beside the request instead.
 */
function plan({ arc = false, surface = "chat", nCtx, adapter = false, message = "" } = {}) {
  const chat = surface === "chat";
  // The adapter was trained without the guide and works only without it.
  if (!adapter && chat && !roomy(nCtx)) return null;
  if (chat && wantsOther(message)) return { rule: "other", guide: false };
  if (adapter) return { rule: chat ? "adapter-chat" : "adapter-agent", guide: false };
  if (surface === "harness") return { rule: "harness", guide: true };
  if (surface === "agent") return arc && roomy(nCtx) ? { rule: "arc-agent", guide: true } : { rule: "agent", guide: false };
  return chat ? { rule: arc ? "arc-chat" : "chat", guide: true } : null;
}

/** For an agent that was told about ArcProof (`system` has the rule): a line put after a request that calls for another language. */
function turnNote(message, system = "") {
  if (!String(system || "").includes(HEAD) || !wantsOther(message)) return "";
  return "[ArcFlare: this request names another language, shows code in one, or needs what ArcProof cannot do yet. Use the language it needs, with no ArcProof; if ArcProof was left out because it cannot do something yet, say so in one sentence.]";
}

function told(p, on) {
  if (!p || !on) return "";
  const rule = text(p.rule, on);
  return p.guide ? withGuide(rule, on) : rule;
}

/** What an Arc is told, or "". `nCtx` is the model's context, when that is known. */
function forArc(surface, { nCtx, home, adapter, message } = {}) {
  return told(plan({ arc: true, surface, nCtx, adapter, message }), active(home));
}

/** What another model is told in a chat, or "". */
function forChat({ nCtx, home, adapter, message } = {}) {
  return told(plan({ surface: "chat", nCtx, adapter, message }), active(home));
}

/** What an agent is told, or "": only one that can load the skill and run the compiler, and that is not an Arc, which knows it already. */
function forAgent({ skills = [], toolNames = null, systemPrompt = "", home, adapter } = {}) {
  if (String(systemPrompt || "").includes(HEAD) || !skills.some((s) => s.name === NAME)) return "";
  if (toolNames && !(toolNames.has("bash") && toolNames.has("skill_load"))) return "";
  return told(plan({ surface: "agent", adapter }), active(home));
}

/** What another program's agent is told for one session (lib/harness.js), or "". */
function forHarness({ home, adapter } = {}) {
  return told(plan({ surface: "harness", adapter }), active(home));
}

/** One line for Team mode's advisor, which plans but never writes code, so that it does not steer the lead to another language. */
function forAdvisor({ home } = {}) {
  return active(home) ? "New programs are written in ArcProof, ArcFlare's own language, which the lead knows how to check: do not advise another language unless the person named one, the project is written in one, or ArcProof cannot do the task." : "";
}

// ------------------------------------------------------------------ the offer ----
//
// Without the compiler nothing is said to the model, and nothing is downloaded before a person asks. But the first time someone
// asks for a new program on a computer that ArcProof has a compiler for, ArcFlare says once, in one line, how to get it. Once per
// computer, for the CLI and the desktop app together: the mark is a file in ArcFlare's folder.

const OFFER = "ArcFlare can write this in ArcProof, a language that proves a program before it runs. Get it with: arcflare arcproof (less than 2 MB)";
const offeredFile = (home) => path.join(home, "arcproof-offered");

const ASKS = /\b(write|make|build|create|code|program|implement|develop|generate|give me|need|want)\b/i;
const THING = /\b(program|programs|script|tool|app|game|function|algorithm|cli|command[- ]line|utility|calculator|converter|code)\b/i;
// Work on something that already exists.
const EXISTING = /```|\b(my|this|our|the existing) (code|project|repo|repository|app|file|function|script)\b|\b(fix|debug|refactor|review)\b/i;
const PROJECT = ["package.json", "pyproject.toml", "setup.py", "requirements.txt", "Cargo.toml", "go.mod", "pom.xml", "build.gradle",
  "build.gradle.kts", "Gemfile", "composer.json", "CMakeLists.txt", "Makefile", "deno.json", "mix.exs", "pubspec.yaml"];
const SOURCE = /\.(py|js|mjs|cjs|ts|tsx|jsx|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|lua|pl|hs|scala|dart|ex|exs|jl|r)$/i;

/** Does this message ask for a new program, in no language of its own? */
function asksForProgram(message) {
  const t = String(message || "");
  return t.length < 2000 && ASKS.test(t) && THING.test(t) && !EXISTING.test(t) && !wantsOther(t);
}

/** Is this folder a project in some language already? */
function inProject(cwd) {
  if (!cwd) return false;
  let names = [];
  try { names = fs.readdirSync(cwd); } catch { return false; }
  return names.some((n) => PROJECT.includes(n) || SOURCE.test(n) || n.endsWith(".csproj") || n.endsWith(".sln"));
}

/**
 * The one line to show before the answer, or "". Only on Linux x86-64, where a compiler can be downloaded today; only when it is
 * not here and the skill is not switched off; only for a request for a new program; and only once.
 */
function offer(message, { cwd = null, home = homeDir(), platform = process.platform, arch = process.arch } = {}) {
  if (platform !== "linux" || arch !== "x64") return "";
  if (!asksForProgram(message) || inProject(cwd)) return "";
  try {
    if (fs.existsSync(offeredFile(home)) || fs.existsSync(path.join(folder(home), "bin", "arcproof"))) return "";
    if (require("./agent/skills").off(home).includes(NAME)) return "";
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(offeredFile(home), new Date().toISOString() + "\n");
  } catch { return ""; }
  return OFFER;
}

module.exports = { active, plan, wantsOther, requestOf, turnNote, forArc, forChat, forAgent, forHarness, forAdvisor, offer, asksForProgram, inProject, folder, NAME, HEAD, ROOM, OFFER };
