// Data-loss checks for the harness config writers: what happens to the user's
// own config when ArcFlare edits it, twice, or when it cannot read it.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const harness = require("../lib/harness");

const tmpdir = (n) => fs.mkdtempSync(path.join(os.tmpdir(), "arcflare-" + n + "-"));
const MODEL = { id: "m1", label: "M" };

test("a // or a ,} inside a string value is not treated as a comment or trailing comma", () => {
  const v = harness.parseJsonc('{"a":"x,}","u":"http://a.b/c", // note\n"l":[1,2,],}');
  assert.deepStrictEqual(v, { a: "x,}", u: "http://a.b/c", l: [1, 2] });
});

test("a string ending in an escaped backslash does not swallow the next value", () => {
  assert.deepStrictEqual(harness.parseJsonc('\uFEFF{"a":1}'), { a: 1 }, "a byte-order mark first");
  const v = harness.parseJsonc('{"p":"C:\\\\dir\\\\","u":"http://a.b/c"}');
  assert.deepStrictEqual(v, { p: "C:\\dir\\", u: "http://a.b/c" });
});

test("opencode keeps a user's string values that look like comments", () => {
  const d = tmpdir("oc-str");
  const f = path.join(d, "opencode.json");
  fs.writeFileSync(f, '{"mcp":{"docs":{"url":"http://example.com/x,}"}}}');
  const oc = Object.create(harness.byId("opencode"));
  oc.configFile = () => f;
  assert.ok(oc.configure({ port: 1, ctx: 8192, model: MODEL }).ok);
  assert.strictEqual(JSON.parse(fs.readFileSync(f, "utf8")).mcp.docs.url, "http://example.com/x,}");
  fs.rmSync(d, { recursive: true, force: true });
});

test("a second run does not keep ArcFlare's own config as the user's backup", () => {
  const d = tmpdir("oc-bak");
  const f = path.join(d, "opencode.json");
  const oc = Object.create(harness.byId("opencode"));
  oc.configFile = () => f;
  oc.configure({ port: 1, ctx: 8192, model: MODEL }); // no config existed before
  oc.configure({ port: 2, ctx: 8192, model: MODEL });
  assert.strictEqual(fs.readFileSync(f + ".arcflare-bak", "utf8"), "", "an empty backup records that there was no file");
  fs.rmSync(d, { recursive: true, force: true });
});

test("a user's own config that names arcflare is still backed up", () => {
  const d = tmpdir("cx-own");
  const f = path.join(d, "config.toml");
  const mine = '[providers.arcflare]\nbase_url = "http://localhost:1/v1"\n';
  fs.writeFileSync(f, mine);
  const cx = Object.create(harness.byId("codex"));
  cx.configFile = () => f;
  cx.configure({ port: 1, ctx: 8192, model: MODEL });
  assert.strictEqual(fs.readFileSync(f + ".arcflare-bak", "utf8"), mine);
  fs.rmSync(d, { recursive: true, force: true });
});

test("the backup keeps the user's original through repeated runs", () => {
  const d = tmpdir("cx-bak");
  const f = path.join(d, "config.toml");
  fs.writeFileSync(f, 'model = "mine"\n');
  const cx = Object.create(harness.byId("codex"));
  cx.configFile = () => f;
  for (const port of [1, 2, 3]) cx.configure({ port, ctx: 8192, model: MODEL });
  assert.strictEqual(fs.readFileSync(f + ".arcflare-bak", "utf8"), 'model = "mine"\n');
  fs.rmSync(d, { recursive: true, force: true });
});

test("a failed write leaves the existing config whole", () => {
  const d = tmpdir("atomic");
  const f = path.join(d, "config.toml");
  const mine = 'model = "mine"\n' + "# keep\n".repeat(100);
  fs.writeFileSync(f, mine);
  const cx = Object.create(harness.byId("codex"));
  cx.configFile = () => f;
  const real = fs.writeFileSync;
  // Disk full: half the bytes land, then the write fails.
  fs.writeFileSync = (p, data, ...rest) => {
    real(p, String(data).slice(0, 10), ...rest);
    throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
  };
  try { assert.throws(() => cx.configure({ port: 1, ctx: 8192, model: MODEL }), /ENOSPC/); }
  finally { fs.writeFileSync = real; }
  assert.strictEqual(fs.readFileSync(f, "utf8"), mine);
  assert.deepStrictEqual(fs.readdirSync(d).filter((n) => n.includes("tmp")), [], "no temp file left behind");
  fs.rmSync(d, { recursive: true, force: true });
});

