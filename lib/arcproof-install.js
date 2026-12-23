// `arcflare arcproof`: the compiler of ArcProof and the texts that belong to it, from GitHub's releases of Hakeperty/ArcProof
// into ~/.arcflare/arcproof (lib/arcproof.js says what is there and what for).
//
// A release has one program for each system, and one JSON file with all texts, so nothing has to be unpacked:
//
//   { "format": 1, "version": "0.1.0", "compilers": { "arcproof-linux-x64": "<sha256>" }, "files": { "guide.md": "...", ... } }
//
// Nothing is downloaded before a person has asked for ArcProof once. A new one is tried in a folder of its own, and takes the
// place of the old one only when it works. installed.json lists what ArcFlare put there, with checksums: anything else in the
// folder belongs to the user. It is never deleted, and what stands where a new file has to go is moved to before-<time>.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { getJson, download } = require("./download");
const { assetDigest } = require("./engine-install");
const { compareVersions } = require("./update");
const { folder } = require("./arcproof");

const SOURCE = { api: "https://api.github.com/repos/Hakeperty/ArcProof", page: "https://github.com/Hakeperty/ArcProof/releases" };
const TEXTS = "arcproof-texts.json";
const RECORD = "installed.json";
const PROGRAM = "bin/arcproof" + (process.platform === "win32" ? ".exe" : "");
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const MB = 1024 * 1024;
const LIMIT = { program: 64 * MB, texts: 8 * MB, files: 200 };
const NEEDED = ["guide.md", "LICENSE", "skills/arcproof/SKILL.md"];

/** The texts a release may bring. No name leads out of the folder, differs from another only in case, or is a device on Windows. */
const goodName = (n) => /^(guide\.md|LICENSE|skills\/arcproof\/[A-Z][A-Z0-9_-]{0,40}\.md|library\/[a-z][a-z0-9_]{0,40}\.arcp)$/.test(n)
  && !/\/(con|prn|aux|nul|com\d|lpt\d)\./i.test(n);

/** The release's program for a machine, or null when none is planned. Windows on ARM runs the x64 one itself. */
function assetName(platform = process.platform, arch = process.arch) {
  if (platform === "win32") return "arcproof-win32-x64.exe";
  return platform === "linux" && arch === "x64" ? "arcproof-linux-x64" : null;
}

function noCompiler(platform = process.platform, arch = process.arch) {
  const system = { win32: "Windows", darwin: "macOS", linux: `Linux on ${arch}` }[platform] || platform;
  return `there is no ArcProof compiler for ${system} yet`;
}

const digestOf = (data) => crypto.createHash("sha256").update(data).digest("hex");
function shaOf(file) { try { return digestOf(fs.readFileSync(file)); } catch { return null; } }
const there = (p) => !!fs.lstatSync(p, { throwIfNoEntry: false });

const OFFLINE = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "EPIPE"]);

/** Why it did not work, in words for a person. */
function plain(e, signal) {
  if (signal?.aborted && signal.reason?.name !== "TimeoutError") return new Error("cancelled");
  if (e.status === 403 || e.status === 429) return new Error("GitHub has had too many questions from this network: try again in an hour");
  if (e.status) return new Error(`GitHub cannot help right now (it answered ${e.status}): try again later`);
  if (e instanceof SyntaxError) return new Error("GitHub did not answer as expected. Does this network ask you to sign in first?");
  if (signal?.aborted || OFFLINE.has(e.code) || /^no data from/.test(e.message)) return new Error("GitHub cannot be reached. Are you offline?");
  return e;
}

// ------------------------------------------------------------------ what is here ----

function record(home) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(folder(home), RECORD), "utf8"));
    const files = Object.entries(r.files);
    return VERSION.test(r.version) && files.every(([n, sha]) => (n === PROGRAM || goodName(n)) && /^[0-9a-f]{64}$/.test(sha)) ? r : null;
  } catch { return null; }
}

