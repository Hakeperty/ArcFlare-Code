// `arcflare arcproof`: what it downloads, tries, refuses and leaves alone, against a stand-in for GitHub's releases.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "af arcproof-get-")); // with a space
process.env.ARCFLARE_HOME = HOME; // before the modules read it
delete process.env.ARCFLARE_NO_UPDATE_CHECK;
delete process.env.CI;
const ap = require("../lib/arcproof-install");
const arcproof = require("../lib/arcproof");
const upd = require("../lib/update");
const { fakeRelease, compiler, TEXTS } = require("./_arcproof-release");

const name = ap.assetName();
const onlyHere = { skip: (process.platform === "win32" && "the stand-in for the compiler is a script") || (!name && "there is no compiler for this system") };
const dir = path.join(HOME, "arcproof"), at = (n) => path.join(dir, n);
const exe = at("bin/arcproof");
const read = (n) => fs.readFileSync(at(n), "utf8");
const put = (n, text) => { fs.mkdirSync(path.dirname(at(n)), { recursive: true }); fs.writeFileSync(at(n), text); };
/** Every file in the folder, with its content. */
const all = (d = dir) => Object.fromEntries((fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }) : []).filter((n) => fs.statSync(path.join(d, n)).isFile()).sort().map((n) => [n, fs.readFileSync(path.join(d, n), "utf8")]));

let hub;
test.before(async () => { hub = await fakeRelease({ name: name || "arcproof-linux-x64" }); ap.SOURCE.api = hub.api; });
test.after(() => { hub.close(); fs.rmSync(HOME, { recursive: true, force: true }); });
const fresh = () => fs.rmSync(dir, { recursive: true, force: true });
/** It says why, and leaves everything as it was. */
async function refuses(why, opts) {
  const before = all(), there = fs.existsSync(dir);
  await assert.rejects(ap.install(opts), why);
  assert.deepStrictEqual(all(), before);
  assert.strictEqual(fs.existsSync(dir), there);
}

test("each system gets its own compiler, and one without is told so", () => {
  assert.strictEqual(ap.assetName("linux", "x64"), "arcproof-linux-x64");
  assert.strictEqual(ap.assetName("win32", "x64"), "arcproof-win32-x64.exe");
  assert.strictEqual(ap.assetName("win32", "arm64"), "arcproof-win32-x64.exe");
  for (const [p, a] of [["darwin", "x64"], ["darwin", "arm64"], ["linux", "arm64"], ["android", "arm64"]]) assert.strictEqual(ap.assetName(p, a), null);
  assert.match(ap.noCompiler("darwin", "arm64"), /no ArcProof compiler for macOS yet/);
  assert.match(ap.noCompiler("win32", "x64"), /for Windows yet/);
  assert.match(ap.noCompiler("linux", "arm64"), /for Linux on arm64 yet/);
});

test("a release without a program for this system has none, and does not count as an update", async () => {
  hub.set();
  for (const [platform, arch] of [["win32", "x64"], ["darwin", "arm64"], ["linux", "x64"]]) {
    const rel = await ap.latest({ platform, arch });
    assert.strictEqual(!!rel.program, ap.assetName(platform, arch) === (name || "arcproof-linux-x64"), platform);
    if (!rel.program) assert.strictEqual(ap.isNewer(rel, { installed: true, byHand: false, version: "0.0.1" }), false);
  }
});

test("only expected names are taken from the texts", () => {
  for (const ok of Object.keys(TEXTS).concat("skills/arcproof/LIBRARY.md", "library/sort_i32.arcp")) assert.ok(ap.goodName(ok), ok);
  for (const no of ["../guide.md", "library/../../x.arcp", "/etc/passwd", "C:\\x.arcp", "library\\x.arcp", "library/a/b.arcp", "library/.x.arcp", "bin/arcproof", "installed.json",
    "skills/other/SKILL.md", "skills/arcproof/skill.md", "library/Math.arcp", "library/con.arcp", "library/com1.arcp", "guide.md\n", "build/x", ""]) assert.ok(!ap.goodName(no), JSON.stringify(no));
});

