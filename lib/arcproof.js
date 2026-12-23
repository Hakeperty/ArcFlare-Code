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
// How strongly a model is told differs. An Arc is ArcFlare's own and has the whole guide in its instructions. Another model gets
// a short rule in the agent, and the guide when it loads the skill. In a chat there are no tools to load it with, so there the
// guide always comes along. rust/src/arcproof.rs does the same for `arcflare run`.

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
    return guide ? { compiler, guide } : null;
  } catch { return null; }
}

function text(file, { compiler }) {
  const shown = /\s/.test(compiler) ? `"${compiler}"` : compiler;
  return read(path.join(__dirname, "arcproof", `${file}.md`)).replaceAll("{compiler}", () => shown);
}

const withGuide = (rule, on) => `${rule}\n\nThe ArcProof guide:\n\n${on.guide}`;
// A file that Git or an editor on Windows wrote has other line ends.
const read = (file) => fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n").trim();
const roomy = (nCtx) => !nCtx || nCtx >= ROOM;

/** What an Arc is told, or "". `nCtx` is the model's context, when that is known. */
function forArc(surface, { nCtx, home } = {}) {
  const on = active(home);
  if (!on) return "";
  if (surface === "agent") return roomy(nCtx) ? withGuide(text("arc-agent", on), on) : text("agent", on);
  return surface === "chat" && roomy(nCtx) ? withGuide(text("arc-chat", on), on) : "";
}

/** What another model is told in a chat, or "". */
function forChat({ nCtx, home } = {}) {
  const on = active(home);
  return on && roomy(nCtx) ? withGuide(text("chat", on), on) : "";
}

/** What an agent is told, or "": only one that can load the skill and run the compiler, and that is not an Arc, which knows it already. */
function forAgent({ skills = [], toolNames = null, systemPrompt = "", home } = {}) {
  if (String(systemPrompt || "").includes(HEAD) || !skills.some((s) => s.name === NAME)) return "";
  if (toolNames && !(toolNames.has("bash") && toolNames.has("skill_load"))) return "";
  const on = active(home);
  return on ? text("agent", on) : "";
}

module.exports = { active, forArc, forChat, forAgent, folder, NAME, HEAD, ROOM };
