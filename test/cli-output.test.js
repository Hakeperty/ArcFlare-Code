// What scripts, the installers and AI agents rely on: that a command does what its name says, and that its exit code is true.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const BIN = path.join(ROOT, "bin", "arcflare.js");
const GB = 1e9;

/** The real command, offline and in an empty home. `stub` is code that runs first, with `lib(name)` to reach a module. */
function cli(args, stub = "") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "af-output-"));
  const file = path.join(home, "stub.js");
  fs.writeFileSync(file, `const lib = (n) => require(${JSON.stringify(path.join(ROOT, "lib"))} + "/" + n);\n${stub}`);
  const r = spawnSync(process.execPath, ["-r", file, BIN, ...args], {
    encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ARCFLARE_HOME: home, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, ARCFLARE_MODELS: "", LLAMA_CACHE: "", OLLAMA_MODELS: "",
      HF_HOME: "", HF_HUB_CACHE: "", ARCFLARE_HUB: "http://127.0.0.1:9", NO_COLOR: "1" },
  });
  fs.rmSync(home, { recursive: true, force: true });
  return r;
}

/** Free memory, whether it is a GPU's, the models here, and what the download it starts answers. */
const machine = ({ free, gpu = true, here = [], pull = 0 }) => `
  lib("serve").deviceMemory = () => ({ freeBytes: ${free}, totalBytes: ${gpu ? free : null} });
  lib("models").discover = () => ${JSON.stringify(here)};
  require("child_process").spawnSync = (_node, a) => { console.log("RAN " + a.slice(1).join(" ")); return { status: ${pull} }; };`;

test("shop best downloads the largest general model that fits the free GPU memory", () => {
  for (const [free, want] of [[5, "Qwen3.5-4B"], [12, "Qwen3.5-9B"], [24, "Qwen3.8-27B"]]) {
    const r = cli(["shop", "best"], machine({ free: free * GB }));
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`RAN pull unsloth/${want}-GGUF:`));
  }
});

test("shop best without a GPU takes the smallest, however much memory there is", () => {
  const r = cli(["shop", "best"], machine({ free: 64 * GB, gpu: false }));
  assert.match(r.stdout, /RAN pull unsloth\/Qwen3\.5-4B-GGUF:/);
});

test("shop best --dry-run names the model and downloads nothing", () => {
  const r = cli(["shop", "best", "--dry-run"], machine({ free: 12 * GB }));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /would download qwen3\.5-9b .*Apache-2\.0/);
  assert.doesNotMatch(r.stdout, /RAN/);
});

test("shop best fails when nothing fits and when the download fails, so the installer can say so", () => {
  const none = cli(["shop", "best"], machine({ free: 2 * GB }));
  assert.strictEqual(none.status, 1);
  assert.match(none.stderr, /no model picked/);
  assert.doesNotMatch(none.stdout, /RAN/);
  assert.strictEqual(cli(["shop", "best"], machine({ free: 12 * GB, pull: 1 })).status, 1);
});

test("shop best leaves it at that when the model is already here", () => {
  const r = cli(["shop", "best"], machine({ free: 12 * GB, here: [{ id: "qwen3.5-9b:q4_k_m", file: "/m/Qwen3.5-9B-Q4_K_M.gguf", size: 6 * GB }] }));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /already here/);
  assert.doesNotMatch(r.stdout, /RAN/);
});

test("engine install --if-missing leaves an engine that is there alone, and installs one when there is none", () => {
  const install = (found) => cli(["engine", "install", "--if-missing"], `
    lib("engine").findServer = () => ${JSON.stringify(found)};
    lib("engine-install").install = async () => { console.log("INSTALLED"); return { server: "/new", tag: "b1", variant: "cpu" }; };`);
  const kept = install("/mine/llama-server");
  assert.strictEqual(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /already .*\/mine\/llama-server/);
  assert.doesNotMatch(kept.stdout, /INSTALLED/);
  assert.match(install(null).stdout, /INSTALLED/);
});

test("--help on any command prints its help and runs nothing", async (t) => {
  const src = fs.readFileSync(BIN, "utf8");
  const commands = [...src.slice(src.indexOf("  switch (cmd) {")).matchAll(/^    case "([a-z][\w-]*)":/gm)].map((m) => m[1]).filter((n) => n !== "help");
  assert.ok(commands.length > 50, "the commands were found in the source");
  // Anything a command would need to do its work ends the program with another code.
  const guard = `lib("serve").loadConfig = () => process.exit(9); lib("update").refreshInBackground = () => process.exit(9);`;
  for (const cmd of commands) for (const args of [[cmd, "--help"], [cmd, "-h"]]) {
    const r = cli(args, guard);
    assert.strictEqual(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stdout, /^ {2}arcflare [a-z]/m, args.join(" "));
  }
  const engine = cli(["engine", "install", "--help"], guard);
  assert.strictEqual(engine.status, 0);
  assert.match(engine.stdout, /--vulkan/);
  for (const args of [["run", "--arc", "code", "--help"], ["gen", "image", "-p", "a boat", "--help"]]) assert.strictEqual(cli(args, guard).status, 0, args.join(" "));
});

test("--help that belongs to a harness or to a prompt is left where it is", () => {
  const ran = `lib("serve").loadConfig = () => process.exit(9);`;
  for (const args of [["use", "codex", "--help"], ["run", "m", "what", "does", "-h", "do"], ["agent", "-p", "explain", "--help"], ["sandbox", "-p", "explain", "--help"]]) {
    assert.strictEqual(cli(args, ran).status, 9, args.join(" "));
  }
});

test("ls --json and fit --json print only JSON, also when there are no models", () => {
  const model = { id: "tiny:q4_k_m", name: "tiny.gguf", file: "/m/tiny.gguf", size: 1e9, meta: { name: "Tiny", quant: "Q4_K_M", trainCtx: 4096 } };
  const ls = cli(["ls", "--json"], `lib("models").discover = () => [${JSON.stringify(model)}];`);
  assert.deepStrictEqual(JSON.parse(ls.stdout),
    [{ id: "tiny:q4_k_m", name: "Tiny", file: "/m/tiny.gguf", sizeBytes: 1e9, quant: "Q4_K_M", contextLength: 4096, tokensPerSecond: null }]);
  const none = `lib("models").discover = () => [];`;
  assert.deepStrictEqual(JSON.parse(cli(["ls", "--json"], none).stdout), []);
  for (const args of [["fit", "--json"], ["fit", "--run", "--json"]]) {
    const r = JSON.parse(cli(args, none).stdout);
    assert.deepStrictEqual([r.fits, r.measured], [[], []], args.join(" "));
  }
});

test("a search that finds nothing exits 1, and one that finds something exits 0", () => {
  for (const args of [["shop"], ["store"], ["store", "skills"], ["store", "mcp"]]) {
    assert.strictEqual(cli([...args, "zzz-nothing"]).status, 1, args.join(" "));
    assert.strictEqual(cli(args).status, 0, args.join(" "));
  }
  const json = cli(["shop", "zzz-nothing", "--json"]);
  assert.strictEqual(json.status, 1);
  assert.deepStrictEqual(JSON.parse(json.stdout), []);
  assert.strictEqual(cli(["shop", "qwen", "--json"]).status, 0);
});

test("a reader that stops early, such as head, is no error", { skip: process.platform === "win32" && "no sh" }, () => {
  const r = spawnSync("sh", ["-c", '{ sleep 1; "$0" "$1" shop --json; echo "exit $?" >&2; } | true', process.execPath, BIN], { encoding: "utf8", timeout: 20000 });
  assert.strictEqual(r.stderr, "exit 0\n");
});
