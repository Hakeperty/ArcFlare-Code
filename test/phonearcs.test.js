// The phone's Arcs and its ArcProof (lib/hub/ui/phonearcs.js): the instructions and the guide are those of lib/arcs and
// lib/arcproof, nothing private of the hub's is in the app, and a program is told from other requests.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { put, UI, FILES } = require("./_phonearcs-texts");
const arcs = require("../lib/arcs");

const repo = path.join(__dirname, "..");
const win = { window: {} };
vm.runInNewContext(fs.readFileSync(UI, "utf8"), win);
const P = win.window.ArcFlarePhoneArcs;
const plain = (x) => JSON.parse(JSON.stringify(x));
const file = (id) => arcs.fromModelfile(id, fs.readFileSync(path.join(repo, "lib", "arcs", FILES[id] + ".Modelfile"), "utf8"));

test("the instructions and the guide are word for word those of their files", () => {
  const now = fs.readFileSync(UI, "utf8").replaceAll("\r\n", "\n");
  assert.strictEqual(put(now), now, "run: node test/_phonearcs-texts.js");
  for (const a of P.ARCS) assert.strictEqual(a.text, file(a.id).arc.prompt.trim(), a.id);
});

test("each Arc's name and bases are those of its Modelfile, on models of the phone's catalogue with the same licence", () => {
  const java = fs.readFileSync(path.join(repo, "android", "android", "app", "src", "main", "java", "net", "arcflare", "app", "ModelCatalog.java"), "utf8");
  for (const a of P.ARCS) {
    const r = file(a.id);
    assert.deepStrictEqual([r.errors, r.warnings], [[], []]);
    assert.strictEqual(r.arc.name, a.name);
    for (const b of r.arc.bases) {
      const id = b.ref.split("/")[1].split("-GGUF")[0].toLowerCase();
      assert.ok(a.models.includes(id), `${a.id} ${id}`);
      assert.ok(java.includes(`new Model("${id}"`) && java.includes(`https://huggingface.co/${b.ref.split(":")[0]}/resolve/`) && b.license === "Apache-2.0", id);
    }
    // Arc Pocket runs on the largest one too, which its own Modelfile does not name.
    assert.strictEqual(a.models.length, r.arc.bases.length + (a.id === "arc-pocket" ? 1 : 0), a.id);
  }
});

test("no phone Arc promises what a phone cannot do, and they are not in the computer's list", () => {
  for (const a of P.ARCS) {
    assert.doesNotMatch(a.text, /own computer|run the tests|browse|screenshot/, a.id);
    assert.match(a.text, /on the phone itself, with no internet/, a.id);
  }
  assert.strictEqual(arcs.all({ file: "/nonexistent", customDir: "/nonexistent" }).filter((a) => /on a phone\.\n/.test(a.prompt)).length, 0);
});

test("a program is told from other requests, and its language from what the person named", () => {
  const is = (want, ...qs) => qs.forEach((q) => assert.strictEqual(P.programs([].concat(q)), want, String(q)));
  is("arcproof", "Write a program that adds two numbers", "can you make me a function that finds the largest number?", "Schreib mir ein Programm, das zählt", "write it in ArcProof", "I need a small script to count words",
    "write a program to go through a list", "write a basic program that says hello", ["write a program in python", "now in ArcProof please"]);
  is("other", "write a python script", "Write a function in Go", "give me the code for fizzbuzz in C", "in C++ write a function that sorts", ["write a program that counts", "now in JavaScript"]);
  is(null, "What is the capital of France?", "make me a training program", "What is the function of the liver?", "give me a discount code", "write a poem", "is Python a snake?", "");
  assert.strictEqual(P.programs(["hello"], true), "arcproof");
  assert.strictEqual(P.programs(["a python script that prints 1"], true), "other");
  const t0 = Date.now();
  P.programs(["write " + "a ".repeat(50000), "`".repeat(50000)]);
  P.blocks("```\n".repeat(20000));
  assert.ok(Date.now() - t0 < 2000, "no pattern that explodes");
});

test("programs in an answer, their names, and an answer without its thinking", () => {
  assert.deepStrictEqual(plain(P.blocks("a\n```arcproof\nfn main() {}\n```\n```python\nprint(1)\n```\n```\nfn a() -> (r: i32) = 1;\n```\n```\nfn main() { println!(\"x\"); }")), [
    { lang: "arcproof", code: "fn main() {}", arcproof: true }, { lang: "python", code: "print(1)", arcproof: false },
    { lang: "", code: "fn a() -> (r: i32) = 1;", arcproof: true }, { lang: "", code: "fn main() { println!(\"x\"); }", arcproof: false }]);
  assert.strictEqual(P.fileName("fn main() {}"), "program.arcp");
  assert.strictEqual(P.fileName("fn Sum_To(n: u64) {}\nfn main() {}"), "sum-to.arcp");
  assert.deepStrictEqual(plain(P.unthink("<think>\na\n</think>\n\nb")), { text: "b", open: false });
  assert.deepStrictEqual(plain(P.unthink("<think>\na")), { text: "", open: true });
});

test("the guide's examples are proven by the compiler", { skip: fs.existsSync(path.join(os.userInfo().homedir, ".arcflare/arcproof/bin/arcproof")) && process.platform === "linux" ? false : "ArcProof is not installed here" }, async () => {
  const { ArcpCheck } = require("../lib/hub/arcpcheck");
  const c = new ArcpCheck({ find: () => ({ compiler: path.join(os.userInfo().homedir, ".arcflare/arcproof/bin/arcproof"), version: "x" }) });
  const made = P.blocks(P.GUIDE);
  assert.ok(made.length >= 4);
  for (const b of made) { const r = await c.check(b.code); assert.ok(r.proven, b.code + r.text); }
});
