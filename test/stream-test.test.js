// scripts/stream-test.js, as far as it goes without a graphics card.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("without a model that is here it says so, and leaves the running server alone", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "stream-"));
  const run = path.join(home, "server.json");
  fs.writeFileSync(run, JSON.stringify({ pid: 999999999, port: 1 }));
  const env = { ...process.env, ARCFLARE_HOME: home, HOME: home, USERPROFILE: home };
  for (const [args, says] of [[[], /^usage: /], [["nothing"], /no model here matches nothing/]]) {
    const r = spawnSync(process.execPath, [path.join(__dirname, "..", "scripts", "stream-test.js"), ...args], { env, encoding: "utf8" });
    assert.match(r.stderr, says);
    assert.strictEqual(r.status, 1);
    assert.ok(fs.existsSync(run), "it stopped the server");
  }
  fs.rmSync(home, { recursive: true, force: true });
});