test("texts that are not as expected are refused whole", () => {
  const good = { format: 1, version: "0.1.0", compilers: { p: "d" }, files: TEXTS };
  const check = (change) => () => ap.readTexts(typeof change === "string" ? change : JSON.stringify({ ...good, ...change }), { version: "0.1.0", name: "p", digest: "d" });
  assert.deepStrictEqual(check({})(), TEXTS);
  for (const s of ["{ not json", "null", "7"]) assert.throws(check(s), /cannot be read/);
  assert.throws(check({ format: 2 }), /needs a newer ArcFlare/);
  assert.throws(check({ version: "0.2.0" }), /do not belong together/);
  assert.throws(check({ compilers: { p: "e" } }), /do not belong together/);
  assert.throws(check({ files: { ...TEXTS, "../x": "" } }), /unexpected name/);
  assert.throws(check({ files: { ...TEXTS, "library/x.arcp": 7 } }), /not text/);
  assert.throws(check({ files: { "guide.md": "x" } }), /has no LICENSE/);
  assert.throws(check({ files: null }), /has no guide/);
  assert.throws(check({ files: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`library/a${i}.arcp`, ""])) }), /more texts/);
});

test("nothing is installed when anything is wrong, and the reason is plain", onlyHere, async () => {
  const cases = async () => {
    hub.none();
    await refuses(/no release yet/);
    hub.set({ status: 403 });
    await refuses(/try again in an hour/);
    hub.set({ status: 500 });
    await refuses(/answered 500/);
    hub.set({ body: "<html>please sign in</html>" });
    await refuses(/sign in first/);
    hub.set({ tag: "editor-7" });
    await refuses(/no version that this ArcFlare can read/);
    hub.set({ version: "0.9.0", assets: (a) => a.filter((x) => x.name !== name) });
    await refuses(/no ArcProof compiler for/);
    hub.set({ version: "0.9.0", assets: (a) => a.filter((x) => x.name === name) });
    await refuses(/not complete/);
    hub.set({ version: "0.9.0", assets: (a) => a.map((x) => ({ ...x, digest: null })) });
    await refuses(/no checksum/);
    hub.set({ version: "0.9.0", assets: (a) => a.map((x) => ({ ...x, digest: `sha256:${"0".repeat(64)}` })) });
    await refuses(/checksum mismatch/);
    hub.set({ version: "0.9.0", assets: (a) => a.map((x) => ({ ...x, size: 1e12 })) });
    await refuses(/size that is expected/);
    hub.set({ version: "0.9.0", assets: (a) => a.map((x) => ({ ...x, size: x.size + 1 })) });
    await refuses(/incomplete download/);
    hub.set({ version: "0.9.0", json: () => "{ broken" });
    await refuses(/cannot be read/);
    hub.set({ version: "0.9.0", texts: { ...TEXTS, "../../escaped.arcp": "x" } });
    await refuses(/unexpected name/);
    assert.ok(!fs.existsSync(path.join(HOME, "..", "escaped.arcp")) && !fs.existsSync(path.join(HOME, "escaped.arcp")));
    hub.set({ version: "0.9.0", program: Buffer.from("not a program") });
    await refuses(/does not (start|work) here/);
    hub.set({ version: "0.9.0", program: Buffer.from("#!/bin/sh\necho no such library >&2\nexit 127\n") });
    await refuses(/does not work here: no such library/);
    hub.set({ version: "0.9.0", program: Buffer.from(`#!/bin/sh\necho '{"proven":true}'\n`) });
    await refuses(/accepts a wrong program/);
    hub.set({ version: "0.9.0", program: Buffer.from(`#!/bin/sh\necho '{"proven":false}'\n`) });
    await refuses(/refuses a right program/);
    await refuses(/Are you offline/, { api: "http://127.0.0.1:1" });
  };
  fresh();
  await cases();
  // The same with one installed: it stays, byte for byte.
  hub.set();
  await ap.install();
  await cases();
  assert.strictEqual(ap.status().version, "0.1.0");
});

test("a cancel ends the download and leaves nothing", onlyHere, async () => {
  fresh();
  hub.set({ slow: true });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  await refuses(/^Error: cancelled$/, { signal: ac.signal });
});

test("it installs, says how far it is, is left alone when it is the newest, and is repaired when a file is gone", onlyHere, async () => {
  fresh();
  hub.set();
  const steps = [], seen = [];
  const r = await ap.install({ onStep: (s) => steps.push(s), onProgress: (p) => seen.push(p.done / p.total) });
  assert.deepStrictEqual([r.version, r.changed, r.kept], ["0.1.0", true, null]);
  assert.strictEqual(seen.at(-1), 1);
  assert.match(steps.join(), /looking.*downloading.*trying/);
  assert.deepStrictEqual(Object.keys(all()), ["LICENSE", "bin/arcproof", "guide.md", "installed.json", "library/math.arcp", "skills/arcproof/SKILL.md"]);
  assert.match(arcproof.forChat(), /GUIDE/, "the models hear of it at once");
  hub.asked.length = 0;
  assert.strictEqual((await ap.install()).changed, false);
  assert.deepStrictEqual(hub.asked, ["/releases/latest"]);
  fs.rmSync(at("guide.md"));
  assert.strictEqual((await ap.install()).changed, true);
  assert.strictEqual(read("guide.md"), "GUIDE\n");
  // An older release than the one here changes nothing.
  hub.set({ version: "0.0.9" });
  assert.deepStrictEqual([(await ap.install()).changed, ap.status().version], [false, "0.1.0"]);
});

