// Strata and Basalt as engines, against stand-ins that take the documented commands: `strata launch ... --no-tui`
// leaves a server behind and `strata launch --stop --preset NAME` ends it; `basalt serve --config FILE` stays, and
// starts its server as a child. The real ones need a graphics card, so what they do with a model is not checked here.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { execFile } = require("child_process");

const JS = path.join(__dirname, "..", "bin", "arcflare.js");
const skip = process.platform === "win32" && "the stand-ins are scripts with a #! line";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "arcflare-pack-"));
const af = path.join(home, ".arcflare");
const env = { ...process.env, HOME: home, ARCFLARE_HOME: af, ARCFLARE_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
  PATH: `${path.join(home, "bin")}${path.delimiter}${process.env.PATH}` };
for (const k of ["ARCFLARE_MODELS", "LLAMA_CACHE", "ARCFLARE_STRATA", "ARCFLARE_BASALT", "HF_HOME", "HF_HUB_CACHE"]) delete env[k];
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

function put(rel, text, mode) {
  const f = path.join(home, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  if (mode) fs.chmodSync(f, mode);
  return f;
}
const run = (...args) => new Promise((resolve) => {
  execFile(process.execPath, [JS, ...args], { env, timeout: 30000 }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })).stdin.end();
});
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
const answers = (port) => new Promise((r) => { const s = net.connect(port, "127.0.0.1", () => { s.destroy(); r(true); }).on("error", () => r(false)); });
const config = () => JSON.parse(fs.readFileSync(path.join(af, "config.json"), "utf8"));
async function closes(port) { for (let i = 0; i < 100; i++) { if (!(await answers(port))) return true; await new Promise((r) => setTimeout(r, 50)); } return false; }

