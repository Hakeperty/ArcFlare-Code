// `arcflare phone lan` and `arcflare phone pair` with the relay OFF, and the real hub process
// with and without --local. Spawned processes, throwaway ARCFLARE_HOME.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");

const BIN = path.join(__dirname, "..", "bin", "arcflare.js");
const mkHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "lancli-"));
const run = (home, args, input) => spawnSync(process.execPath, [BIN, ...args], {
  env: { ...process.env, ARCFLARE_HOME: home, NO_COLOR: "1" }, input, encoding: "utf8", timeout: 20000,
});
const linkOf = (out) => new URL(/arcflare:\/\/pair\?\S+/.exec(out)[0].replace("arcflare://", "http://x/"));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

test("lan on|off|status persist; pair puts the LAN base in r, rm and l with the relay OFF", () => {
  const home = mkHome();
  try {
    assert.match(run(home, ["phone", "lan", "status"]).stdout, /default/);
    assert.match(run(home, ["phone", "lan", "off"]).stdout, /lan tunnel: off/);
    assert.match(run(home, ["phone", "lan", "status"]).stdout, /lan tunnel: off/);
    let p = run(home, ["phone", "pair", "--no-wait", "--no-qr", "--lan-url", "http://192.168.1.9:7878"]);
    assert.strictEqual(p.status, 1, "nothing to pair over: refused");
    assert.match(p.stdout + p.stderr, /no way for a phone/);
    assert.match(run(home, ["phone", "lan", "on"]).stdout, /lan tunnel: on/);
    p = run(home, ["phone", "pair", "--no-wait", "--no-qr", "--lan-url", "http://192.168.1.9:7878"]);
    const q = linkOf(p.stdout).searchParams;
    assert.strictEqual(q.get("v"), "1");
    assert.strictEqual(q.get("r"), "http://192.168.1.9:7878", "r is the LAN base until the hub has a Connect address");
    assert.strictEqual(q.get("l"), "http://192.168.1.9:7878");
    assert.match(q.get("rm"), /^[A-Za-z0-9_-]{43}$/, "rm present");
    assert.match(q.get("hk"), /^[A-Za-z0-9_-]{43}$/);
    assert.match(p.stdout, /ArcFlare Connect: on/, "the default way in from anywhere");
    // a non-LAN address is refused
    p = run(home, ["phone", "pair", "--no-wait", "--no-qr", "--lan-url", "http://8.8.8.8:7878"]);
    assert.match(p.stdout + p.stderr, /private IPv4|\.local/);
    // relay on: r is the internet relay, l still the LAN base
    run(home, ["phone", "relay", "on", "https://arcflare.net"]);
    const q2 = linkOf(run(home, ["phone", "pair", "--no-wait", "--no-qr", "--lan-url", "http://192.168.1.9:7878"]).stdout).searchParams;
    assert.strictEqual(q2.get("r"), "https://arcflare.net");
    assert.strictEqual(q2.get("l"), "http://192.168.1.9:7878");
    // relay on, lan off: no l
    run(home, ["phone", "lan", "off"]);
    const q3 = linkOf(run(home, ["phone", "pair", "--no-wait", "--no-qr"]).stdout).searchParams;
    assert.strictEqual(q3.get("r"), "https://arcflare.net");
    assert.strictEqual(q3.get("l"), null);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

async function hubProcess(home, extra) {
  const port = await freePort();
  const child = spawn(process.execPath, [BIN, "phone", "--port", String(port), "--no-qr", ...extra], {
    env: { ...process.env, ARCFLARE_HOME: home, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  const end = Date.now() + 15000;
  while (!/ctrl\+c stops/.test(out) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return { port, child, out: () => out, async stop() { child.kill("SIGINT"); await new Promise((r) => child.once("exit", r)); } };
}

test("--password-stdin: a BOM and a CRLF from a Windows PowerShell pipe are not part of the password", async () => {
  const { AuthStore } = require("../lib/hub/auth");
  const home = mkHome();
  try {
    // Windows PowerShell 5.1 puts a UTF-8 BOM in front of text piped to a native program, and ends it with CRLF.
    assert.strictEqual(run(home, ["phone", "user", "add", "bob", "--password-stdin"], "﻿correct-horse-battery\r\n").status, 0);
    const auth = new AuthStore({ dir: path.join(home, "hub") });
    const r = await auth.login({ username: "bob", password: "correct-horse-battery", ip: "10.0.0.9" });
    assert.strictEqual(r.ok, true, "the password as typed signs in (got " + r.code + ")");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("the hub process: LAN mailbox on by default, off with --local", async () => {
  const home = mkHome();
  try {
    assert.strictEqual(run(home, ["phone", "user", "add", "alice", "--password-stdin"], "correct-horse-battery\n").status, 0);
    let h = await hubProcess(home, []);
    try {
      assert.match(h.out(), /lan tunnel: on/);
      assert.match(h.out(), /ArcFlare Connect/, "on by default (cloudflared is not installed on a test box)");
      const r = await fetch(`http://127.0.0.1:${h.port}/api/tunnel/`);
      assert.strictEqual(r.status, 401, "mailbox answers (and wants a token)");
      assert.strictEqual((await fetch(`http://127.0.0.1:${h.port}/api/me`)).status, 401);
    } finally { await h.stop(); }
    h = await hubProcess(home, ["--local"]);
    try {
      assert.match(h.out(), /lan tunnel: off/);
      assert.strictEqual((await fetch(`http://127.0.0.1:${h.port}/api/tunnel/`)).status, 404, "no mailbox with --local");
    } finally { await h.stop(); }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("pair puts the RUNNING hub's port in the link, and says when no hub is running", async (t) => {
  const { lanAddresses } = require("../lib/hub/cli");
  const { isLanHost } = require("../lib/hub/tunnel");
  if (!lanAddresses().some((a) => isLanHost(a))) return t.skip("this machine has no home-network address to build a link from");
  const home = mkHome();
  try {
    assert.strictEqual(run(home, ["phone", "user", "add", "alice", "--password-stdin"], "correct-horse-battery\n").status, 0);
    // No hub yet: the link would point at nothing, so pair must say so (the phone would only report a timeout).
    let p = run(home, ["phone", "pair", "--no-wait", "--no-qr"]);
    assert.match(p.stdout, /no hub is running/i);
    // A hub on a port other than the configured one (--port): pair, run without --port, must use that port.
    const h = await hubProcess(home, []);
    try {
      assert.notStrictEqual(h.port, 7878);
      p = run(home, ["phone", "pair", "--no-wait", "--no-qr"]);
      assert.strictEqual(p.status, 0, p.stdout + p.stderr);
      assert.strictEqual(new URL(linkOf(p.stdout).searchParams.get("l")).port, String(h.port), "the link points at the running hub");
      assert.doesNotMatch(p.stdout, /no hub is running/i);
    } finally { await h.stop(); }
    // Stopped hub: the record is gone, the warning is back.
    assert.match(run(home, ["phone", "pair", "--no-wait", "--no-qr"]).stdout, /no hub is running/i);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// A server or a VPS: its own address is public, so there is no home network to pair over. That used to stop
// `arcflare phone pair` with "the LAN address must be a private IPv4 address", though ArcFlare Connect needs no LAN.
test("with no home-network address, pair works over ArcFlare Connect alone, and says what is missing without it", async (t) => {
  const home = mkHome();
  const was = process.env.NODE_OPTIONS;
  t.after(() => { if (was === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = was; });
  fs.writeFileSync(path.join(home, "no-network.js"), 'require("os").networkInterfaces = () => ({});\n');
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(path.join(home, "no-network.js"))}`;
  try {
    assert.strictEqual(run(home, ["phone", "user", "add", "alice", "--password-stdin"], "correct-horse-battery\n").status, 0);
    // No hub, so no Cloudflare address, and no LAN: nothing to put in a link. Say so, and what to do.
    let p = run(home, ["phone", "pair", "--no-wait", "--no-qr"]);
    assert.notStrictEqual(p.status, 0);
    assert.match(p.stdout + p.stderr, /no home-network address/);
    assert.match(p.stdout + p.stderr, /Start the hub first \(arcflare phone\)/);
    assert.doesNotMatch(p.stdout + p.stderr, /must be a private IPv4 address/);
    // A running hub publishes its Cloudflare address here; with it, the link carries that and no LAN address.
    fs.mkdirSync(path.join(home, "hub"), { recursive: true });
    fs.writeFileSync(path.join(home, "hub", "cloudflare-url.json"), JSON.stringify({ url: "https://some-words-here.trycloudflare.com", at: Date.now() }));
    p = run(home, ["phone", "pair", "--no-wait", "--no-qr"]);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    const link = linkOf(p.stdout);
    assert.strictEqual(link.searchParams.get("r"), "https://some-words-here.trycloudflare.com");
    assert.strictEqual(link.searchParams.get("l"), null, "no LAN address in the link");
    assert.match(p.stdout, /pairs over the internet/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("a refused relay address is reported as a plain error, not a crash", () => {
  const home = mkHome();
  try {
    const r = run(home, ["phone", "relay", "on", "not a url"]);
    assert.strictEqual(r.status, 1);
    assert.doesNotMatch(r.stderr, /\n\s+at /, "no stack trace");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