test("an update takes along what a release no longer has, and keeps what the user made or changed", onlyHere, async () => {
  fresh();
  hub.set({ texts: { ...TEXTS, "library/old.arcp": "old", "library/mine.arcp": "theirs" } });
  await ap.install();
  put("library/mine.arcp", "changed by me");
  put("library/own.arcp", "mine");
  put("build/game", "built");
  put("guide.md", "my notes");
  hub.set({ version: "0.2.0", texts: { ...TEXTS, "guide.md": "GUIDE 2\n" } });
  const r = await ap.install();
  assert.strictEqual(ap.status().version, "0.2.0");
  assert.ok(!fs.existsSync(at("library/old.arcp")));
  assert.deepStrictEqual([read("guide.md"), read("library/mine.arcp"), read("library/own.arcp"), read("build/game")], ["GUIDE 2\n", "changed by me", "mine", "built"]);
  assert.deepStrictEqual(all(r.kept), { "guide.md": "my notes" });
  // And removing takes only what ArcFlare put there.
  put("library/math.arcp", "changed too");
  assert.deepStrictEqual(ap.remove(), ["library/math.arcp"]);
  assert.deepStrictEqual(Object.keys(all()).filter((n) => !n.startsWith("before-")), ["build/game", "library/math.arcp", "library/mine.arcp", "library/own.arcp"]);
  assert.strictEqual(arcproof.active(), null);
});

test("one that was put there by hand is recognised, kept, and never removed", onlyHere, async () => {
  fresh();
  put("bin/arcproof", "my own compiler");
  put("guide.md", TEXTS["guide.md"]);
  assert.deepStrictEqual([ap.status().installed, ap.status().byHand, ap.status().version], [true, true, null]);
  assert.throws(() => ap.remove(), /by hand, so ArcFlare leaves it alone/);
  hub.set();
  assert.strictEqual(ap.isNewer(await ap.latest(), ap.status()), false);
  const r = await ap.install();
  assert.deepStrictEqual(all(r.kept), { "bin/arcproof": "my own compiler" }, "the guide was the same, so it is not kept twice");
  assert.strictEqual(ap.status().version, "0.1.0");
  // A compiler of one's own over the installed one is by hand again.
  put("bin/arcproof", "another");
  assert.ok(ap.status().byHand);
});

test("when a file cannot take its place, the old ones come back", { skip: onlyHere.skip || (process.getuid() === 0 && "root may write everywhere") }, async () => {
  fresh();
  hub.set();
  await ap.install();
  hub.set({ version: "0.2.0", texts: { ...TEXTS, "guide.md": "GUIDE 2\n" } });
  fs.chmodSync(at("library"), 0o555);
  try { await refuses(/cannot be changed/); } finally { fs.chmodSync(at("library"), 0o755); }
  assert.strictEqual(ap.status().version, "0.1.0");
  // Nor is anything changed behind a link.
  fs.renameSync(at("library"), path.join(HOME, "elsewhere"));
  fs.symlinkSync(path.join(HOME, "elsewhere"), at("library"));
  await refuses(/is a link to another folder/);
});

// ------------------------------------------------------------------ updates ----

const NOT_GIT = fs.mkdtempSync(path.join(os.tmpdir(), "af-arcproof-root-"));
test.after(() => fs.rmSync(NOT_GIT, { recursive: true, force: true }));
const { version: CURRENT } = require("../package.json");
const check = () => upd.check({ root: NOT_GIT, fetchImpl: async () => ({ ok: true, json: async () => ({ version: CURRENT }) }) });