test("writing a config keeps its mode and writes through a symlink", { skip: process.platform === "win32" }, () => {
  const d = tmpdir("mode");
  const real = path.join(d, "real.json");
  const link = path.join(d, "opencode.json");
  fs.writeFileSync(real, "{}", { mode: 0o600 });
  fs.symlinkSync(real, link);
  const oc = Object.create(harness.byId("opencode"));
  oc.configFile = () => link;
  assert.ok(oc.configure({ port: 1, ctx: 8192, model: MODEL }).ok);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), "the symlink must stay a symlink");
  assert.strictEqual(fs.statSync(real).mode & 0o777, 0o600);
  assert.ok(JSON.parse(fs.readFileSync(real, "utf8")).provider.arcflare);
  fs.rmSync(d, { recursive: true, force: true });
});

test("mcp --install refuses to overwrite an mcp.json it cannot parse", () => {
  const { spawnSync } = require("child_process");
  const d = tmpdir("mcp-bad");
  const home = path.join(d, ".arcflare");
  fs.mkdirSync(home);
  const mine = '{\n // my servers\n "mcpServers": {"mine": {"command": "x"}}\n}\n';
  fs.writeFileSync(path.join(home, "mcp.json"), mine);
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "arcflare.js"), "mcp", "--install", "--yes"],
    { env: { ...process.env, HOME: d, USERPROFILE: d, ARCFLARE_HOME: home, NO_COLOR: "1" }, encoding: "utf8" });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /could not read/);
  assert.strictEqual(fs.readFileSync(path.join(home, "mcp.json"), "utf8"), mine);
  fs.rmSync(d, { recursive: true, force: true });
});

test("adding or removing a store MCP server refuses an mcp.json it cannot parse", () => {
  const store = require("../lib/store");
  const home = tmpdir("store-bad");
  const f = path.join(home, "mcp.json");
  const mine = '{ // mine\n "mcpServers": {"mine": {"command": "x"}} }';
  fs.writeFileSync(f, mine);
  const entry = { id: "e", name: "E", command: "npx", args: ["e"] };
  assert.throws(() => store.addMcp(entry, { home }), /could not read/);
  assert.throws(() => store.removeMcp("mine", { home }), /could not read/);
  assert.strictEqual(fs.readFileSync(f, "utf8"), mine);
  fs.rmSync(home, { recursive: true, force: true });
});

test("an old temp file left by a crash is cleaned up; a fresh one of another writer is left alone", () => {
  const d = tmpdir("tmpname");
  const f = path.join(d, "config.toml");
  fs.writeFileSync(f, 'model = "mine"\n');
  fs.writeFileSync(`${f}.arcflare-tmp-1`, "half a file from a crash an hour ago");
  const hourAgo = new Date(Date.now() - 3600e3);
  fs.utimesSync(`${f}.arcflare-tmp-1`, hourAgo, hourAgo);
  fs.writeFileSync(`${f}.arcflare-tmp-2`, "another writer, still going");
  const cx = Object.create(harness.byId("codex"));
  cx.configFile = () => f;
  cx.configure({ port: 1, ctx: 8192, model: MODEL });
  assert.deepStrictEqual(fs.readdirSync(d).filter((n) => n.includes("tmp")), ["config.toml.arcflare-tmp-2"]);
  fs.rmSync(d, { recursive: true, force: true });
});