put("server.js", `
const [port, id] = process.argv.slice(2);
let asked = 0;
require("http").createServer((q, s) => {
  if (q.url === "/health") return s.end(JSON.stringify({ loaded: asked++ > 1 }));   // it loads for a moment
  if (q.url === "/v1/models") return s.end(JSON.stringify({ data: [{ id }] }));
  let b = ""; q.on("data", (d) => (b += d)).on("end", () => {
    s.end("data: " + JSON.stringify({ choices: [{ delta: { content: "from " + JSON.parse(b).model } }] }) + "\\n\\ndata: [DONE]\\n\\n"); });
}).listen(Number(port), "127.0.0.1");`);
const NODE = `#!${process.execPath}
const fs = require("fs"), path = require("path"), { spawn } = require("child_process");
const a = process.argv.slice(2), at = (n) => a[a.indexOf(n) + 1], home = ${JSON.stringify(home)};
fs.appendFileSync(path.join(home, "calls"), JSON.stringify(a) + "\\n");
`;
put("bin/strata", NODE + `
if (a.includes("--stop")) { process.kill(Number(fs.readFileSync(path.join(home, "pid"), "utf8"))); process.exit(0); }
if (/unknown/.test(at("--model-path"))) { console.error("Strata does not run this model"); process.exit(2); }
const c = spawn(process.execPath, [path.join(home, "server.js"), at("--port"), "strata-name"], { detached: true, stdio: "ignore" });
fs.writeFileSync(path.join(home, "pid"), String(c.pid)); c.unref();
setTimeout(() => process.exit(0), 400);`, 0o755);
put("bin/basalt", NODE + `
const cfg = JSON.parse(fs.readFileSync(at("--config"), "utf8")), m = cfg.models[0];
if (m["max-context"] > 16384) { console.error("the KV cache does not fit"); process.exit(78); }
if (!fs.existsSync(m.model)) process.exit(2);
spawn(process.execPath, [path.join(home, "server.js"), cfg.server.port, m.alias], { stdio: "ignore" });
setInterval(() => {}, 1000);`, 0o755);
put(".arcflare/models/Known-7B-Q4_K_M.gguf", "x");
put(".arcflare/models/unknown.gguf", "x");
put(".arcflare/models/Qwen4-35B-A3B-NVFP4.basalt", "x");
const calls = () => fs.readFileSync(path.join(home, "calls"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("strata runs a model that is here, answers, and is stopped as ArcFlare's own", { skip }, async () => {
  const port = await freePort();
  put(".arcflare/config.json", JSON.stringify({ port, engine: "strata" }));
  assert.match((await run("serve")).err, /Strata starts together with a model/);
  const r = await run("run", "known-7b", "hi");
  assert.strictEqual(r.out, "from strata-name\n", r.err);
  const [start] = calls();
  assert.deepStrictEqual(start.slice(0, 5), ["launch", "--model-path", path.join(af, "models", "Known-7B-Q4_K_M.gguf"), "--context", "32768"]);
  assert.deepStrictEqual(start.slice(5), ["--port", String(port), "--access", "local", "--no-api-key", "--save-preset", "ArcFlare", "--no-tui", "--yes"]);
  await run("run", "known-7b", "again");
  assert.strictEqual(calls().length, 1, "the loaded model was not used again");
  assert.match((await run("ps")).out, /Strata on 127\.0\.0\.1:\d+[^]*strata-name/);
  fs.renameSync(path.join(home, "pid"), path.join(home, "gone")); // a stop that fails is not forgotten
  assert.match((await run("stop")).out, /nothing to stop/);
  fs.renameSync(path.join(home, "gone"), path.join(home, "pid"));
  assert.match((await run("stop")).out, /stopped/);
  assert.deepStrictEqual(calls().at(-1), ["launch", "--stop", "--preset", "ArcFlare"]);
  assert.ok(await closes(port));

  const no = await run("run", "unknown", "hi");
  assert.strictEqual(no.code, 1);
  assert.match(no.err, /Strata does not run this model[^]*could not load/);
  assert.match((await run("run", "qwen4", "hi")).err, /Strata runs \.gguf and \.strata files/);
});

test("two that start strata at once take turns, and stop ends what is left", { skip }, async () => {
  const port = await freePort(), before = calls().length;
  put(".arcflare/config.json", JSON.stringify({ port, engine: "strata" }));
  await Promise.all([run("run", "known-7b"), run("run", "known-7b")]);
  assert.deepStrictEqual(calls().slice(before).map((c) => c.includes("--stop")), [false, true, false]);
  assert.match((await run("stop")).out, /stopped/);
  assert.ok(await closes(port));
});

test("basalt gets less context until it fits, and stop ends its server too", { skip }, async () => {
  const port = await freePort();
  put(".arcflare/config.json", JSON.stringify({ port, engine: "basalt" }));
  const r = await run("run", "qwen4", "hi");
  assert.strictEqual(r.out, "from qwen4-35b-a3b-nvfp4\n", r.err);
  const made = JSON.parse(fs.readFileSync(path.join(af, "basalt.json"), "utf8"));
  assert.deepStrictEqual(made, { version: 2, server: { host: "127.0.0.1", port },
    models: [{ model: path.join(af, "models", "Qwen4-35B-A3B-NVFP4.basalt"), alias: "qwen4-35b-a3b-nvfp4", "max-context": 16384 }] });
  assert.match((await run("ps")).out, /Basalt on/);
  assert.match((await run("stop")).out, /stopped/);
  assert.ok(await closes(port), "the child of basalt still runs");
  assert.match((await run("run", "known-7b", "hi")).err, /Basalt runs \.basalt files/);
});

test("the engine command switches, finds a path, and llama.cpp says which engine a file needs", { skip }, async () => {
  const port = await freePort();
  put(".arcflare/config.json", JSON.stringify({ port }));
  assert.match((await run("engine", "basalt", "--path", path.join(home, "nowhere"))).err, /no basalt at/);
  assert.strictEqual(config().engine, undefined);
  assert.match((await run("engine", "basalt", "--path", home)).out, /engine set to Basalt .*bin.basalt/); // the folder it was unpacked in
  assert.strictEqual(config().basaltPath, home);
  assert.match((await run("engine")).out, /engine Basalt/);
  assert.doesNotMatch((await run("engine", "toString")).err, /TypeError/);
  assert.match((await run("doctor")).out, /Basalt/);
  await run("run", "qwen4", "hi");
  assert.match((await run("engine", "llamacpp")).out, /llama\.cpp/);
  assert.ok(await closes(port), "the engine left behind still runs");
  assert.match((await run("run", "qwen4", "hi")).err, /needs another engine: arcflare engine basalt/);
});

test("a program that is on the port already is left alone", { skip }, async () => {
  const s = require("http").createServer((_q, res) => res.end("hello"));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  put(".arcflare/config.json", JSON.stringify({ port: s.address().port, engine: "strata" }));
  const before = calls().length;
  assert.match((await run("run", "known-7b", "hi")).err, /in use by another program, so Strata cannot start/);
  assert.strictEqual(calls().length, before);
  s.close();
});

test("stop leaves a program alone that got the process number of an engine", { skip: process.platform !== "linux" && "reads /proc" }, async () => {
  const exe = path.join(home, "bin", "basalt"), wait = put("wait.js", "setTimeout(() => {}, 60000);");
  const record = (pid) => put(".arcflare/server.json", JSON.stringify({ pid, port: 1, exe }));
  for (const [args, ends] of [[[wait], false], [[wait, "--about", exe], false], [[put("bin/other", "setTimeout(() => {}, 60000);")], false], [null, true]]) {
    if (!args) fs.copyFileSync(wait, exe); // the engine itself, as a script that node runs
    const p = require("child_process").spawn(process.execPath, args || [exe], { stdio: "ignore" });
    const over = new Promise((r) => p.on("exit", () => r(true)));
    await new Promise((r) => setTimeout(r, 300));
    record(p.pid);
    assert.match((await run("stop")).out, ends ? /stopped/ : /nothing to stop/);
    assert.strictEqual(await Promise.race([over, new Promise((r) => setTimeout(() => r(false), ends ? 5000 : 300))]), ends, String(args));
    p.kill("SIGKILL");
  }
});
