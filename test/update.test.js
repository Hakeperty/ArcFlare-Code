// Tests for update checks. The rule they hold the code to: being offline is a
// normal state, not an error — a check without a network must neither throw,
// nor print, nor claim there is an update.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.ARCFLARE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "af-upd-"));
delete process.env.ARCFLARE_NO_UPDATE_CHECK;
delete process.env.CI;
const upd = require("../lib/update");
const { version: CURRENT } = require("../package.json");

// A directory that is not a git clone, so check() asks only the version question.
const NOT_GIT = fs.mkdtempSync(path.join(os.tmpdir(), "af-upd-root-"));

const serving = (version) => async () => ({ ok: true, status: 200, json: async () => ({ version }) });
const offline = async () => { throw new TypeError("fetch failed"); };

test("versions compare numerically, and a pre-release sorts before its release", () => {
  assert.strictEqual(upd.compareVersions("1.10.0", "1.9.9"), 1);
  assert.strictEqual(upd.compareVersions("v1.2.0", "1.2.0"), 0);
  assert.strictEqual(upd.compareVersions("1.2.0-beta", "1.2.0"), -1);
  assert.strictEqual(upd.compareVersions("1.2", "1.2.0"), 0);
});

test("a newer published version is an update", async () => {
  const rec = await upd.check({ fetchImpl: serving("99.0.0"), root: NOT_GIT });
  assert.strictEqual(rec.available, true);
  assert.strictEqual(rec.latest, "99.0.0");
  assert.strictEqual(rec.kind, "npm");
});

test("the same or an older published version is not", async () => {
  assert.strictEqual((await upd.check({ fetchImpl: serving(CURRENT), root: NOT_GIT })).available, false);
  assert.strictEqual((await upd.check({ fetchImpl: serving("0.0.1"), root: NOT_GIT })).available, false);
});

test("offline: recorded, never thrown, never an update", async () => {
  const rec = await upd.check({ fetchImpl: offline, root: NOT_GIT });
  assert.strictEqual(rec.offline, true);
  assert.notStrictEqual(rec.available, true);
});

test("the notice reads the cache only, and goes away once installed", () => {
  upd.writeCache({ checkedAt: new Date().toISOString(), available: true, latest: "99.0.0" });
  assert.match(upd.notice().text, new RegExp(`${CURRENT.replace(/\./g, "\\.")} → 99\\.0\\.0`));
  // The cache outlived the update that answered it: no stale nagging.
  upd.writeCache({ checkedAt: new Date().toISOString(), available: true, latest: CURRENT });
  assert.strictEqual(upd.notice(), null);
});

test("checks can be switched off", () => {
  upd.writeCache({ checkedAt: new Date().toISOString(), available: true, latest: "99.0.0" });
  assert.strictEqual(upd.notice({ updateCheck: false }), null);
  assert.strictEqual(upd.refreshInBackground({ updateCheck: false }), false);
});

test("a fresh cache is not re-checked", () => {
  upd.writeCache({ checkedAt: new Date().toISOString() });
  assert.strictEqual(upd.refreshInBackground({}), false);
});

test("an offline source that is not ArcFlare is refused before anything runs", async () => {
  const quiet = () => {};
  const missing = await upd.apply({ from: path.join(NOT_GIT, "nope.tgz"), log: quiet, root: NOT_GIT });
  assert.strictEqual(missing.ok, false);
  assert.match(missing.message, /no such file/);

  const other = fs.mkdtempSync(path.join(os.tmpdir(), "af-upd-other-"));
  fs.writeFileSync(path.join(other, "package.json"), JSON.stringify({ name: "left-pad", version: "9.9.9" }));
  const wrong = await upd.apply({ from: other, log: quiet, root: NOT_GIT });
  assert.strictEqual(wrong.ok, false);
  assert.match(wrong.message, /left-pad/);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "af-upd-empty-"));
  assert.match((await upd.apply({ from: empty, log: quiet, root: NOT_GIT })).message, /not an ArcFlare folder/);
});

