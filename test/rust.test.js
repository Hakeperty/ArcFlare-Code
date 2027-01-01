// The Rust version (rust/) against the Node version: the same files and server must give the same output,
// character for character. Skipped where it is not built: cargo build --release --bins --examples --manifest-path rust/Cargo.toml
const { test } = require("node:test");
const assert = require("node:assert");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const JS = path.join(__dirname, "../bin/arcflare.js");
const RUST = path.join(__dirname, "../rust/target/release/arcflare" + (process.platform === "win32" ? ".exe" : ""));
const skip = !fs.existsSync(RUST) && "the Rust version is not built";

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "arcflare-rust-")));
process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
const af = path.join(home, ".arcflare");
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, "local"),
  ARCFLARE_HOME: af, ARCFLARE_NO_UPDATE_CHECK: "1" };
for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];

function run(cmd, args, extra, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: { ...env, ...extra } });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { err += d; });
    p.on("error", reject).on("close", (code) => resolve({ code, out, err }));
    p.stdin.on("error", () => {}).end(input);
  });
}
/** Runs both and returns what they agree on. `reset` puts back what the first one changed. */
async function same(args, { extra, reset, input } = {}) {
  const js = await run(process.execPath, [JS, ...args], extra, input);
  if (reset) reset();
  const rust = await run(RUST, args, extra, input);
  assert.deepStrictEqual(rust, js, args.join(" "));
  return js;
}