/** { installed, version, byHand }. `byHand`: a compiler that ArcFlare did not put there, so its version is not known. */
function status(home) {
  const compiler = path.join(folder(home), PROGRAM), rec = record(home);
  if (!fs.statSync(compiler, { throwIfNoEntry: false })?.isFile()) return { installed: false, version: null, byHand: false, compiler: null };
  const ours = !!rec && shaOf(compiler) === rec.files[PROGRAM];
  return { installed: true, version: ours ? rec.version : null, byHand: !ours, compiler };
}

// --------------------------------------------------------------- what GitHub has ----

/**
 * The newest release: { version, program, texts, bytes }, or null when ArcProof has none yet. `program` is null when the release
 * has none for this system.
 */
async function latest({ api = SOURCE.api, signal, platform, arch } = {}) {
  let rel;
  try { rel = await getJson(`${api}/releases/latest`, { signal, idleMs: 20000 }); } catch (e) {
    if (e.status === 404) return null;
    throw plain(e, signal);
  }
  const version = String((rel && rel.tag_name) || "").replace(/^v/, "");
  if (!VERSION.test(version)) throw new Error("the newest release of ArcProof has no version that this ArcFlare can read: update ArcFlare first");
  const find = (name) => (name && Array.isArray(rel.assets) && rel.assets.find((a) => a && a.name === name)) || null;
  const program = find(assetName(platform, arch)), texts = find(TEXTS);
  return { version, program, texts, bytes: (Number(program?.size) || 0) + (Number(texts?.size) || 0) };
}

/** Whether a release is newer than what ArcFlare installed. One put there by hand has no version, so it is never called old. */
const isNewer = (rel, st) => !!rel && !!rel.program && st.installed && !st.byHand && compareVersions(rel.version, st.version) > 0;

/** The texts of a release, checked: { "guide.md": "...", ... }. Throws when anything in the file is not as expected. */
function readTexts(json, { version, name, digest }) {
  let r;
  try { r = JSON.parse(json); } catch { throw new Error("the texts of this release cannot be read"); }
  if (!r || typeof r !== "object") throw new Error("the texts of this release cannot be read");
  if (r.format !== 1) throw new Error("this ArcProof needs a newer ArcFlare: update ArcFlare first");
  if (r.version !== version || !r.compilers || r.compilers[name] !== digest) throw new Error("the compiler and the texts of this release do not belong together");
  const files = r.files && typeof r.files === "object" && !Array.isArray(r.files) ? Object.entries(r.files) : [];
  if (files.length > LIMIT.files) throw new Error("this release has more texts than expected");
  for (const [n, text] of files) {
    if (!goodName(n)) throw new Error(`this release has a file with an unexpected name: ${JSON.stringify(n.slice(0, 80))}`);
    if (typeof text !== "string") throw new Error(`${n} in this release is not text`);
  }
  const missing = NEEDED.find((n) => !Object.hasOwn(r.files || {}, n) || !r.files[n].trim());
  if (missing) throw new Error(`this release has no ${missing}`);
  return Object.fromEntries(files);
}

// ---------------------------------------------------------------------- install ----

const RIGHT = `fn larger(a: i32, b: i32) -> (r: i32)
  ensures r >= a and r >= b
{
  if a > b { return a; }
  return b;
}

fn main() {
  print(larger(1, 2));
}
`;
const WRONG = RIGHT.replace("return b;", "return a;");