// Issue #10: `arcflare update` refused to merge because the user had edited
// README.md. A real repository stands in for GitHub through git's own
// url.insteadOf, so the whole fetch/stash/merge path runs.
const { spawnSync } = require("child_process");
function gitIn(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.strictEqual(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
function cloneFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "af-upd-git-"));
  const bare = path.join(base, "up.git"), pusher = path.join(base, "pusher"), user = path.join(base, "user");
  gitIn(base, "init", "-q", "--bare", "-b", "main", bare);
  // core.autocrlf=false: a machine with autocrlf=true (Git for Windows' default) would check
  // the fixtures out with CRLF and the byte comparisons below would fail for a reason unrelated to update.
  gitIn(base, "clone", "-q", "-c", "core.autocrlf=false", bare, pusher);
  for (const d of [pusher]) { gitIn(d, "config", "user.email", "t@t"); gitIn(d, "config", "user.name", "t"); }
  fs.writeFileSync(path.join(pusher, "README.md"), "line one\n");
  fs.writeFileSync(path.join(pusher, "package.json"), JSON.stringify({ name: "arcflare", version: "1.0.0" }));
  gitIn(pusher, "add", "."); gitIn(pusher, "commit", "-qm", "init"); gitIn(pusher, "push", "-q", "origin", "HEAD:main");
  gitIn(base, "clone", "-q", "-c", "core.autocrlf=false", bare, user);
  gitIn(user, "config", "user.email", "t@t"); gitIn(user, "config", "user.name", "t");
  const push = (file, text) => {
    fs.writeFileSync(path.join(pusher, file), text);
    gitIn(pusher, "add", "."); gitIn(pusher, "commit", "-qm", "up " + file); gitIn(pusher, "push", "-q", "origin", "HEAD:main");
  };
  return { bare, user, push };
}
async function applyWith(fx) {
  const saved = [process.env.GIT_CONFIG_COUNT, process.env.GIT_CONFIG_KEY_0, process.env.GIT_CONFIG_VALUE_0];
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = `url.${fx.bare}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = "https://github.com/Hakeperty/ArcFlare-Code.git";
  try { return await upd.apply({ yes: true, root: fx.user, log() {} }); }
  finally {
    ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"].forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i];
    });
  }
}

test("update keeps your local edits and still fast-forwards (issue #10)", async () => {
  const fx = cloneFixture();
  fs.writeFileSync(path.join(fx.user, "README.md"), "line one\nmy note\n");
  fx.push("other.txt", "new\n");
  const r = await applyWith(fx);
  assert.strictEqual(r.ok, true, r.message);
  assert.ok(fs.existsSync(path.join(fx.user, "other.txt")));
  assert.strictEqual(fs.readFileSync(path.join(fx.user, "README.md"), "utf8"), "line one\nmy note\n");
  assert.strictEqual(gitIn(fx.user, "stash", "list").trim(), "");
});

test("update succeeds even when your edit collides with the new version, and keeps your edit in the stash", async () => {
  const fx = cloneFixture();
  fs.writeFileSync(path.join(fx.user, "README.md"), "my version\n");
  fx.push("README.md", "their version\n");
  const r = await applyWith(fx);
  assert.strictEqual(r.ok, true, r.message);
  assert.strictEqual(fs.readFileSync(path.join(fx.user, "README.md"), "utf8"), "their version\n");
  assert.match(gitIn(fx.user, "stash", "list"), /arcflare-update/);
  assert.strictEqual(gitIn(fx.user, "status", "--porcelain", "--untracked-files=no").trim(), "");
});

test("pre-release numbers compare as numbers: rc.10 is newer than rc.2", () => {
  assert.strictEqual(upd.compareVersions("1.2.0-rc.10", "1.2.0-rc.2"), 1);
  assert.strictEqual(upd.compareVersions("1.2.0-rc.2", "1.2.0-rc.10"), -1);
  assert.strictEqual(upd.compareVersions("1.2.0-rc.2", "1.2.0-rc.2"), 0);
  assert.strictEqual(upd.compareVersions("1.2.0-rc.1", "1.2.0-rc.1.1"), -1);
});

test("an offline folder with a broken package.json is refused, not thrown", async () => {
  const broken = fs.mkdtempSync(path.join(os.tmpdir(), "af-upd-broken-"));
  fs.writeFileSync(path.join(broken, "package.json"), "{ not json");
  const r = await upd.apply({ from: broken, log: () => {}, root: NOT_GIT });
  assert.strictEqual(r.ok, false);
  assert.match(r.message, /not an ArcFlare folder/);
});

test("an npm update works with npm 12, which refuses web addresses unless asked", { skip: process.platform === "win32" && "the fake npm is a shell script" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-upd-npm-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "arcflare", version: "0.0.1" }));
  fs.writeFileSync(path.join(dir, "npm"), '#!/bin/sh\ncase "$*" in *--allow-remote=root*https://*) exit 0 ;; esac\nexit 1\n', { mode: 0o755 });
  const was = process.env.PATH;
  process.env.PATH = dir + path.delimiter + was;
  try {
    const r = await upd.apply({ root: dir, fetchImpl: async () => ({ ok: true, text: async () => "a".repeat(40) + "\n" }), log: () => {}, confirm: async () => true });
    assert.strictEqual(r.ok, true, r.message);
  } finally { process.env.PATH = was; fs.rmSync(dir, { recursive: true, force: true }); }
});

test("an npm update goes where this copy is, not to npm's own folder", () => {
  assert.strictEqual(upd.npmPrefix("/home/a/.arcflare/npm-global/lib/node_modules/arcflare", "linux"), "/home/a/.arcflare/npm-global");
  assert.strictEqual(upd.npmPrefix("/home/a/project/node_modules/arcflare", "linux"), null);
  assert.strictEqual(upd.npmPrefix("C:\\Users\\a b\\npm\\node_modules\\arcflare", "win32"), "C:\\Users\\a b\\npm");
});
