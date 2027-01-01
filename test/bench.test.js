// The quant benchmark (bench/) is Python, so it can run in a Colab notebook. Its own tests run here too.

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { spawnSync } = require("child_process");

const noPython = process.platform !== "linux" || spawnSync("python3", ["--version"]).status !== 0;

test("benchmark: right answers pass, planted wrong ones fail", { skip: noPython && "needs Linux with python3" }, () => {
  const r = spawnSync("python3", ["-B", path.join(__dirname, "..", "bench", "test_bench.py")], { encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
});
