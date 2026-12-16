// The backend survey must see the llama.cpp builds `arcflare engine install` unpacks.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

test("backend survey finds engines installed by `arcflare engine install`, one folder deep or two", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "af-disc-"));
  process.env.ARCFLARE_HOME = home;
  const make = (rel, files) => {
    const d = path.join(home, "engine", ...rel);
    fs.mkdirSync(d, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(d, f), "");
    return d;
  };
  const linux = make(["b1-linux-cuda-12.8-x64", "llama-b1"], ["llama-server", "llama-server.exe", "libggml-cuda.so"]);
  const windows = make(["b1-win-vulkan-x64"], ["llama-server.exe", "llama-server", "ggml-vulkan.dll"]);
  const found = require("../lib/backend").discover();
  const by = (dir) => found.find((b) => b.dir === dir);
  assert.strictEqual(by(linux)?.kind, "cuda");
  assert.strictEqual(by(windows)?.kind, "vulkan");
  fs.rmSync(home, { recursive: true, force: true });
});
