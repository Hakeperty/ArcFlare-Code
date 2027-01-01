"use strict";
// A model server that something else started has its own context: that is what the agent and the chat have to work with.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "af-ctx-"));
process.env.ARCFLARE_HOME = home;
const serve = require("../lib/serve");
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

async function prepared(nCtx) {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/props") && !nCtx) { res.statusCode = 404; return res.end("{}"); }
    res.end(JSON.stringify(req.url.startsWith("/props") ? { default_generation_settings: { n_ctx: nCtx } }
      : req.url === "/health" ? { status: "ok" } : { data: [] }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const seen = [];
  try {
    const model = { id: "m:q4_k_m", file: path.join(home, "m.gguf"), size: 1, meta: {} };
    const r = await serve.prepareModel({ port: server.address().port, llamaServer: process.execPath }, model, 16384, "f16",
      { onProgress: (p) => p.stage === "loaded" && seen.push(p) });
    return { ...r, loaded: seen[0] };
  } finally { server.closeAllConnections(); server.close(); }
}

test("the context is what the running server reports, not what was planned", async () => {
  const bigger = await prepared(65536);
  assert.deepStrictEqual([bigger.ctx, bigger.loaded.ctx, bigger.loaded.reducedFrom], [65536, 65536, null]);
  const smaller = await prepared(8192);
  assert.deepStrictEqual([smaller.ctx, smaller.loaded.reducedFrom], [8192, 16384]);
});

test("a server that does not say keeps the planned context", async () => {
  assert.strictEqual((await prepared(0)).ctx, 16384);
});