function answer(exe, file, cwd, signal) {
  return new Promise((resolve, reject) => {
    let out = "", err = "";
    const stopped = (e) => reject(new Error(`the new compiler does not start here: ${e.message}`));
    let child;
    // Some reasons are thrown at once, others come as an event.
    try { child = spawn(exe, ["check", file, "--json"], { cwd, signal, timeout: 60000, killSignal: "SIGKILL", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { return stopped(e); }
    child.stdout.on("data", (d) => { out = (out + d).slice(0, MB); });
    child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
    child.on("error", stopped);
    child.on("close", (code) => {
      try { resolve(JSON.parse(out).proven); } catch { reject(new Error(`the new compiler does not work here: ${err.trim() || (code === null ? "it was stopped, or gave no answer in a minute" : `it ended with ${code}`)}`)); }
    });
  });
}

/** A compiler that proves everything is as useless as one that does not start, so it has to refuse a wrong program too. */
async function tryOut(exe, dir, signal) {
  for (const [file, text, want] of [["right.arcp", RIGHT, true], ["wrong.arcp", WRONG, false]]) {
    fs.writeFileSync(path.join(dir, file), text);
    if (await answer(exe, file, dir, signal) !== want) throw new Error(`the new compiler does not work here: it ${want ? "refuses a right program" : "accepts a wrong program"}`);
  }
}

const FOLDERS = ["bin", "library", "skills"];
const locked = (e) => ["EPERM", "EBUSY", "EACCES"].includes(e.code);
const WAIT = "If the compiler is running, wait until it is done, and try again";

/**
 * Put the files `names` from `fresh` into `dir`, and take `gone` away. What was there goes to `aside`. All of it or nothing: when
 * one step fails, the steps before it are taken back.
 */
function swap(dir, fresh, aside, names, gone) {
  const undo = [];
  const move = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(from, to); undo.unshift([to, from]); };
  try {
    for (const n of [...names, ...gone]) {
      if (there(path.join(dir, n))) move(path.join(dir, n), path.join(aside, n));
      if (names.includes(n)) move(path.join(fresh, n), path.join(dir, n));
    }
  } catch (e) {
    for (const [from, to] of undo) fs.renameSync(from, to);
    for (const d of [aside, ...FOLDERS.map((x) => path.join(dir, x))]) tidy(d);
    throw locked(e) ? new Error(`the files in ${dir} cannot be changed. ${WAIT}`) : e;
  }
}

/** Delete the empty folders in `dir`, and `dir` itself when nothing is left in it. */
function tidy(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) if (e.isDirectory()) tidy(path.join(dir, e.name));
  try { fs.rmdirSync(dir); } catch { /* something is in it */ }
}

/**
 * Install the newest ArcProof, or put it in the place of the one that is here. Resolves with { version, changed, before, kept }:
 * `before` is the status from before, `kept` the folder with the user's own files that had to make room, or null.
 */
async function install({ home, api, signal, onStep = () => {}, onProgress = () => {} } = {}) {
  const name = assetName();
  if (!name) throw new Error(noCompiler());
  onStep("looking for the newest ArcProof");
  const rel = await latest({ api, signal });
  if (!rel) throw new Error("ArcProof has no release yet, so there is nothing to download");
  if (!rel.program) throw new Error(noCompiler());
  if (!rel.texts) throw new Error(`the release ${rel.version} of ArcProof is not complete: try again later`);
  const digest = assetDigest(rel.program);
  for (const [a, limit] of [[rel.program, LIMIT.program], [rel.texts, LIMIT.texts]]) {
    if (!assetDigest(a)) throw new Error(`GitHub gives no checksum for ${a.name}, so it is not installed`);
    if (!Number.isSafeInteger(a.size) || a.size <= 0 || a.size > limit) throw new Error(`${a.name} does not have the size that is expected, so it is not installed`);
  }

  const dir = folder(home), before = status(home), rec = record(home);
  if (before.version && compareVersions(before.version, rel.version) > 0) return { version: before.version, changed: false, before, kept: null };
  if (before.version === rel.version && rec.files[PROGRAM] === digest && Object.entries(rec.files).every(([n, sha]) => shaOf(path.join(dir, n)) === sha)) {
    return { version: rel.version, changed: false, before, kept: null };
  }
  const link = [...FOLDERS, "skills/arcproof"].find((d) => fs.lstatSync(path.join(dir, d), { throwIfNoEntry: false })?.isSymbolicLink());
  if (link) throw new Error(`${path.join(dir, link)} is a link to another folder, and ArcFlare changes nothing there. Remove the link, and try again`);

  fs.mkdirSync(dir, { recursive: true });
  // What an install that was killed left behind.
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (/^\.new-/.test(f) && Date.now() - fs.statSync(p).mtimeMs > 3600e3) fs.rmSync(p, { recursive: true, force: true });
  }
  const work = fs.mkdtempSync(path.join(dir, ".new-")), fresh = path.join(work, "files"), exe = path.join(fresh, PROGRAM);
  try {
    let done = 0;
    for (const [a, to] of [[rel.program, exe], [rel.texts, path.join(work, TEXTS)]]) {
      onStep(`downloading ${a.name}`);
      await download(a.browser_download_url, to, { size: a.size, sha256: assetDigest(a), signal, idleMs: 30000,
        onProgress: (p) => onProgress({ ...p, done: done + p.done, total: rel.bytes }) }).catch((e) => { throw plain(e, signal); });
      done += a.size;
    }
    const texts = readTexts(fs.readFileSync(path.join(work, TEXTS), "utf8"), { version: rel.version, name, digest });
    for (const [n, text] of Object.entries(texts)) {
      fs.mkdirSync(path.dirname(path.join(fresh, n)), { recursive: true });
      fs.writeFileSync(path.join(fresh, n), text);
    }
    if (process.platform !== "win32") fs.chmodSync(exe, 0o755);
    onStep("trying the new compiler");
    await tryOut(exe, work, signal).catch((e) => { throw plain(e, signal); });
    if (signal?.aborted) throw new Error("cancelled");

    const files = { [PROGRAM]: digest, ...Object.fromEntries(Object.entries(texts).map(([n, text]) => [n, digestOf(text)])) };
    fs.writeFileSync(path.join(fresh, RECORD), JSON.stringify({ version: rel.version, files }, null, 2) + "\n");
    const aside = path.join(dir, `before-${new Date().toISOString().replace(/\D/g, "").slice(0, 17)}`);
    const gone = Object.keys(rec?.files || {}).filter((n) => !(n in files) && shaOf(path.join(dir, n)) === rec.files[n]);
    swap(dir, fresh, aside, [...Object.keys(files), RECORD], gone);
    // Of what had to make room, only what the user put there or changed is kept.
    const theirs = [...Object.keys(files), RECORD, ...gone].filter((n) => {
      const old = path.join(aside, n), sha = shaOf(old);
      if (!there(old)) return false;
      const ours = n === RECORD || (sha && [files[n], rec?.files[n]].includes(sha));
      if (ours) try { fs.rmSync(old); } catch { /* Windows: the old compiler is still running */ }
      return !ours;
    });
    tidy(aside);
    return { version: rel.version, changed: true, before, kept: theirs.length ? aside : null };
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* the next install does it */ }
    try { fs.rmdirSync(dir); } catch { /* there is something in it, as it should be */ }
  }
}

/** Delete what ArcFlare installed, and nothing else. Returns the names of its files that the user has changed: they stay. */
function remove(home) {
  const dir = folder(home), rec = record(home), kept = [];
  if (!rec) throw new Error(status(home).installed ? `this ArcProof was put here by hand, so ArcFlare leaves it alone. It is in ${dir}` : "ArcProof is not installed");
  // The program first: when Windows refuses that, nothing has changed.
  for (const n of [PROGRAM, ...Object.keys(rec.files).filter((x) => x !== PROGRAM)]) {
    const p = path.join(dir, n), sha = shaOf(p);
    if (!sha) continue;
    if (sha !== rec.files[n]) { kept.push(n); continue; }
    try { fs.rmSync(p); } catch (e) { throw locked(e) ? new Error(`${p} cannot be deleted. ${WAIT}`) : e; }
  }
  fs.rmSync(path.join(dir, RECORD), { force: true });
  for (const d of FOLDERS) tidy(path.join(dir, d));
  try { fs.rmdirSync(dir); } catch { /* the user's own files are in it */ }
  return kept;
}

module.exports = { SOURCE, TEXTS, assetName, noCompiler, goodName, readTexts, status, latest, isNewer, install, remove };
