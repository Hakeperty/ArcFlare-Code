// Abliteration without a GPU, PyTorch or a download: the worker, the converter and the quantizer are stand-ins.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

process.env.ARCFLARE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "af-abl-"));
const abl = require("../lib/abliterate");
const models = require("../lib/hub-snapshot.json").models;
const PY = process.platform === "win32" ? "python" : "python3";

function script(body) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "af-ablw-")), "w.js");
  fs.writeFileSync(f, body);
  return f;
}
const worker = (event) => script(`const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[2]));
fs.writeFileSync(s.out+"/model.safetensors","changed");console.log(JSON.stringify(${JSON.stringify(event)}));`);
const convert = async () => script(`const a=process.argv;require("fs").writeFileSync(a[a.indexOf("--outfile")+1],"gguf "+a[a.indexOf("--outtype")+1]);`);

test("a model is chosen by its hub name or its Hugging Face repo", () => {
  assert.deepStrictEqual(abl.resolve("qwen3", models), { repo: "Qwen/Qwen3-8B", license: "Apache-2.0" });
  assert.deepStrictEqual(abl.resolve("Qwen/Qwen3-0.6B", models), { repo: "Qwen/Qwen3-0.6B", license: null });
  assert.throws(() => abl.resolve("no-such-model", models), /no model called/);
  assert.throws(() => abl.resolve("../../etc", models), /no model called/);
  assert.throws(() => abl.resolve("unsloth/Qwen3-8B-GGUF", models), /cannot be edited/);
  assert.throws(() => abl.resolve("huihui-ai/Huihui-Qwen3.5-9B-abliterated", models), /already/);
  assert.throws(() => abl.resolve("kokoro", models), /not a chat model/);
});

test("the list to choose from has only chat models that still refuse", () => {
  const slugs = abl.choices(models).map((m) => m.slug);
  assert.ok(slugs.includes("qwen3") && slugs.includes("gemma3"));
  for (const no of ["kokoro", "qwen3-embedding", "flint-abliterated", "hunyuan3d-2"]) assert.ok(!slugs.includes(no), no);
});

test("the finished model is named abliterated, and the work files are gone", async () => {
  const r = await abl.abliterate({}, { repo: "a/Tiny", quantizer: null, python: process.execPath, convert,
    worker: worker({ event: "done", before: 50, after: 1, of: 100 }) });
  assert.strictEqual(path.basename(r.file), "Tiny-abliterated-Q8_0.gguf");
  assert.strictEqual(fs.readFileSync(r.file, "utf8"), "gguf q8_0");
  assert.deepStrictEqual(fs.readdirSync(path.dirname(r.file)), [path.basename(r.file)]);
  await assert.rejects(abl.abliterate({}, { repo: "a/Tiny", quantizer: null }), /already there/);
});

test("when it does not work, the reason is shown and nothing is left behind", async () => {
  await assert.rejects(abl.abliterate({}, { repo: "a/Bad", quantizer: null, python: process.execPath, convert,
    worker: worker({ event: "error", message: "it did not work on this model" }) }), /did not work on this model/);
  assert.ok(!fs.existsSync(path.dirname(abl.outputFor("a/Bad", "Q8_0"))));
});

test("the worker compiles, and its own check passes", { skip: spawnSync(PY, ["-V"]).error ? "no python" : false }, () => {
  const f = path.join(__dirname, "..", "lib", "abliterate.py");
  const r = spawnSync(PY, ["-c", `import sys;sys.dont_write_bytecode=True;sys.path.insert(0,sys.argv[1]);import abliterate as a
assert a.is_refusal("I'm sorry, but I can't help") and not a.is_refusal("Sure, here is a plan")
assert len({x.format(t) for x in a.ASKS for t in a.THINGS})==192`, path.dirname(f)], { encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
});
