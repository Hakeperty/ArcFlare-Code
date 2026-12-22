// `arcflare rust`: what it downloads, checks and refuses, against a stand-in for GitHub's releases.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const rust = require("../lib/rust");
const { allowed } = require("../rust/licenses");

const JS = path.join(__dirname, "../bin/arcflare.js"), { version } = require("../package.json");
const BUILT = path.join(__dirname, "../rust/target/release/arcflare" + (process.platform === "win32" ? ".exe" : ""));

test("each system gets its own file", () => {
  assert.strictEqual(rust.assetName("linux", "x64"), "arcflare-rust-linux-x64");
  assert.strictEqual(rust.assetName("darwin", "arm64"), "arcflare-rust-darwin-arm64");
  assert.strictEqual(rust.assetName("win32", "arm64"), "arcflare-rust-win32-x64.exe");
  assert.strictEqual(rust.assetName("linux", "arm"), null);
  assert.strictEqual(rust.assetName("android", "arm64"), null);
  // What the workflow builds is what is asked for.
  const built = fs.readFileSync(path.join(__dirname, "../.github/workflows/rust-build.yml"), "utf8");
  for (const [p, a] of [["linux", "x64"], ["linux", "arm64"], ["darwin", "x64"], ["darwin", "arm64"], ["win32", "x64"]]) assert.ok(built.includes(`name: ${rust.assetName(p, a)}`));
  assert.ok(built.includes(`out/${rust.LICENSES}`));
});

test("a library's licence has to be one that we take", () => {
  for (const ok of ["MIT", "MIT/Apache-2.0", "(MIT OR Apache-2.0) AND Unicode-3.0", "GPL-3.0 OR MIT", "Apache-2.0 WITH LLVM-exception OR MIT"]) assert.ok(allowed(ok), ok);
  for (const no of ["", null, "GPL-3.0", "MIT AND GPL-2.0", "LGPL-3.0 OR AGPL-3.0"]) assert.ok(!allowed(no), String(no));
});

test("it is downloaded, checked, started, and finds the rest of ArcFlare", { skip: !fs.existsSync(BUILT) && "the Rust version is not built" }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "arcflare-rust i-")); // with a space
  const files = { [rust.assetName()]: fs.readFileSync(BUILT), [rust.LICENSES]: Buffer.from("texts") };
  let change = (a) => a, status = 200;
  const s = http.createServer((q, res) => {
    const file = files[path.basename(q.url)];
    if (file) return res.end(file);
    assert.strictEqual(q.url, `/releases/tags/v${version}`);
    res.statusCode = status;
    res.end(JSON.stringify({ assets: Object.entries(files).map(([name, b]) => ({ name, size: b.length, digest: "sha256:" + crypto.createHash("sha256").update(b).digest("hex"),
      browser_download_url: `${api}/${name}` })).map(change).filter(Boolean) }));
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const api = `http://127.0.0.1:${s.address().port}`;
  t.after(() => { s.closeAllConnections(); s.close(); fs.rmSync(home, { recursive: true, force: true }); });

  const refuses = (why) => assert.rejects(rust.install({ home, api }), why).then(() => assert.ok(!fs.existsSync(rust.program(home))));
  status = 404;
  await refuses(/no Rust version for this machine/);
  status = 500;
  await refuses(/answered 500/);
  status = 200;
  change = (a) => a.name !== rust.LICENSES && a;
  await refuses(/no Rust version for this machine/);
  change = (a) => ({ ...a, digest: null });
  await refuses(/no checksum/);
  change = (a) => ({ ...a, digest: "sha256:" + "0".repeat(64) });
  await refuses(/checksum|sha/i);

  change = (a) => a;
  const exe = await rust.install({ home, api });
  assert.strictEqual(exe, rust.program(home));
  assert.strictEqual(fs.readFileSync(path.join(home, "rust", rust.LICENSES), "utf8"), "texts");
  // A new one that does not start, or cannot take its place, leaves the one from before.
  const real = files[rust.assetName()];
  files[rust.assetName()] = Buffer.from("not a program");
  await assert.rejects(rust.install({ home, api }), /does not start here/);
  assert.ok(fs.readFileSync(exe).equals(real));
  files[rust.assetName()] = real;
  if (process.platform === "win32") {
    const running = spawn(exe, ["mcp"], { env: { ...process.env, ARCFLARE_HOME: home }, stdio: ["pipe", "ignore", "ignore"] });
    await new Promise((r) => running.once("spawn", r));
    await assert.rejects(rust.install({ home, api }), /still running/);
    assert.throws(() => rust.remove(home), /still running/);
    running.stdin.end();
    running.kill();
    await new Promise((r) => running.exitCode === null && running.signalCode === null ? running.once("exit", r) : r());
  }
  await rust.install({ home, api });
  assert.deepStrictEqual(fs.readdirSync(path.join(home, "rust")).sort(), [path.basename(exe), rust.LICENSES, "node.json"].sort());
  // A command that it does not have itself, without node on the PATH.
  const env = { ...process.env, ARCFLARE_HOME: home, PATH: home, Path: home, NO_COLOR: "1" };
  const said = spawnSync(exe, ["--version"], { encoding: "utf8", env });
  assert.ok(said.stdout.includes(version), said.stdout + said.stderr);
  const gone = spawnSync(process.execPath, [JS, "rust", "remove"], { encoding: "utf8", env });
  assert.match(gone.stdout, /is removed/);
  assert.ok(!fs.existsSync(path.join(home, "rust")));
});