test("the background check asks about ArcProof only when it is here, and the notice tells of a newer one", onlyHere, async () => {
  fresh();
  hub.set({ version: "0.2.0" });
  hub.asked.length = 0;
  assert.strictEqual((await check()).arcproof, undefined);
  assert.deepStrictEqual(hub.asked, []);
  hub.set();
  await ap.install();
  upd.writeCache(await check());
  assert.strictEqual(upd.notice(), null);
  hub.set({ version: "0.2.0" });
  const rec = await check();
  upd.writeCache(rec);
  assert.strictEqual(upd.notice().text, "Update available: ArcProof 0.1.0 → 0.2.0");
  upd.writeCache({ ...rec, available: true, latest: "99.0.0" });
  assert.strictEqual(upd.notice().text, `Update available: ${CURRENT} → 99.0.0, and ArcProof 0.1.0 → 0.2.0`);
  assert.strictEqual(upd.notice({ updateCheck: false }), null);
  // Offline, or without a release, there is nothing to tell.
  for (const change of [() => hub.none(), () => hub.set({ status: 500 })]) { change(); assert.strictEqual((await check()).arcproof, undefined); }
  hub.set({ version: "0.2.0" });
  upd.writeCache(rec);
  await ap.install();
  assert.strictEqual(upd.notice(), null, "once it is installed the notice is gone");
  put("bin/arcproof", "by hand");
  assert.strictEqual(upd.notice(), null);
});

// ------------------------------------------------------------------ command ----

/** The real command, with the stand-in as its source, and with ArcFlare itself up to date. */
function cli(...args) {
  const stub = path.join(NOT_GIT, "stub.js");
  fs.writeFileSync(stub, `require(${JSON.stringify(require.resolve("../lib/arcproof-install"))}).SOURCE.api = ${JSON.stringify(hub.api)};
const u = require(${JSON.stringify(require.resolve("../lib/update"))}); u.apply = async () => ({ ok: true, message: "up to date" });
u.check = async () => ({ available: false, arcproof: { latest: "0.2.0" } });`);
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["-r", stub, path.join(__dirname, "../bin/arcflare.js"), ...args], { env: { ...process.env, ARCFLARE_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { out += d; });
    p.on("close", (code) => resolve({ code, out }));
  });
}

test("the command installs, says what is here, updates together with arcflare update, and removes", onlyHere, async () => {
  fresh();
  hub.none();
  let r = await cli("arcproof");
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /no release yet/);
  assert.doesNotMatch(r.out, /\n\s+at /, "no trace of the error");
  hub.set();
  assert.match((await cli("update")).out, /up to date/);
  assert.ok(!fs.existsSync(exe), "an update does not bring ArcProof to someone who never asked for it");
  assert.match((await cli("arcproof", "status")).out, /not installed/);
  r = await cli("arcproof");
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /github\.com\/Hakeperty\/ArcProof[\s\S]*ArcProof 0\.1\.0 is installed/);
  assert.match((await cli("arcproof")).out, /0\.1\.0 is here, and it is the newest/);
  hub.set({ version: "0.2.0" });
  assert.match((await cli("update", "--check")).out, /ArcProof 0\.1\.0 → 0\.2\.0 · arcflare update/);
  assert.match((await cli("update")).out, /ArcProof 0\.2\.0 is installed \(it was 0\.1\.0\)/);
  assert.match((await cli("arcproof", "status")).out, /ArcProof 0\.2\.0/);
  assert.match((await cli("arcproof", "remove")).out, /is removed/);
  assert.ok(!fs.existsSync(dir));
  put("bin/arcproof", "by hand");
  assert.match((await cli("update")).out, /0\.2\.0 is out\. Yours was put there by hand, so it stays/);
  assert.strictEqual(read("bin/arcproof"), "by hand");
  r = await cli("arcproof", "remove");
  assert.deepStrictEqual([r.code, /leaves it alone/.test(r.out)], [1, true]);
});

test("/update in a session shows a newer ArcProof, and installs it with --yes", onlyHere, async () => {
  fresh();
  hub.set();
  await ap.install();
  hub.set({ version: "0.2.0" });
  const said = [], c = { dim: (s) => s, green: (s) => s, red: (s) => s };
  // An offline copy that is not there: ArcProof is not looked for either.
  hub.asked.length = 0;
  await upd.slash("/update /no/such/file.tgz --yes", c, (l) => said.push(l));
  assert.deepStrictEqual(hub.asked, []);
  await upd.slashArcproof(ap, false, c, (l) => said.push(l));
  assert.match(said.at(-1), /ArcProof 0\.1\.0 → 0\.2\.0 · \/update --yes installs it/);
  assert.strictEqual(ap.status().version, "0.1.0");
  await upd.slashArcproof(ap, true, c, (l) => said.push(l));
  assert.strictEqual(ap.status().version, "0.2.0");
});
