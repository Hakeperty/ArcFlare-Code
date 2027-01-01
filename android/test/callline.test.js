"use strict";
// The app's side of a real call (CallLine.java, plain Java) against the computer's side (lib/hub/livecall.js): the
// wake-up opens, the line connects, and every kind of message gets across. Skipped (loudly) when no JDK is installed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { LiveCalls } = require("../../lib/hub/livecall");

const SRC = path.join(__dirname, "..", "android", "app", "src", "main", "java", "net", "arcflare", "app", "CallLine.java");
const jdk = spawnSync("javac", ["-version"], { encoding: "utf8" });

// Opens the wake-up, connects, answers, sends 3 pieces of sound (one long), hangs up when the last came back.
const PROBE = `package net.arcflare.app;
import java.util.Base64;
public class Probe { public static void main(String[] a) throws Exception {
  byte[] key = Base64.getDecoder().decode(a[0]);
  String push = CallLine.openPush(key, a[1]);
  System.out.println(push);
  try { CallLine.openPush(new byte[32], a[1]); System.out.println("OPENED WITH ANOTHER KEY"); } catch (java.security.GeneralSecurityException e) { }
  String url = push.replaceAll(".*\\"(ws:[^\\"]*)\\".*", "$1");
  CallLine l = new CallLine(url, key, 2000);
  l.listen(new CallLine.Listener() {
    public void message(char t, byte[] d) {
      System.out.println(t + (t == 'j' ? new String(d) : t == 'a' ? "" + d.length : ""));
      if (t == 'a' && d.length == 6) try { l.send('j', "{\\"t\\":\\"end\\"}".getBytes()); } catch (Exception e) { }
    }
    public void closed() { System.out.println("closed"); }
  });
  l.send('j', "{\\"t\\":\\"ringing\\"}".getBytes());
  l.send('j', "{\\"t\\":\\"answer\\"}".getBytes());
  l.send('a', new byte[640]); l.send('a', new byte[40000]); l.send('a', new byte[6]); } }
`;
// The voice: sends back the sound it gets.
const ECHO = `
const out = (t, d) => { const h = Buffer.alloc(5); h.write(t, 0, "latin1"); h.writeUInt32BE(d.length, 1); process.stdout.write(Buffer.concat([h, d])); };
let b = Buffer.alloc(0);
process.stdin.on("data", (d) => { b = Buffer.concat([b, d]);
  while (b.length >= 5 && b.length >= 5 + b.readUInt32BE(1)) { const t = String.fromCharCode(b[0]), n = b.readUInt32BE(1), m = b.subarray(5, 5 + n); b = b.subarray(5 + n);
    if (t === "c") out("r", Buffer.alloc(0)); if (t === "g") out("f", Buffer.alloc(0)); if (t === "a") out("a", m); } });`;

test("a call from the computer to the app's own code: wake-up, connect, sound both ways, hang up", { skip: jdk.status !== 0 && "no JDK" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "callline-")), pkg = path.join(dir, "net", "arcflare", "app");
  fs.mkdirSync(pkg, { recursive: true });
  fs.copyFileSync(SRC, path.join(pkg, "CallLine.java"));
  fs.writeFileSync(path.join(pkg, "Probe.java"), PROBE);
  fs.writeFileSync(path.join(dir, "echo.js"), ECHO);
  const c = spawnSync("javac", ["-d", dir, path.join(pkg, "CallLine.java"), path.join(pkg, "Probe.java")], { encoding: "utf8" });
  assert.equal(c.status, 0, c.stderr);

  const server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const key = crypto.randomBytes(32).toString("base64");
  let text = "";
  const exited = new Promise((resolve) => {
    const live = new LiveCalls({
      dir, urls: () => [`ws://127.0.0.1:${server.address().port}`], brain: async () => ({}), worker: () => ({ cmd: process.execPath, args: [path.join(dir, "echo.js")], config: {} }),
      fetchImpl: async (_, init) => {
        const p = spawn("java", ["-cp", dir, "net.arcflare.app.Probe", key, JSON.parse(init.body).data]);
        p.stdout.on("data", (d) => { text += d; });
        p.on("exit", resolve);
        return { ok: true };
      },
    });
    server.on("upgrade", (q, s, h) => live.upgrade(q, s, h));
    t.after(() => { live.close(); server.close(); });
    live.register("d", { token: "a-token-of-this-phone", key });
    live.start({ say: "Hi.", from: "Qwen" }).then(({ id }) => { t.diagnostic(id); t.live = live; t.id = id; });
  });
  await exited;
  const lines = text.trim().split("\n");
  assert.equal(JSON.parse(lines[0]).from, "Qwen");
  assert.deepEqual(lines.slice(1), ['j{"t":"ok","answered":false,"video":false}', "f", "a640", "a40000", "a6", 'j{"t":"end","why":"the user hung up"}', "closed"]);
  const end = await t.live.wait(t.id, -1, 0);
  assert.deepEqual([end.status, end.why], ["ended", "the user hung up"]);
});