// ---------------------------------------------------------------- fixtures --

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const f32 = (n) => { const b = Buffer.alloc(4); b.writeFloatLE(n); return b; };
const str = (s) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
const S = (v) => [8, str(v)], N = (v) => [4, u32(v)], F = (v) => [6, f32(v)];
const A = (type, items) => [9, Buffer.concat([u32(type), u64(items.length), ...items])];
function gguf(kv, size = 0) {
  const parts = Object.entries(kv).map(([k, [type, data]]) => Buffer.concat([str(k), u32(type), data]));
  const b = Buffer.concat([Buffer.from("GGUF"), u32(3), u64(0), u64(parts.length), ...parts]);
  return Buffer.concat([b, Buffer.alloc(Math.max(0, size - b.length))]);
}
function put(file, data) {
  const p = path.join(home, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
}
const forget = () => fs.rmSync(path.join(af, "metadata.json"), { force: true });

function fixtures() {
  const plain = { "general.architecture": S("qwen3"), "general.name": S("Qwen3 8B é"), "general.size_label": S("8B"), "general.file_type": N(15),
    "tokenizer.ggml.tokens": A(8, ["a", "bb", ""].map(str)), "tokenizer.ggml.scores": A(6, [f32(1), f32(2)]),
    "qwen3.context_length": N(40960), "qwen3.block_count": N(36), "qwen3.embedding_length": N(4096), "qwen3.attention.head_count": N(32),
    "qwen3.attention.head_count_kv": N(8), "general.sampling.temp": F(0.6), "general.sampling.top_p": F(0.95), "general.sampling.top_k": F(20) };
  put(".arcflare/models/Qwen3-8B-Q4_K_M.gguf", gguf(plain, 1024 * 1024 * 2.5)); // 2.5 MB: rounded up by JavaScript
  put(".arcflare/models/mmproj-F16.gguf", "x");
  put(".arcflare/models/a/b/c/d/e/deep-Q8_0.gguf", gguf({ "general.architecture": S("x"), "x.embedding_length": N(1000), "x.attention.head_count": N(3) }));
  put(".arcflare/models/a/b/c/d/e/f/too-deep-Q8_0.gguf", gguf({}));
  put(".arcflare/models/broken-Q2_K.gguf", "GGUF\x03");
  put(".arcflare/models/exotic.gguf", gguf({ "general.architecture": S("y"), "y.context_length": N(512), nested: A(9, [u32(4), u64(0)]), "general.file_type": N(7) }));
  const hub = ".cache/huggingface/hub/models--o--Hybrid-GGUF";
  put(`${hub}/blobs/not-a-model.gguf`, "x");
  put(`${hub}/snapshots/1/Hybrid-35B-A3B-UD-Q6_K_XL.gguf`, gguf({ "general.architecture": S("hy"), "hy.context_length": N(1048576), "hy.block_count": N(4),
    "hy.attention.head_count_kv": A(4, [0, 4, 0, 4].map(u32)), "hy.attention.key_length": N(256), "hy.expert_count": N(256), "hy.expert_used_count": N(8),
    "hy.full_attention_interval": N(4), "hy.nextn_predict_layers": N(1), "hy.attention.kv_lora_rank": N(512), "hy.rope.dimension_count": N(64),
    "clip.has_vision_encoder": [7, Buffer.from([1])] }, 3000));
  put(`${hub}/snapshots/2/Hybrid-35B-A3B-UD-Q6_K_XL.gguf`, gguf({}, 9000)); // the same name again: the first one counts
  for (const i of [1, 2, 3]) put(`llamacpp/models/Big-IQ2_XXS-0000${i}-of-00003.gguf`, gguf({}, 1000 * i));
  put(".lmstudio/settings.json", JSON.stringify({ downloadsFolder: path.join(home, "lm") }));
  put("lm/pub/repo/From-LM-BF16.gguf", gguf(plain, 7000));
  const manifest = (digest, extra) => JSON.stringify({ layers: [{ mediaType: "application/vnd.ollama.image.model", digest, ...extra }] });
  put(".ollama/models/blobs/sha256-aa", gguf(plain, 7000));
  put(".ollama/models/blobs/sha256-bb", "safetensors");
  put(".ollama/models/manifests/registry.ollama.ai/library/qwen3/8b", manifest("sha256:aa"));
  put(".ollama/models/manifests/hf.co/Someone/Thing/latest", manifest("sha256:aa"));
  put(".ollama/models/manifests/registry.ollama.ai/library/other/1b", manifest("sha256:bb"));
  put(".ollama/models/manifests/registry.ollama.ai/library/dup/1b", manifest("sha256:aa", { from: "/x/From-LM-BF16.gguf" }));
  put(".arcflare/fit.json", JSON.stringify({ schema: 1, rows: { "qwen3-8b:q4_k_m": { gen: { tokPerSec: 62.25 } }, "big:iq2_xxs": { gen: { tokPerSec: 120.5 } } } }));
}

// ------------------------------------------------------------------- tests --

test("ls with no models says where it looked", { skip }, async () => {
  const { out } = await same(["ls"]);
  assert.match(out, /no GGUF models found/);
});

test("--help runs nothing", { skip }, async () => {
  for (const args of [["ls", "--help"], ["stop", "-h"], ["pull", "a/b", "--help"]]) assert.match((await same(args)).out, /^ {2}arcflare /m);
});

test("ls lists the same models, and writes the same metadata.json", { skip }, async () => {
  fixtures();
  forget();
  const cache = path.join(af, "metadata.json");
  let js;
  const { out } = await same(["ls"], { reset: () => { js = fs.readFileSync(cache, "utf8"); forget(); } });
  assert.match(out, /9 found/);
  assert.match(out, /MoE 8\/256/);
  assert.strictEqual(fs.readFileSync(cache, "utf8"), js);
  await same(["ls"]); // now from the cache
  await same(["list"], { extra: { FORCE_COLOR: "1" } });
  await same(["models"], { extra: { LLAMA_CACHE: path.join(home, "llamacpp") + path.sep + "." + path.sep, ARCFLARE_MODELS: "" } });
});

test("ls --json says the same", { skip }, async () => {
  assert.ok(Array.isArray(JSON.parse((await same(["ls", "--json"])).out)));
});

test("ls into a pipe that closes early ends quietly", { skip: skip || (process.platform === "win32" && "needs sh") }, async () => {
  const { out, err } = await run("sh", ["-c", '{ "$0" ls; echo "code $?" >&2; } | true', RUST], { FORCE_COLOR: "1" });
  assert.strictEqual(out, "");
  assert.match(err, /^code 0$/m);
  assert.doesNotMatch(err, /panick|Broken/);
});

test("ps says the same with and without a server, and when it answers badly", { skip }, async () => {
  let health = { status: "ok" }, models = [{ id: "a:Q4" }, { id: "b é" }];
  const srv = http.createServer((req, res) => {
    // Written to the socket itself: Node's server would not send chunks to a client that asked with HTTP/1.0.
    if (health === "chunks") return res.socket?.end(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${
      (req.url === "/health" ? ['{"status":', '"ok"}'] : ['{"data":[{"id"', ':"in chunks"}]}']).map((c) => `${c.length.toString(16)}\r\n${c}\r\n`).join("")}0\r\n\r\n`);
    if (req.url === "/health") { res.statusCode = health.code || 200; return res.end(JSON.stringify(health)); }
    res.end(models && JSON.stringify({ data: models }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  put(".arcflare/config.json", JSON.stringify({ port: srv.address().port }));
  put(".arcflare/server.json", JSON.stringify({ pid: process.pid, exe: "/x/llama-server" }));
  assert.match((await same(["ps"])).out, /pid \d+\n +· a:Q4\n +· b é/);
  health = "chunks"; assert.match((await same(["status"])).out, /in chunks/);
  health = { status: "loading", code: 503 }; assert.match((await same(["ps"])).out, /not running/);
  health = { status: "ok" }; models = null; await same(["ps"]);
  await new Promise((r) => srv.close(r));
  assert.match((await same(["ps"])).out, /not running/);
});

test("stop never kills a program that only has the old server's number", { skip }, async () => {
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
  const record = () => put(".arcflare/server.json", JSON.stringify({ pid: other.pid, exe: "/x/llama-server" }));
  try {
    record();
    assert.match((await same(["stop"], { reset: record })).out, /nothing to stop/);
    assert.doesNotThrow(() => process.kill(other.pid, 0));
    assert.ok(!fs.existsSync(path.join(af, "server.json")));
    await same(["stop"]);
  } finally { other.kill(); }
});

// `serve` with a stand-in for llama-server: rust/examples/fake-server.rs, copied under that name.
const FAKE = path.join(path.dirname(RUST), "examples", "fake-server" + path.extname(RUST));
const needsFake = { skip: skip || (!fs.existsSync(FAKE) && "the stand-in server is not built (cargo build --examples)") };
const freePort = () => new Promise((resolve) => {
  const s = http.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const gone = async (pid) => {
  for (let i = 0; i < 50; i++) { try { process.kill(pid, 0); } catch { return true; } await new Promise((r) => setTimeout(r, 100)); }
  return false;
};
const LOG = path.join(af, "server.log"), RUN = path.join(af, "server.json");

test("serve starts the server, leaves it running, and stop ends it", needsFake, async () => {
  const exe = put(`bin/llama-server${path.extname(RUST)}`, fs.readFileSync(FAKE));
  fs.chmodSync(exe, 0o755);
  const port = await freePort();
  put(".arcflare/config.json", JSON.stringify({ port, llamaServer: path.dirname(exe), memoryProfile: "max", modelsRoot: "/some/models" }));
  put(".arcflare/models.ini", "version = 1");
  const seen = [];
  for (const cmd of [[process.execPath, JS], [RUST]]) {
    const go = (...args) => run(cmd[0], [...cmd.slice(1), ...args]);
    fs.rmSync(LOG, { force: true });
    const first = await go("serve"); // returns, although the server goes on: it holds none of our output
    const info = JSON.parse(fs.readFileSync(RUN, "utf8"));
    const again = await go("serve");
    const restarted = await go("serve", "--restart");
    const second = JSON.parse(fs.readFileSync(RUN, "utf8"));
    assert.notStrictEqual(second.pid, info.pid);
    assert.ok(await gone(info.pid), "the first server is still there");
    const ps = await go("ps");
    // On Unix it must not need the kill program.
    const stopped = await run(cmd[0], [...cmd.slice(1), "stop"], process.platform === "win32" ? {} : { PATH: "/nonexistent" });
    assert.ok(await gone(second.pid), "stop did not end the server");
    assert.ok(Math.abs(Date.now() - info.started) < 60000);
    const plain = (s) => s.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME").replaceAll(String(second.pid), "PID");
    seen.push({ first, again, restarted, ps: { ...ps, out: plain(ps.out) }, stopped, run: { ...info, pid: 0, started: 0 }, log: plain(fs.readFileSync(LOG, "utf8")) });
  }
  assert.deepStrictEqual(seen[1], seen[0]);
  assert.match(seen[1].first.out, /starting llama-server… 0s\n.*ready on 127\.0\.0\.1:\d+\n.*\/v1\n$/);
  assert.match(seen[1].log, /models in \/some\/models/);
  assert.match(seen[1].log, /websites: localhost/);
  assert.match(seen[1].stopped.out, /stopped/);
});

test("serve does not claim a server it did not start", needsFake, async () => {
  const port = await freePort();
  const exe = path.join(home, "bin", path.basename(RUST).replace("arcflare", "llama-server"));
  put(".arcflare/config.json", JSON.stringify({ port: String(port), llamaServer: exe })); // written by hand, as text
  fs.rmSync(RUN, { force: true });
  const theirs = spawn(exe, ["--port", String(port)], { stdio: "ignore", env });
  try {
    while (!/llama-server on/.test((await run(RUST, ["ps"])).out)) await new Promise((r) => setTimeout(r, 50));
    assert.match((await run(RUST, ["serve", "--restart"])).out, /ready/);
    assert.ok(!fs.existsSync(RUN), "it recorded a server that is not running");
    await same(["ps"]);
  } finally { theirs.kill(); }
  await gone(theirs.pid);

  // One that begins to answer just after serve asked is not "another program".
  put(".arcflare/config.json", JSON.stringify({ port, llamaServer: exe }));
  const both = [[RUST], [process.execPath, JS]];
  for (const [cmd, ...pre] of both) {
    let asked = 0;
    const late = http.createServer((_q, res) => { res.statusCode = asked++ ? 200 : 503; res.end('{"status":"ok"}'); });
    await new Promise((r) => late.listen(port, "127.0.0.1", r));
    const second = await run(cmd, [...pre, "serve"]);
    late.closeAllConnections();
    await new Promise((r) => late.close(r));
    assert.strictEqual(second.code, 0, second.err);
  }

  // A lock that a killed command left behind holds nobody up: its number is of a program that has ended, or by now of another one.
  for (const [cmd, ...pre] of both) for (const pid of [theirs.pid, process.pid]) {
    const lock = put(".arcflare/serve.lock", String(pid));
    if (pid === process.pid) fs.utimesSync(lock, new Date(), new Date(Date.now() - 3600000));
    assert.strictEqual((await run(cmd, [...pre, "serve"])).code, 0);
    assert.ok(!fs.existsSync(path.join(af, "serve.lock")));
    await run(cmd, [...pre, "stop"]);
  }

  // Twice at once: one gets the port, and that is the one that stop ends.
  for (let i = 0; i < 6; i++) { // Rust twice, Node twice, one of each
    const two = await Promise.all([0, 1].map((n) => { const [cmd, ...pre] = both[[0, 1, n][i % 3]]; return run(cmd, [...pre, "serve"]); }));
    assert.deepStrictEqual(two.map((x) => x.code), [0, 0], JSON.stringify(two));
    const { pid } = JSON.parse(fs.readFileSync(RUN, "utf8"));
    assert.match((await run(RUST, ["stop"])).out, /stopped/);
    assert.ok(await gone(pid));
    assert.match((await run(RUST, ["ps"])).out, /not running/);
  }

  // A second one on another port is the one that stop ends.
  await run(RUST, ["serve"]);
  const one = JSON.parse(fs.readFileSync(RUN, "utf8"));
  await run(RUST, ["serve", "--port", String(await freePort())]);
  const other = JSON.parse(fs.readFileSync(RUN, "utf8"));
  assert.notStrictEqual(other.port, one.port);
  assert.match((await run(RUST, ["stop"])).out, /stopped/);
  assert.ok(await gone(other.pid));
  process.kill(one.pid);
  await gone(one.pid);

  put(".arcflare/config.json", JSON.stringify({ port: 70000, llamaServer: exe }));
  assert.match((await run(RUST, ["serve"])).err, /not a port: 70000/);
  put(".arcflare/config.json", JSON.stringify({ port, llamaServer: exe }));
});

test("serve says why it cannot start", needsFake, async () => {
  put(".arcflare/fail", "");
  const forgetLog = () => fs.rmSync(LOG, { force: true });
  const clean = (r) => ({ ...r, out: r.out.replace(/=== \S+/, "=== TIME") });
  forgetLog();
  const js = clean(await run(process.execPath, [JS, "serve"]));
  forgetLog();
  assert.deepStrictEqual(clean(await run(RUST, ["serve"])), js);
  assert.strictEqual(js.code, 1);
  assert.match(js.out, /did not come up[^]*this is why/);
  fs.rmSync(path.join(af, "fail"));
  await same(["serve", "--port", "x"]);
  await same(["serve", "--port"]);
  for (const [body, who] of [["Ollama is running", /by Ollama/], ["hello", /by another program/]]) {
    const other = http.createServer((_q, res) => res.end(body));
    await new Promise((r) => other.listen(0, "127.0.0.1", r));
    assert.match((await same(["serve", "--port", String(other.address().port)])).err, who);
    await new Promise((r) => other.close(r));
  }
  put(".arcflare/config.json", JSON.stringify({ llamaServer: path.join(home, "none") }));
  assert.match((await same(["serve", "--port", String(await freePort())])).err, /isn't installed/); // the Node version offers to download it
});

test("run answers one question with the model that the server has", { skip }, async () => {
  const file = put(".arcflare/models/Asked-1B-Q8_0.gguf", gguf({ "general.architecture": S("x") }));
  let asked, answer;
  const say = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") return res.end('{"status":"ok"}');
    if (req.url === "/v1/models") {
      return res.end(JSON.stringify({ data: [{ id: "other", status: { args: ["--model", "/x/other.gguf"] } }, { id: "asked:Q8_0", status: { args: ["--port", "1", "--model", file] } }] }));
    }
    let body = "";
    req.on("data", (d) => { body += d; }).on("end", () => { asked.push(JSON.parse(body)); answer(res); });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  put(".arcflare/config.json", JSON.stringify({ port: srv.address().port }));
  const both = async (args, opts) => { asked = []; const r = await same(["run", ...args], opts); assert.deepStrictEqual(asked[1], asked[0]); return r; };
  try {
    answer = async (res) => {
      res.write(say({ role: "assistant", content: null }) + say({ reasoning_content: "hm" }));
      const text = say({ content: "Grüße," }) + say({ content: " world\n" });
      res.write(text.slice(0, 40));            // an event that arrives in two parts
      await new Promise((r) => setTimeout(r, 30));
      res.end(text.slice(40) + "data: [DONE]\n\n");
    };
    assert.strictEqual((await both(["asked", "what", "is this?"])).out, "Grüße, world\n\n");
    assert.strictEqual(asked[0].model, "asked:Q8_0");
    await both(["ASKED-1B:q8_0", "sum it up"], { input: "\n a file é\n" });
    assert.strictEqual(asked[0].messages[0].content, "sum it up\n\na file é");

    answer = (res) => { res.statusCode = 400; res.end('{"error":{"message":"too long"}}'); };
    assert.match((await both(["asked", "q"])).err, /request failed: HTTP 400: too long/);
    answer = (res) => { res.statusCode = 500; res.end(); };
    assert.match((await both(["asked", "q"])).err, /HTTP 500$/m);
    answer = (res) => res.end(say({ content: "half" }) + 'data: {"error":{"message":"out of memory"}}\n\n');
    assert.match((await both(["asked", "q"])).err, /out of memory/);
    answer = (res) => res.end(say({ content: " " }));
    assert.match((await both(["asked", "q"])).err, /no answer/);

    // Cut off in the middle: never passed off as a whole answer.
    answer = (res) => { res.write(say({ content: "half" })); setTimeout(() => res.destroy(), 50); };
    asked = [];
    const cut = await run(RUST, ["run", "asked", "q"]);
    assert.strictEqual(cut.code, 1);
    assert.match(cut.err, /closed the answer early|reset/i);

    assert.match((await same(["run", "", "q"])).err, /no model matching/);

    // An Arc of the user's own with that name is the Node version's.
    answer = (res) => res.end(say({ content: "arc" }));
    put(".arcflare/arcs/mine.Modelfile", "FROM asked-1b\nSYSTEM Be brief.\n");
    await both(["mine", "q"]);
    assert.strictEqual(asked[1].messages[0].role, "system");
  } finally { srv.closeAllConnections(); srv.close(); }
});

/** A chat in both versions: each line is typed when the prompt is there, as a person would. */
async function chatBoth(args, lines, reset = () => {}) {
  const seen = [];
  for (const [cmd, ...pre] of [[process.execPath, JS], [RUST]]) {
    reset();
    await run(cmd, [...pre, "stop"]);
    fs.rmSync(LOG, { force: true });
    seen.push(await new Promise((resolve, reject) => {
      const p = spawn(cmd, [...pre, ...args], { env, cwd: home });
      const left = [...lines];
      let out = "", err = "";
      p.stdout.setEncoding("utf8").on("data", (d) => {
        out += d;
        if (out.endsWith("❯ ")) left.length ? p.stdin.write(left.shift() + "\n") : p.stdin.end();
      });
      p.stderr.on("data", (d) => { err += d; });
      p.stdin.on("error", () => {});
      p.on("error", reject).on("close", (code) => resolve({ code, out: out.replace(/=== \S+/g, "=== TIME"), err }));
    }));
  }
  assert.deepStrictEqual(seen[1], seen[0]);
  return seen[1];
}

test("the chat says, asks and saves the same", { ...needsFake, timeout: 300000 }, async () => {
  put(".arcflare/models/Chat-1B-Q8_0.gguf", gguf({ "general.architecture": S("x") }));
  const exe = put(`bin/llama-server${path.extname(RUST)}`, fs.readFileSync(FAKE));
  fs.chmodSync(exe, 0o755);
  put(".arcflare/config.json", JSON.stringify({ port: await freePort(), llamaServer: exe }));
  const saved = path.join(home, "kept.md"), ASKED = path.join(af, "asked"), files = [], asked = [];
  const reset = () => { for (const [f, to] of [[saved, files], [ASKED, asked]]) { if (fs.existsSync(f)) to.push(fs.readFileSync(f, "utf8")); fs.rmSync(f, { force: true }); } };
  const { out } = await chatBoth(["run", "chat-1b"], ["", "/help", "/save", "  Grüße ", "think", "break", "nothing", "/help me", "/save kept.md", "/save  kept.md",
    "/clear", "again", "/bye"], reset);
  reset();
  assert.match(out, /chatting with fake — \/help for commands/);
  assert.match(out, /nothing to save yet/);
  assert.match(out, /\n {2}thinking\n/);
  assert.match(out, /request failed: out of memory/);
  assert.match(out, /saved to .*kept\.md\n[^]*not saved: .*kept\.md already exists/);
  assert.strictEqual(files[1], files[0]);
  assert.match(files[1], /^## You\n\nGrüße\n\n## fake\n\nc=/);
  assert.strictEqual(asked[1], asked[0]);
  const sizes = asked[1].trim().split("\n").map((l) => JSON.parse(l).messages.length);
  assert.deepStrictEqual(sizes, [1, 1, 3, 5, 5, 5, 1]); // loading, then a failed or empty answer is forgotten, and so is all at /clear
  await run(RUST, ["stop"]);

  // Text that is all there at once: each line gets its answer.
  assert.strictEqual((await run(RUST, ["run", "chat-1b"], {}, "one\ntwo")).out.match(/c=\d+/g).length, 2);
  await run(RUST, ["stop"]);
  // In a terminal: Ctrl-C ends a reply, what had arrived stays part of the chat, and at the prompt it leaves.
  if (process.platform !== "win32" && spawnSync("python3", ["-c", "import pty"]).status === 0) {
    fs.rmSync(ASKED, { force: true });
    const typed = String.raw`import os,pty,signal,sys
signal.alarm(60)
pid,fd=pty.fork()
if pid==0: os.execv(sys.argv[1],sys.argv[1:])
seen=b""
def until(what):
    global seen
    while what not in seen: seen+=os.read(fd,65536)
    seen=seen.split(what,1)[1]
ready="\u276f".encode()
for keys,then in [(b"",ready),(b"slowx\x7f\r",b"half"),(b"\x03",ready),(b"after\r",b"gpu="),(b"",ready),(b"\x03",None)]:
    os.write(fd,keys)
    if then: until(then)
try:
    while os.read(fd,65536): pass
except OSError: pass
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]))`;
    const t = await run("python3", ["-c", typed, RUST, "run", "chat-1b"], { TERM: "xterm" });
    assert.strictEqual(t.code, 0, t.err);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(ASKED, "utf8").trim().split("\n").pop()).messages.map((m) => m.content), ["slow", "half", "after"]);
    await run(RUST, ["stop"]);
  }
  // An option after the model is the Node version's.
  await same(["run", "no-such-model", "--rc"]);
});

test("both versions tell a model the same about ArcProof", { ...needsFake, timeout: 300000 }, async () => {
  const file = put(".arcflare/models/ap/Proof-7B-Q8_0.gguf", gguf({ "general.architecture": S("x") }));
  put(".arcflare/arcproof/bin/arcproof" + (process.platform === "win32" ? ".exe" : ""), "x");
  put(".arcflare/arcproof/guide.md", "\r\nGUIDE: every loop\r\nhas invariants.\r\n\r\n");
  let asked, room;
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") return res.end('{"status":"ok"}');
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "proof 7b:q8", status: { args: ["--model", file] } }] }));
    if (req.url === "/props?model=proof%207b%3Aq8") return res.end(JSON.stringify({ default_generation_settings: { n_ctx: room } }));
    let body = "";
    req.on("data", (d) => { body += d; }).on("end", () => { asked.push(JSON.parse(body).messages); res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'); });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  put(".arcflare/config.json", JSON.stringify({ port: srv.address().port, hub: "http://127.0.0.1:9" }));
  put(".arcflare/arcs.dat", require("../lib/arcs").encode({ fetchedAt: new Date().toISOString(), url: "http://127.0.0.1:9", arcs: [] }));
  const extra = process.platform === "win32" ? { PATH: path.dirname(process.execPath) } : {};
  const both = async (...args) => { asked = []; await same(["run", ...args], { extra }); assert.strictEqual(asked.length, 2); assert.deepStrictEqual(asked[1], asked[0]); return asked[1]; };
  try {
    room = 32768;
    assert.match((await both("--arc", "arc-code", "proof-7b", "q"))[0].content, /it is the language you write new programs in[\s\S]*GUIDE[\s\S]*not for sharing/);
    assert.match((await both("proof-7b", "q"))[0].content, /^## ArcProof\n[\s\S]*GUIDE: every loop\nhas invariants\.$/);
    // Which requests get the guide: every case in both versions.
    const cases = require("./arcproof-requests.json");
    for (const q of cases.other) assert.match((await both("proof-7b", q))[0].content, /not for this request[^]*sentence\.$/, q);
    for (const q of cases.arcproof.filter(Boolean)) assert.match((await both("proof-7b", q))[0].content, /GUIDE: every loop/, q);
    assert.match((await both("--arc", "arc-code", "proof-7b", "Write a Python script"))[0].content, /not for this request/);
    room = 8192;
    assert.strictEqual((await both("proof-7b", "q")).length, 1);
    room = 32768;
    put(".arcflare/skills-off.json", '["arcproof"]');
    assert.strictEqual((await both("proof-7b", "q")).length, 1);
  } finally {
    srv.close();
    for (const f of ["arcproof", "skills-off.json", "arcs.dat", "config.json", "models/ap"]) fs.rmSync(path.join(af, f), { recursive: true, force: true });
  }
});

test("in a chat both versions decide about ArcProof by the request, and offer it once", { ...needsFake, timeout: 300000 }, async () => {
  put(".arcflare/models/Chat-1B-Q8_0.gguf", gguf({ "general.architecture": S("x") }));
  const exe = put(`bin/llama-server${path.extname(RUST)}`, fs.readFileSync(FAKE));
  fs.chmodSync(exe, 0o755);
  put(".arcflare/config.json", JSON.stringify({ port: await freePort(), llamaServer: exe }));
  const ASKED = path.join(af, "asked"), mark = path.join(af, "arcproof-offered"), asked = [];
  const reset = () => { if (fs.existsSync(ASKED)) asked.push(fs.readFileSync(ASKED, "utf8")); for (const f of [ASKED, mark]) fs.rmSync(f, { force: true }); };
  const lines = ["Write a Python script", "now make it faster", "Write a tool that counts words", "/clear", "Write a small game", "/bye"];
  try {
    fs.rmSync(path.join(af, "arcproof"), { recursive: true, force: true });
    const { out } = await chatBoth(["run", "chat-1b"], lines, reset);
    assert.strictEqual(out.split("tip: ArcFlare can write this in ArcProof").length - 1, process.platform === "linux" && process.arch === "x64" ? 1 : 0);
    reset();
    asked.length = 0;
    put(".arcflare/arcproof/bin/arcproof" + (process.platform === "win32" ? ".exe" : ""), "x");
    put(".arcflare/arcproof/guide.md", "GUIDE");
    assert.doesNotMatch((await chatBoth(["run", "chat-1b"], lines, reset)).out, /tip:/);
    reset();
    assert.strictEqual(asked.length, 2);
    assert.strictEqual(asked[1], asked[0]);
    const sent = asked[1].trim().split("\n").map((l) => JSON.parse(l).messages);
    const chats = sent.filter((m) => m.at(-1).role === "user" && /^(Write|now)/.test(m.at(-1).content));
    assert.deepStrictEqual(chats.map((m) => [m.length, /GUIDE/.test(m[0].content)]), [[2, false], [4, false], [6, true], [2, true]]);
    await run(RUST, ["stop"]);
  } finally { fs.rmSync(path.join(af, "arcproof"), { recursive: true, force: true }); fs.rmSync(mark, { force: true }); }
});

test("an Arc runs on the same model with the same instructions and settings", { ...needsFake, timeout: 300000 }, async () => {
  const arcs = require("../lib/arcs");
  const hub = "http://127.0.0.1:9", DAT = path.join(af, "arcs.dat"), folder = ".arcflare/models/arcs";
  const sent = (list, age = 0) => put(".arcflare/arcs.dat", arcs.encode({ fetchedAt: new Date(Date.now() - age).toISOString(), url: hub, arcs: list }));
  sent([]);
  fs.rmSync(path.join(af, "arcs"), { recursive: true, force: true }); // another test's
  const files = [];
  const model = (name, meta = {}) => files.push(put(`${folder}/${name}.gguf`, gguf({ "general.architecture": S("x"), ...meta })));
  const list = arcs.all({ customDir: "/none" });
  for (const a of list) model(a.bases[0].ref.split("/")[1].replace(/-GGUF(:.*)?$/, "") + "-Q4_K_M");
  model("Mine-7B-Q8_0", { "general.sampling.temp": F(0.3), "general.sampling.top_k": F(20) });
  let asked;
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") return res.end('{"status":"ok"}');
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: files.map((f) => ({ id: path.basename(f), status: { args: ["--model", f] } })) }));
    let body = "";
    req.on("data", (d) => { body += d; }).on("end", () => { asked.push(JSON.parse(body)); res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'); });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const cfg = (extra) => put(".arcflare/config.json", JSON.stringify({ port: srv.address().port, hub: hub + "/", ...extra }));
  // Only Node.js on the PATH: on Windows, asking PowerShell what the card uses takes seconds in each of these runs. The next test does ask it.
  const extra = process.platform === "win32" ? { PATH: path.dirname(process.execPath) } : {};
  const both = async (...args) => { asked = []; await same(["run", ...args], { extra }); assert.strictEqual(asked.length, 2, args.join(" ")); assert.deepStrictEqual(asked[1], asked[0], args.join(" ")); return asked[1]; };
  try {
    cfg();
    for (const a of list) assert.match((await both(a.id, "q")).messages[0].content, new RegExp(`you are ${a.name}, ArcFlare's`));
    // Without Node.js: it is really the Rust version that answers.
    asked = [];
    assert.strictEqual((await run(RUST, ["run", "arc-code", "q"], { PATH: "/nonexistent" })).out, "ok\n");

    const put1 = await both("--arc", "Arc Code", "mine-7b", "q");
    assert.deepStrictEqual([put1.model, put1.temperature, put1.top_k, put1.top_p], ["Mine-7B-Q8_0.gguf", 0.3, 20, 0.9]);
    cfg({ arc: "arc-think" });
    assert.match((await both("mine", "q")).messages[0].content, /you are Arc Think/);
    assert.strictEqual((await both("mine", "q", "--no-arc")).messages.length, 1);
    cfg();

    // What the site changed, and an Arc that only the site has.
    sent([{ id: "arc-code", name: "Arc Code Two", prompt: " Better. ", sampling: { temperature: 0.25, min_p: 0 }, bases: [{ slug: "m", ref: "me/Mine-7B-GGUF:Q8_0", gb: 5, license: "MIT" }] },
      { id: "arc-new", name: "Arc New", side: "standard", prompt: "New.", bases: [{ slug: "m", ref: "me/Mine-7B-GGUF", gb: 5, license: "MIT" }] }, { id: "arc-half", name: "Arc Half" },
      ...["First.", "Last."].map((prompt) => ({ id: "arc-twice", name: "Arc Twice", side: "standard", prompt, bases: [{ slug: "m", ref: "me/Mine-7B-GGUF", gb: 5, license: "MIT" }] })),
      { id: "arc-blank", name: "", side: "standard", prompt: "x", bases: [{ slug: "m", ref: "me/Mine-7B-GGUF", gb: 5, license: "MIT" }] }]);
    assert.match((await both("arc-twice", "q")).messages[0].content, /^Last\./);
    assert.match((await same(["run", "arc-blank", "q"])).err, /no Arc named/);
    assert.match((await both("ARC-CODE", "q")).messages[0].content, /^Better\.\n\nThis is a plain/);
    assert.match((await both("arc-new", "q")).messages[0].content, /^New\./);
    assert.match((await same(["run", "arc-half", "q"])).err, /no Arc named/);

    // The user's own.
    put(".arcflare/arcs/Odd.Modelfile", '\uFEFF# arcflare: name Odd One  \r\n# arcflare: base\r\n#no comment for us\r\nfrom mine-7b\r\nPARAMETER stop "a\\nb"\r\nPARAMETER stop end\r\nparameter num_predict 50\r\n' +
      'PARAMETER mirostat 2\r\nPARAMETER temperature 0.9\r\nPARAMETER seed 7\r\nMESSAGE user """x\r\ny"""\r\nTEMPLATE """{{ a }}\r\nFROM b"""\r\nLICENSE MIT\r\nSYSTEM """\r\nYou "are"\r\n  odd.\r\n"""\r\n');
    const odd = await both("odd", "q");
    assert.deepStrictEqual([odd.messages[0].content, odd.stop, odd.max_tokens, odd.seed, odd.temperature], ['You "are"\n  odd.', ["a\nb", "end"], 50, 7, 0.3]);
    put(".arcflare/arcs/one.modelfile", 'FROM me/Mine-7B-GGUF:Q8_0\nSYSTEM "One \\"line\\"."\n');
    assert.strictEqual((await both("one", "q")).messages[0].content, 'One "line".');
    put(".arcflare/arcs/plain.Modelfile", "FROM mine\n");
    assert.strictEqual((await both("plain", "q")).messages.length, 1);
    for (const [name, text] of [["bad1", "FROM mine\nWHAT x"], ["bad2", "SYSTEM x"], ["bad3", "FROM mine\nPARAMETER top_k 1.5"], ["bad4", 'FROM mine\nSYSTEM """x'], ["bad5", "FROM a\nFROM b"],
      ["bad6", "FROM mine\n# arcflare: base x y 3GB"]]) {
      put(`.arcflare/arcs/${name}.Modelfile`, text);
      assert.match((await same(["run", name, "q"])).err, /no model matching/, name);
    }
    put(".arcflare/arcs/away.Modelfile", "FROM not-here\n");
    assert.match((await same(["run", "away", "q"])).out, /not on this machine/);

    // The largest that fits, or the smallest here; on a full card the largest, as nothing is known to fit then.
    const FAKED = put(`llamacpp/vulkan/llama-server${path.extname(RUST)}`, fs.readFileSync(FAKE));
    fs.chmodSync(FAKED, 0o755);
    model("Small-1B-Q8_0");
    const two = (large) => sent([{ id: "arc-two", name: "Arc Two", side: "standard", prompt: "Two.", bases: [["Small-1B", 2], ["Mine-7B", large]].map(([n, gb]) => ({ slug: n, ref: `me/${n}-GGUF`, gb, license: "MIT" })) }]);
    for (const [free, large, picked] of [[20000, 9, "Mine-7B"], [4000, 9, "Small-1B"], [500, 9, "Small-1B"], [0, 90000, "Mine-7B"]]) {
      two(large);
      put(".arcflare/devices", `Available devices:\n  Vulkan0: A card (RADV) (30000 MiB, ${free} MiB free)\n`);
      fs.rmSync(path.join(af, "backends.json"), { force: true });
      assert.strictEqual((await both("arc-two", "q")).model, `${picked}-Q8_0.gguf`, `${free} MiB free`);
    }
    fs.rmSync(path.join(home, "llamacpp"), { recursive: true });

    // An old copy: the site is asked again, and without a good answer what is here still counts.
    let answer, calls = 0;
    const site = http.createServer((req, res) => { calls++; assert.ok(req.url === "/api/arcs" || req.url === "/there"); answer(res, req.url); });
    await new Promise((r) => site.listen(0, "127.0.0.1", r));
    try {
      cfg({ hub: `http://127.0.0.1:${site.address().port}//` });
      const base = { slug: "m", ref: "me/Mine-7B-GGUF:Q8_0", gb: 5, license: "MIT" }, whole = { id: "arc-code", name: "Arc Code Two", prompt: "Better.", bases: [base] };
      const list = [whole, null, 7, { id: "Arc-Big" }, { id: "../x" }, { id: "arc-" }, { id: "arc-long", name: "é".repeat(401), focus: "é".repeat(400), prompt: "x".repeat(24001) },
        { ...whole, id: "arc-more", side: "other", group: "task", needs: ["web", "shell", "desktop"], extra: 1, prompt: " ", description: 5, sampling: { temperature: 0.25, top_k: 20, seed: 3 } },
        { id: "arc-bases", side: "abliterated", group: "x", sampling: { seed: 1 }, bases: [base, { ...base, ref: "me/x; rm" }, { ...base, gb: 0 }, { ...base, slug: 1 }, null, { slug: "n", ref: "a/b", gb: 2.5 }] }];
      const old = () => { calls = 0; sent([{ ...whole, prompt: "Old." }], 7 * 3600000); };
      const kept = () => { const { fetchedAt, ...rest } = arcs.readCache(DAT); return { ...rest, now: Date.now() - Date.parse(fetchedAt) < 60000 }; };
      /** With both from an old copy: how the instructions start, and what is kept. */
      const each = async (start, reply, before = old) => {
        answer = reply;
        const seen = [];
        for (const [cmd, ...pre] of [[process.execPath, JS], [RUST]]) {
          before(); calls = 0; asked = [];
          const t0 = Date.now();
          assert.strictEqual((await run(cmd, [...pre, "run", "arc-code", "q"], extra)).out, "ok\n");
          assert.ok(Date.now() - t0 < 30000, "it waited too long");
          assert.ok(calls, "the site was not asked");
          assert.ok(asked[0].messages[0].content.startsWith(start), asked[0].messages[0].content.slice(0, 40));
          seen.push(fs.existsSync(DAT) && kept());
        }
        assert.deepStrictEqual(seen[1], seen[0]);
      };
      const send = (body, code = 200) => (res) => { res.statusCode = code; res.end(typeof body === "string" ? body : JSON.stringify(body)); };
      await each("Better.", send({ arcs: list }));
      await each("Better.", send({ arcs: list }), () => fs.rmSync(DAT, { force: true }));
      if (process.platform !== "win32") assert.strictEqual(fs.statSync(DAT).mode & 0o777, 0o600);
      calls = 0;
      await both("arc-code", "q"); // the copy is new now
      assert.strictEqual(calls, 0);
      assert.match((await run(RUST, ["run", "arc-code", "q"], { PATH: "/nonexistent" })).out, /^ok/);
      await each("Better.", (res, url) => { if (url === "/there") return send({ arcs: list })(res); res.writeHead(307, { Location: "/there" }); res.end(); });
      await each("Better.", send({ arcs: [whole] }), () => sent([])); // a new copy, of another site
      for (const bad of [send("{}"), send("no"), send({ arcs: [whole] }, 500), (res) => res.destroy()]) await each("Old.", bad);
      await each("Old.", (res) => res.write("{")); // four seconds, and no more
      await each("You are Arc Code", send("", 404), () => fs.rmSync(DAT, { force: true }));
    } finally { site.closeAllConnections(); site.close(); }
    cfg();
    sent([]);
  } finally { srv.closeAllConnections(); srv.close(); }

  // The chat: the instructions stay at /clear, and are not saved.
  const exe = put(`bin/llama-server${path.extname(RUST)}`, fs.readFileSync(FAKE));
  fs.chmodSync(exe, 0o755);
  put(".arcflare/config.json", JSON.stringify({ port: await freePort(), llamaServer: exe, hub }));
  const saved = path.join(home, "arc.md"), ASKED = path.join(af, "asked"), kept = [], got = [];
  const reset = () => { for (const [f, to] of [[saved, kept], [ASKED, got]]) { if (fs.existsSync(f)) to.push(fs.readFileSync(f, "utf8")); fs.rmSync(f, { force: true }); } };
  fs.rmSync(ASKED, { force: true }); // another test's
  const { out } = await chatBoth(["run", "arc-code"], ["/save", "one", "/save arc.md", "/clear", "two", "/bye"], reset);
  reset();
  assert.match(out, /Arc Code on fake @ .*\n\n {2}chatting with Arc Code/);
  assert.match(out, /nothing to save yet/);
  assert.match(kept[1], /^## You\n\none\n\n## Arc Code\n/);
  assert.strictEqual(kept[1], kept[0]);
  assert.strictEqual(got[1], got[0]);
  assert.deepStrictEqual(JSON.parse(got[1].trim().split("\n").pop()).messages.map((m) => m.role), ["system", "user"]);
  await run(RUST, ["stop"]);
  fs.rmSync(path.join(home, folder), { recursive: true });
  fs.rmSync(DAT);
});

test("run loads a model with the same settings, and gives up the same things until it fits", { ...needsFake, timeout: 1200000 }, async () => {
  const GB = 1024;
  const meta = (extra) => gguf({ "general.architecture": S("q"), "q.context_length": N(262144), "q.block_count": N(48), "q.embedding_length": N(2048),
    "q.attention.head_count": N(32), "q.attention.head_count_kv": N(8), "q.attention.key_length": N(128), ...extra });
  put(".arcflare/models/fit/Fit-9B-Q4_K_M.gguf", meta());
  put(".arcflare/models/fit/mmproj-Fit-F16.gguf", "x");
  put(".arcflare/models/moe/Moe-9B-Q4_K_M.gguf", meta({ "q.expert_count": N(8), "q.full_attention_interval": N(4) }));
  put(".arcflare/models/head/Head-9B-Q4_K_M.gguf", meta({ "q.nextn_predict_layers": N(1), "q.attention.kv_lora_rank": N(512), "q.rope.dimension_count": N(64) }));
  put(".arcflare/models/drafted/Drafted-9B-Q4_K_M.gguf", meta());
  put(".arcflare/models/elsewhere/mtp-Drafted-9B-Q8_0.gguf", "x");
  put(".arcflare/models/Bare.gguf", gguf({}));
  // Two builds: the CUDA one sees no device, so the Vulkan one is used.
  for (const dir of ["cuda", "vulkan"]) {
    const exe = put(`llamacpp/${dir}/llama-server${path.extname(RUST)}`, fs.readFileSync(FAKE));
    fs.chmodSync(exe, 0o755);
    fs.utimesSync(exe, 1.7e9, 1.7e9 + 0.25);   // a time that both print the same: see the key in backend.rs
  }
  const port = await freePort();
  const PRESET = path.join(af, "models.ini"), BUILDS = path.join(af, "backends.json");

  async function both({ model = "fit-9b", free = 90 * GB, limit, cfg }) {
    put(".arcflare/config.json", JSON.stringify({ port, backend: null, ...cfg }));
    put(".arcflare/devices", `Available devices:\n  Vulkan0: A card (RADV) (${free + 1000} MiB, ${free} MiB free)\n`);
    fs.rmSync(path.join(af, "limit"), { force: true });
    if (limit) put(".arcflare/limit", limit);
    const seen = [];
    for (const [cmd, ...pre] of [[process.execPath, JS], [RUST]]) {
      for (const f of [PRESET, BUILDS, LOG]) fs.rmSync(f, { force: true });
      const asked = await run(cmd, [...pre, "run", model, "q"]);
      const tries = fs.readFileSync(LOG, "utf8").match(/^load .*$/gm);
      seen.push({ asked, tries, preset: fs.readFileSync(PRESET, "utf8"), builds: JSON.parse(fs.readFileSync(BUILDS, "utf8")), exe: JSON.parse(fs.readFileSync(RUN, "utf8")).exe });
      await run(cmd, [...pre, "stop"]);
    }
    assert.deepStrictEqual(seen[1], seen[0]);
    return seen[1];
  }

  const roomy = await both({});
  assert.strictEqual(roomy.asked.out, "c=262144 ub=2048 gpu=99\n");
  assert.match(roomy.preset, /mmproj = .*mmproj-Fit-F16\.gguf/);
  assert.match((await both({ free: 28 * GB })).preset, /c = 262144\ncache-type-k = q8_0/);
  assert.match((await both({ free: 20 * GB })).preset, /c = 65536\ncache-type-k = f16/);
  assert.match((await both({ free: 500 })).preset, /c = 16384/);
  assert.match((await both({ model: "moe-9b", free: 20 * GB })).preset, /spec-type = ngram-simple,ngram-mod\n$/);
  assert.match((await both({ model: "head-9b" })).preset, /spec-type = draft-mtp\n$/);
  assert.match((await both({ model: "drafted-9b" })).preset, /model-draft = .*mtp-Drafted.*\nspec-type = draft-mtp\n$/);
  await both({ model: "bare", cfg: { ubatch: "700", spec: "off" } });

  const less = await both({ limit: "70000 512" }); // smaller batch first, then half the context, twice
  assert.deepStrictEqual(less.tries, ["load c=262144 ub=2048", "load c=262144 ub=512", "load c=131072 ub=512"]);
  assert.strictEqual(less.asked.out, "c=65536 ub=512 gpu=99\n");
  // The line above the chat says how much context the model really got, and `use` tells the harness the same.
  assert.match((await chatBoth(["run", "fit-9b"], ["hi"])).out, /loaded at 64K context.*\n.* @ 64K ctx\n[^]*c=65536 ub=512 gpu=99\n\n❯ $/);
  put(".arcflare/limit", "1 1");
  assert.match((await chatBoth(["run", "fit-9b"], [])).out, /part of the model on the CPU[^]*replies are slower/);
  put(".arcflare/broken", "");
  assert.match((await chatBoth(["run", "fit-9b"], [])).err, /could not load fit-9b: model exited/);
  fs.rmSync(path.join(af, "broken"));
  put(".arcflare/limit", "70000 512");
  const cli = put(`tools/opencode${process.platform === "win32" ? ".cmd" : ""}`, "");
  fs.chmodSync(cli, 0o755);
  const used = await run(process.execPath, [JS, "use", "opencode", "fit-9b", "--no-launch"], { PATH: path.dirname(cli) + path.delimiter + env.PATH });
  assert.match(used.out, / @ 64K ctx/);
  assert.match(fs.readFileSync(/wrote (.*)/.exec(used.out)[1], "utf8"), /"context": 65536/);
  await run(process.execPath, [JS, "stop"]);
  const cpu = await both({ free: 500, limit: "1 1" });
  assert.strictEqual(cpu.asked.out, "c=8192 ub=512 gpu=auto\n");

  // A mixture-of-experts model that is too big for the card is streamed, when that is switched on and llama.cpp can.
  const on = { stream: "on" };
  const moe = (more) => both({ model: "moe-9b", free: 500, cfg: on, ...more });
  assert.ok(!/moe-cache/.test((await moe()).preset));
  put(".arcflare/limit", "1 1");
  assert.match((await chatBoth(["run", "moe-9b"], [])).out, /on the CPU[^]*a newer llama\.cpp can stream it/);
  await run(process.execPath, [JS, "stop"]);
  put(".arcflare/help", "--moe-cache-fit   pick the MoE cache arguments");
  const streamed = await moe();
  assert.strictEqual(streamed.asked.out, "c=16384 ub= gpu=99\n");
  assert.match(streamed.preset, /moe-cache-fit = true/);
  assert.match((await moe({ cfg: { ...on, ubatch: 700 } })).preset, /ub = 700\nb = 2048\njinja = true\nmoe-cache-fit/);
  for (const same of [{ cfg: {} }, { cfg: { stream: "off" } }, { free: 90 * GB }, { model: "fit-9b" }]) assert.ok(!/moe-cache/.test((await moe(same)).preset), JSON.stringify(same));
  const back = await moe({ limit: "1 1" }); // it does not load streamed either: the usual way
  assert.strictEqual(back.tries[0], "load c=16384 ub=");
  assert.strictEqual(back.asked.out, "c=8192 ub=512 gpu=auto\n");
  assert.ok(!/moe-cache/.test(back.preset));
  put(".arcflare/config.json", JSON.stringify({ port, backend: null, ...on }));
  assert.match((await chatBoth(["run", "moe-9b"], [])).out, /could not stream it/);
  fs.rmSync(path.join(af, "limit"));
  assert.match((await chatBoth(["run", "moe-9b"], [])).out, /read from memory or the SSD/);
  await run(process.execPath, [JS, "stop"]);
  fs.rmSync(path.join(af, "help"));

  put(".arcflare/models/Other-9B.basalt", "x"); // another engine's file is not given to llama-server
  assert.match((await same(["run", "other-9b", "q"])).err, /needs another engine: arcflare engine basalt/);
});

test("pull fetches the same files, goes on where it stopped and gives up with the same words", { skip, timeout: 300000 }, async () => {
  const crypto = require("crypto");
  const cache = path.join(home, "pulled");
  const file = (rfilename, n = 5000) => ({ rfilename, body: Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + rfilename.length) % 251)) });
  const repos = {}, asked = [];
  const repo = (id, names, change = {}) => {
    const files = names.map((n) => typeof n === "string" ? file(n) : n);
    repos[id] = { files, info: { sha: "abc123", siblings: files.map((f) => ({ rfilename: f.rfilename, size: f.body.length,
      lfs: { size: f.body.length, sha256: crypto.createHash("sha256").update(f.body).digest("hex") } })), ...change } };
    return repos[id];
  };
  // How it answers a file: "whole" ignores Range, "short" stops halfway.
  let how = "";
  const cdn = http.createServer((req, res) => {
    asked.push(["cdn", req.url, req.headers.authorization, req.headers.range]);
    const [, id, name] = /^\/f\/([^/]+\/[^/]+)\/(.*)$/.exec(decodeURIComponent(req.url));
    const { body } = repos[id].files.find((f) => f.rfilename === name);
    const from = how !== "whole" && Number((/bytes=(\d+)-/.exec(req.headers.range) || [])[1]) || 0;
    if (from >= body.length) { res.statusCode = 416; return res.end(); }
    res.writeHead(from ? 206 : 200, { "Content-Length": body.length - from });
    if (how !== "short") return res.end(body.subarray(from));
    res.write(body.subarray(from, from + 1000), () => setTimeout(() => res.destroy(), 100));
  });
  const hub = http.createServer((req, res) => {
    asked.push(["hub", req.url, req.headers.authorization, req.headers.range, req.headers["user-agent"]]);
    const status = /\/status(\d+)\//.exec(req.url);
    if (status) { res.statusCode = Number(status[1]); return res.end("{}"); }
    const id = !req.url.startsWith("/api/models/loop/") && !req.url.startsWith("/api/models/me/old/") && (/^\/api\/models\/([^/]+\/[^/]+)\/revision\/main\?blobs=true$/.exec(req.url) || [])[1];
    if (id) { res.statusCode = repos[id] ? 200 : 404; return res.end(JSON.stringify(repos[id] ? repos[id].info : {})); }
    const moved = /^\/api\/models\/me\/old(\/.*)$/.exec(req.url); // renamed: the token goes along
    if (moved) { res.writeHead(307, { Location: `/api/models/me/one${moved[1]}` }); return res.end(); }
    if (req.url.startsWith("/api/models/loop/")) { res.writeHead(302, { Location: req.url }); return res.end(); }
    const [, repoId, name] = /^\/([^/]+\/[^/]+)\/resolve\/[^/]+\/(.*)$/.exec(req.url);
    res.writeHead(302, { Location: `http://127.0.0.1:${cdn.address().port}/f/${repoId}/${name}` });
    res.end();
  });
  for (const s of [cdn, hub]) await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${hub.address().port}`;
  const tree = (d = cache) => fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).map(String).sort().filter((f) => fs.statSync(path.join(d, f)).isFile())
    .map((f) => [f, fs.readFileSync(path.join(d, f)).toString("base64")]) : [];
  /** Pulls with both from the same start, and compares what they say, leave behind and ask for. */
  const both = async (args, { before, code = 0, says = true, extra } = {}) => {
    const seen = [];
    for (const [cmd, ...pre] of [[process.execPath, JS], [RUST]]) {
      fs.rmSync(cache, { recursive: true, force: true });
      if (before) before();
      asked.length = 0;
      const said = await run(cmd, [...pre, "pull", ...args], { HF_ENDPOINT: at, LLAMA_CACHE: cache, ...extra });
      assert.strictEqual(said.code, code, said.out + said.err);
      seen.push({ said: says ? said : null, tree: tree(), asked: asked.slice() });
    }
    assert.deepStrictEqual(seen[1], seen[0], args.join(" "));
    return seen[1];
  };
  const part = (id, name, data) => () => { const f = path.join(cache, `models--${id.replace("/", "--")}`, "snapshots/abc123", name + ".part"); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
  try {
    repo("me/eyes", ["README.md", "Eyes-Q8_0.gguf", "think/Eyes-Q4_K_M.gguf", "Eyes-q4_k_m.GGUF", "mmproj-F32.gguf", "mmproj-BF16-4x.gguf", "Eyes.mmproj-f16.gguf"]);
    const eyes = await both(["me/eyes"], { extra: { HF_TOKEN: "hf_x" } });
    assert.deepStrictEqual(eyes.tree.map(([f]) => path.basename(f)).sort(), ["main", "Eyes-q4_k_m.GGUF", "Eyes.mmproj-f16.gguf"].sort());
    assert.deepStrictEqual([...new Set(eyes.asked.map((a) => a[0] + a[2]))], ["hubBearer hf_x", "cdnundefined"]); // the token stays with the hub
    // Without Node.js: it is really the Rust version.
    assert.strictEqual((await run(RUST, ["pull", "me/eyes"], { HF_ENDPOINT: at, LLAMA_CACHE: cache, PATH: "/nonexistent" })).code, 0);
    const again = () => { for (const [f, b] of eyes.tree) { fs.mkdirSync(path.dirname(path.join(cache, f)), { recursive: true }); fs.writeFileSync(path.join(cache, f), Buffer.from(b, "base64")); } };
    assert.match((await both(["me/eyes"], { before: again })).said.out, /already here/);
    await both([" hf.co/me/eyes:q8_0"]);
    await both(["https://huggingface.co/me/eyes:Q8_0"], { extra: { LLAMA_CACHE: "", HOME: cache, USERPROFILE: cache, LOCALAPPDATA: cache, ARCFLARE_HOME: path.join(cache, "af") } }); // the usual folder
    assert.match((await both(["me/eyes:Q5"], { code: 1 })).said.out, /no "Q5" file in this repo; it has: Q8_0, Q4_K_M, q4_k_m/);

    repo("me/parts", ["Big-UD-IQ4_NL_XL.gguf", ...[3, 1, 2].map((n) => `x/Big-UD-IQ4_NL-0000${n}-of-00003.gguf`), "Big-MXFP4_MOE.gguf", "Big-it.gguf", "a b/Odd #1+é-Q2_K.gguf"]);
    assert.match((await both(["me/parts:iq4_nl"])).said.out, /00001-of[^]*00002-of[^]*00003-of/);
    await both(["me/parts:Q2_K"]);
    await both(["me/parts"]); // no Q4_K_M: the first
    await both(["me/parts:no"], { code: 1 });

    repo("me/draft", ["eagle3-oss-BF16.gguf", "eagle3-oss-Q8_0.gguf", "oss-MXFP4.gguf"]); // the draft model is listed first
    assert.match((await both(["me/draft"])).said.out, /oss-MXFP4\.gguf/);
    assert.match((await both(["me/draft:Q8_0"], { code: 1 })).said.out, /it has: MXFP4/);
    await both(["me/draft:eagle3-oss-Q8_0"]);
    repo("me/only", ["mtp-M-Q8_0.gguf"]);
    await both(["me/only"]);

    const { files: [one] } = repo("me/one", [file("One-Q4_K_M.gguf", 700000)]);
    const name = one.rfilename;
    repos["me/old"] = repos["me/one"];
    await both(["me/old"], { extra: { HF_TOKEN: "hf_x" } });
    const went = async (data, opts) => (await both(["me/one"], { before: part("me/one", name, data), ...opts })).asked.filter((a) => a[0] === "cdn").map((a) => a[3]);
    assert.deepStrictEqual(await went(one.body.subarray(0, 300)), ["bytes=300-"]);
    assert.deepStrictEqual(await went(one.body), []);
    assert.deepStrictEqual(await went(Buffer.concat([one.body, one.body])), [undefined]);
    assert.deepStrictEqual(await went(Buffer.alloc(300), { code: 1 }), ["bytes=300-"]); // the wrong start: found at the end, and thrown away
    how = "whole";
    assert.deepStrictEqual(await went(one.body.subarray(0, 300)), ["bytes=300-", undefined]);
    how = "short"; // the words are the system's own, and what came is kept
    const cut = await both(["me/one"], { code: 1, says: false });
    assert.deepStrictEqual(cut.tree.find(([f]) => f.endsWith(".part")), [path.join("models--me--one", "snapshots", "abc123", name + ".part"), one.body.subarray(0, 1000).toString("base64")]);
    how = "";
    // Nothing known of the size or the sum, and a server that cannot go on from there.
    repos["me/one"].info.siblings = [{ rfilename: name }];
    assert.deepStrictEqual(await went(one.body), ["bytes=700000-", undefined]);
    repos["me/one"].info.siblings = [{ rfilename: name, size: 800000 }];
    assert.match((await both(["me/one"], { code: 1 })).said.out, /incomplete download: 700000 of 800000/);

    repo("me/none", ["README.md", "mmproj-F16.gguf"]);
    for (const ref of ["me/none", "me/gone", "a/b/c", "me/", "a b/c", "status401/x", "status403/x", "status500/x", "loop/x"]) await both([ref], { code: 1 });
    for (const bad of ["../../x-Q4_K_M.gguf", "a\\..\\..\\x-Q4_K_M.gguf"]) { repo("me/evil", [bad]); assert.match((await both(["me/evil"], { code: 1 })).said.out, /refusing a file name/); }
    for (const sha of ["..", "a/b"]) { repo("me/evil", ["x-Q4_K_M.gguf"], { sha }); await both(["me/evil"], { code: 1 }); }
    repo("me/x-Abliterated", ["x-Q4_K_M.gguf"]);
    assert.match((await both(["me/x-Abliterated"], { code: 1 })).said.err, /accept-uncensored/);
    await both(["me/x-Abliterated", "--accept-uncensored"]);
    await both(["me/x-Abliterated"], { extra: { ARCFLARE_ACCEPT_UNCENSORED: "1" } });
    await both([], { code: 1 });
    await both(["not-a-repo-at-all"], { code: 1, extra: { ARCFLARE_HUB: "http://127.0.0.1:9" } }); // the Node version looks in the hub
    const off = await run(RUST, ["pull", "me/one"], { HF_ENDPOINT: "http://127.0.0.1:9", LLAMA_CACHE: cache });
    assert.match(off.out, /could not reach 127\.0\.0\.1:9: /);
    assert.strictEqual(off.code, 1);
  } finally { for (const s of [cdn, hub]) { s.closeAllConnections(); s.close(); } }
});

test("every other command, and LM Studio, goes to the Node version", { skip }, async () => {
  assert.match((await same(["--version"])).out, /^arcflare \d/);
  assert.strictEqual((await same(["run", "no such model", "a \"quoted\" question"])).code, 1);
  put(".arcflare/config.json", JSON.stringify({ engine: "lmstudio", lmstudioPort: 9 }));
  assert.match((await same(["ps"])).out, /LM Studio/);
  put(".arcflare/config.json", JSON.stringify({ engine: "strata", port: 9 }));
  assert.match((await same(["serve"])).err, /Strata starts together with a model/);
  if (process.platform !== "win32") {
    const r = await run(RUST, ["--version"], { PATH: "/nonexistent" });
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /still needs Node\.js/);
  }
});