test("an empty or whitespace-only mcp.json counts as empty, not as unreadable", () => {
  const { spawnSync } = require("child_process");
  const store = require("../lib/store");
  const d = tmpdir("mcp-empty");
  const home = path.join(d, ".arcflare");
  fs.mkdirSync(home);
  const f = path.join(home, "mcp.json");
  for (const body of ["", "  \n\t\n"]) {
    fs.writeFileSync(f, body);
    store.addMcp({ id: "e", name: "E", command: "npx", args: ["e"] }, { home });
    assert.ok(JSON.parse(fs.readFileSync(f, "utf8")).mcpServers.e);
    fs.writeFileSync(f, body);
    const r = spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "arcflare.js"), "mcp", "--install", "--yes"],
      { env: { ...process.env, HOME: d, USERPROFILE: d, ARCFLARE_HOME: home, NO_COLOR: "1" }, encoding: "utf8" });
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    assert.ok(JSON.parse(fs.readFileSync(f, "utf8")).mcpServers.arcflare);
  }
  fs.rmSync(d, { recursive: true, force: true });
});

test("an mcp.json saved with a byte-order mark still works for the agent, the phone hub, the store and mcp --install", () => {
  const d = tmpdir("mcp-bom");
  const home = path.join(d, ".arcflare");
  fs.mkdirSync(home);
  const f = path.join(home, "mcp.json");
  const save = () => fs.writeFileSync(f, '\uFEFF{"mcpServers":{"mine":{"command":"x"}}}');
  save();
  assert.ok(require("../lib/agent/mcp").loadMcpConfig(d).servers.mine);
  assert.ok(require("../lib/hub/mcphub").loadHomeConfig({ home, userHome: d }).servers.mine);
  require("../lib/store").addMcp({ id: "e", name: "E", command: "npx", args: ["e"] }, { home });
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(f, "utf8")).mcpServers), ["mine", "e"]);
  save();
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "arcflare.js"), "mcp", "--install", "--yes"],
    { env: { ...process.env, HOME: d, USERPROFILE: d, ARCFLARE_HOME: home, NO_COLOR: "1" }, encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(f, "utf8")).mcpServers), ["mine", "arcflare"]);
  fs.rmSync(d, { recursive: true, force: true });
});

test("the store menu prints why a server could not be removed instead of crashing", { skip: process.platform === "win32" || spawnSync("python3", ["-V"]).error ? "needs python3 and a pty" : false }, () => {
  const store = require("../lib/store");
  const d = tmpdir("menu-rm");
  const home = path.join(d, ".arcflare");
  store.addMcp(store.bundled().mcp.find((m) => m.id === "memory"), { home });
  // The disk fills up just as mcp.json is replaced.
  const preload = path.join(d, "fail.js");
  fs.writeFileSync(preload, 'const fs=require("fs"),r=fs.renameSync;fs.renameSync=(a,b)=>{if(String(b).endsWith("mcp.json"))throw new Error("ENOSPC: no space left on device");return r(a,b);};');
  const drive = path.join(d, "drive.py");
  fs.writeFileSync(drive, String.raw`import os, pty, sys, time, select, json
env = dict(os.environ)
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(sys.argv[1], sys.argv[1:], env)
out = b""
def pump(t):
    global out
    end = time.time() + t
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.1)
        if r:
            try: d = os.read(fd, 65536)
            except OSError: return
            if not d: return
            out += d
pump(2.5)
for k in [b"\x1b[B", b"\r"] + [b"\x1b[B"]*5 + [b"\r", b"\x1b[B", b"\r"]:
    os.write(fd, k); pump(0.8)
for k in [b"\x1b", b"\x1b", b"\x1b"]:
    try: os.write(fd, k)
    except OSError: break  # the menu has closed; macOS refuses the write, Linux does not
    pump(0.8)
try: os.kill(pid, 15)
except OSError: pass
sys.stdout.write(out.decode("utf8", "replace"))
`);
  const r = spawnSync("python3", [drive, process.execPath, path.join(__dirname, "..", "bin", "arcflare.js"), "store"],
    { env: { ...process.env, HOME: d, USERPROFILE: d, ARCFLARE_HOME: home, NO_COLOR: "1", NODE_OPTIONS: "--require " + preload }, encoding: "utf8", timeout: 60000 });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /ENOSPC: no space left on device/);
  assert.doesNotMatch(r.stdout, /\n\s+at .*store\.js/, "no stack trace");
  assert.ok(JSON.parse(fs.readFileSync(path.join(home, "mcp.json"), "utf8")).mcpServers.memory, "the server is still listed");
  fs.rmSync(d, { recursive: true, force: true });
});
