// Gemma 3n/4 and Qwen4 carry a per-layer embedding table that llama.cpp keeps in CPU memory. On a card with its own
// memory it must not count against that memory; everywhere else, and on any doubt, the whole model counts as before.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arcflare-table-"));
process.env.ARCFLARE_HOME = path.join(dir, "home");
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const gguf = require("../lib/gguf");
const models = require("../lib/models");
const backend = require("../lib/backend");
const serve = require("../lib/serve");
const fit = require("../lib/fit");
const team = require("../lib/agent/team");

// The files here hold their headers alone: a whole one is 32 GB, which NTFS would allocate. Their sizes are claimed
// instead, and the code under test learns a size only from stat and fstat.
const sizes = new Map(), opened = new Map();
const { statSync, fstatSync, openSync } = fs;
const claim = (st, file) => { if (st && sizes.has(file)) st.size = sizes.get(file); return st; };
fs.statSync = (file, ...rest) => claim(statSync(file, ...rest), file);
fs.openSync = (file, ...rest) => { const fd = openSync(file, ...rest); opened.set(fd, file); return fd; };
fs.fstatSync = (fd, ...rest) => claim(fstatSync(fd, ...rest), opened.get(fd));

const GB = 1e9;
let device = "NVIDIA GeForce RTX 4090";
backend.survey = () => [{ id: "vulkan:x", kind: "vulkan", ok: true, devices: device ? [{ name: device }] : [] }];

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
const TABLE = "per_layer_token_embd.weight";

/** A GGUF with a real header and tensor list, and the size its weights would give it. `tensors`: [name, bytes]. */
function write(name, tensors, { kv = {}, cut = 0 } = {}) {
  const pairs = Object.entries(kv).map(([k, v]) => Buffer.concat([str(k), ...(typeof v === "string" ? [u32(8), str(v)] : [u32(4), u32(v)])]));
  let offset = 0;
  const infos = tensors.map(([n, bytes]) => {
    const info = Buffer.concat([str(n), u32(1), u64(bytes), u32(24), u64(offset)]); // I8: a byte a value
    offset += Math.ceil(bytes / 32) * 32;
    return info;
  });
  const head = Buffer.concat([Buffer.from("GGUF"), u32(3), u64(tensors.length), u64(pairs.length), ...pairs, ...infos]);
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, head);
  sizes.set(file, Math.ceil(head.length / 32) * 32 + offset - cut);
  return file;
}

// The sizes of unsloth's Qwen4-35B-A3B UD-IQ4_XS: two parts, the table alone in the second.
const KV = { "general.architecture": "qwen4exp", "qwen4exp.context_length": 1048576, "qwen4exp.block_count": 41, "qwen4exp.full_attention_interval": 4,
  "qwen4exp.nextn_predict_layers": 1, "qwen4exp.attention.head_count": 16, "qwen4exp.attention.head_count_kv": 2, "qwen4exp.attention.key_length": 256,
  "qwen4exp.attention.indexer.key_length": 128 };
const TABLE_BYTES = 11520258048, REST = 20505275904, PROJECTOR = 899283200;
write("m/q/Q-35B-IQ4_XS-00001-of-00002.gguf", [["token_embd.weight", 4e8], ["blk.0.weight", REST - 4e8]], { kv: KV });
write("m/q/Q-35B-IQ4_XS-00002-of-00002.gguf", [[TABLE, TABLE_BYTES]]);
fs.writeFileSync(path.join(dir, "m/q/mmproj-F16.gguf"), "");
sizes.set(path.join(dir, "m/q/mmproj-F16.gguf"), PROJECTOR);

const find = () => models.discover({ roots: [path.join(dir, "m")], ollama: false, meta: true }).find((m) => m.id === "q-35b:iq4_xs");

