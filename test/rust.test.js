// The Rust version (rust/) against the Node version: the same files and server must give the same output,
// character for character. Skipped where it is not built: cargo build --release --manifest-path rust/Cargo.toml
const { test } = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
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
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, "local"),
  ARCFLARE_HOME: af, ARCFLARE_NO_UPDATE_CHECK: "1" };
for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];

function run(cmd, args, extra) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: { ...env, ...extra } });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { err += d; });
    p.on("error", reject).on("close", (code) => resolve({ code, out, err }));
    p.stdin.end();
  });
}
/** Runs both and returns what they agree on. `reset` puts back what the first one changed. */
async function same(args, { extra, reset } = {}) {
  const js = await run(process.execPath, [JS, ...args], extra);
  if (reset) reset();
  const rust = await run(RUST, args, extra);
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
    if (health === "chunks") return res.socket.end(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${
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

test("stop ends the server", { skip: skip || (process.platform !== "linux" && "needs a program named llama-server") }, async () => {
  const exe = put("bin/llama-server", fs.readFileSync("/bin/sleep"));
  fs.chmodSync(exe, 0o755);
  const p = spawn(exe, ["20"], { stdio: "ignore" });
  const ended = new Promise((r) => p.on("exit", (_c, signal) => r(signal)));
  put(".arcflare/server.json", JSON.stringify({ pid: p.pid, exe }));
  // Without a PATH: it must not need the kill program.
  assert.match((await run(RUST, ["stop"], { PATH: "/nonexistent" })).out, /stopped/);
  assert.strictEqual(await ended, "SIGTERM");
});

test("every other command, and LM Studio, goes to the Node version", { skip }, async () => {
  assert.match((await same(["--version"])).out, /^arcflare \d/);
  assert.strictEqual((await same(["run", "no such model", "a \"quoted\" question"])).code, 1);
  put(".arcflare/config.json", JSON.stringify({ engine: "lmstudio", lmstudioPort: 9 }));
  assert.match((await same(["ps"])).out, /LM Studio/);
  if (process.platform !== "win32") {
    const r = await run(RUST, ["--version"], { PATH: "/nonexistent" });
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /still needs Node\.js/);
  }
});