// First: the cache file is read once in a process.
test("metadata cached before the table was read is read again", () => {
  const m = models.discover({ roots: [path.join(dir, "m")], ollama: false }).find((x) => x.id === "q-35b:iq4_xs");
  const key = m.file + ":" + Math.round(m.mtime) + ":" + m.size;
  fs.mkdirSync(process.env.ARCFLARE_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.ARCFLARE_HOME, "metadata.json"), JSON.stringify({ [key]: { arch: "stale" } }));
  assert.strictEqual(find().meta.arch, "qwen4exp");
});

test("the table is measured from the tensor list, in whichever part it is", () => {
  assert.strictEqual(find().meta.cpuTableBytes, TABLE_BYTES);
});

test("one file, the table between other tensors, small tables and no table", () => {
  const of = (tensors, extra) => gguf.readMeta(write("one.gguf", tensors, extra)).__cpu_table_bytes;
  assert.strictEqual(of([["a", 100], [TABLE, 3000000], ["b", 5000]]), 3000000);
  assert.strictEqual(of([["a", 100], [TABLE, 1000]]), 1024); // the last one, with its padding
  assert.strictEqual(of([["token_embd.weight", 5000]]), 0);
  assert.strictEqual(of([[TABLE, 3000000], ["b", 100]], { cut: 200 }), 0, "cut off inside the table");
});

test("a header that cannot be read leaves the whole size", () => {
  const file = write("cut.gguf", [[TABLE, 1000]]);
  fs.truncateSync(file, 40); // inside the tensor list
  sizes.delete(file);
  assert.strictEqual(gguf.readMeta(file).__cpu_table_bytes, undefined);
  assert.strictEqual(serve.gpuBytes({ size: 40, meta: null }, {}), 40);
});

test("on a 24 GB card the table does not count, and the projector does", () => {
  const m = find();
  device = "NVIDIA GeForce RTX 4090";
  assert.strictEqual(serve.gpuBytes(m, {}), m.size - TABLE_BYTES + PROJECTOR);
  const plan = serve.contextChoices(m, 24 * 1024 ** 3);
  assert.deepStrictEqual(plan.best, { ctx: 65536, cacheType: "f16" });
  assert.ok(plan.items[0].disabled, "a million tokens do not fit");
  const f = fit.staticFit(m, 24 * 1024 ** 3);
  assert.strictEqual(f.verdict, "ok");
  assert.strictEqual(f.cpuTableBytes, TABLE_BYTES);
  assert.match(f.note, /10\.7 GB table stays in system memory/);
  assert.strictEqual(team.helperNeed(m), serve.gpuBytes(m, {}) + 2.5 * GB);
});

// llama.cpp's own memory-fit figures for this model. The cache: 400 MiB for each 16K tokens at f16, 850 MiB for each
// 64K at q8_0. The draft head's own context beside it: 160 MiB for each 64K, at f16 either way.
test("Qwen4's index and the draft head's cache are counted", () => {
  const meta = find().meta;
  assert.strictEqual(gguf.kvBytesPerToken(meta, "f16"), (400 * 4 + 160) * 1024 ** 2 / 65536);
  assert.strictEqual(gguf.kvBytesPerToken(meta, "q8_0"), (850 + 160) * 1024 ** 2 / 65536);
});

test("shared memory, no GPU, an unknown device and other engines count the whole model", () => {
  const m = find();
  for (const name of ["Apple M3 Max", "AMD Radeon 890M (RADV STRIX)", "llvmpipe", null]) {
    device = name;
    assert.strictEqual(serve.gpuBytes(m, {}), m.size, String(name));
    assert.strictEqual(fit.staticFit(m, 24 * 1024 ** 3).verdict, "no", String(name));
  }
  device = "NVIDIA GeForce RTX 4090";
  for (const engine of ["lmstudio", "strata", "basalt"]) assert.strictEqual(serve.gpuBytes(m, { engine }), m.size, engine);
});

test("only a name that is certainly a card has memory of its own", () => {
  const names = require("./gpu-names.json"); // the Rust port is tested with the same list
  for (const own of [true, false]) {
    for (const name of names[own ? "card" : "shared"]) {
      assert.strictEqual(backend.hasOwnMemory({ devices: [{ name }] }), own, name);
    }
  }
});
