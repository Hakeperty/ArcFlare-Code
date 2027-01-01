// n-gram speculation in the model preset (lib/serve.js writePresetFor).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.ARCFLARE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "spec-"));
const serve = require("../lib/serve");

const read = () => fs.readFileSync(serve.PRESET, "utf8");

test("n-gram speculation is on by default and written into the model's section", () => {
  assert.strictEqual(serve.specFor({}), true);
  serve.writePresetFor({ id: "m:q6", file: "/x/m.gguf" }, 8192, "f16", 2048, serve.specFor({}));
  assert.match(read(), /\[m:q6\][\s\S]*spec-type = ngram-simple,ngram-mod/);
});

test("a dense model also gets guesses for short repeats; a mixture-of-experts or unread one keeps llama.cpp's minimum", () => {
  const min = (meta, spec = true) => {
    serve.writePresetFor({ id: "m:q6", file: "/x/m.gguf", meta }, 8192, "f16", 2048, spec);
    return (/spec-ngram-mod-n-min = (\d+)/.exec(read()) || [])[1];
  };
  assert.strictEqual(min({ expertCount: null }), "16");
  assert.strictEqual(min({ expertCount: 64 }), undefined);
  assert.strictEqual(min(undefined), undefined);
  assert.strictEqual(min({ expertCount: null, nextnLayers: 1 }), undefined);
  assert.strictEqual(min({ expertCount: null }, false), undefined);
});

test("arcflare spec off leaves it out", () => {
  assert.strictEqual(serve.specFor({ spec: "off" }), false);
  serve.writePresetFor({ id: "m:q6", file: "/x/m.gguf" }, 8192, "f16", 2048, serve.specFor({ spec: "off" }));
  assert.ok(!/spec-type/.test(read()));
});

test("a model with its own MTP draft head keeps draft-mtp", () => {
  serve.writePresetFor({ id: "m:q6", file: "/x/m.gguf", mtp: "/x/mtp.gguf" }, 8192, "f16", 2048, true);
  const t = read();
  assert.match(t, /spec-type = draft-mtp/);
  assert.ok(!/ngram-mod/.test(t));
});

test("a draft head inside the model file turns on draft-mtp without a draft file", () => {
  serve.writePresetFor({ id: "m:q6", file: "/x/m.gguf", meta: { nextnLayers: 1 } }, 8192, "f16", 2048, true);
  const t = read();
  assert.match(t, /spec-type = draft-mtp/);
  assert.ok(!/model-draft|ngram/.test(t));
});

test("a model too big for the GPU gets n-gpu-layers auto, so llama.cpp's --fit can put part of it on the CPU", () => {
  serve.writePresetFor({ id: "m:q6", file: "/x/m.gguf" }, 8192, "f16", 512, true);
  assert.match(read(), /\[m:q6\][\s\S]*n-gpu-layers = 99/);
  serve.writePresetFor({ id: "m:q6", file: "/x/m.gguf" }, 8192, "f16", 512, true, "auto");
  const t = read();
  assert.match(t, /\[\*\][^[]*n-gpu-layers = 99/); // other models keep the global
  assert.match(t, /\[m:q6\][\s\S]*n-gpu-layers = auto/);
});

test("streaming writes moe-cache-fit, and leaves the batch to llama.cpp unless one was chosen; it is off until it is switched on", () => {
  assert.strictEqual(serve.streamFor({}), false);
  assert.strictEqual(serve.streamFor({ stream: "on" }), true);
  const moe = { id: "m:q6", file: "/x/m.gguf", meta: { expertCount: 64 } };
  serve.writePresetFor(moe, 8192, "f16", null, true, 99, true);
  assert.match(read(), /moe-cache-fit = true/);
  assert.ok(!/^u?b = /m.test(read()));
  serve.writePresetFor(moe, 8192, "f16", 512, true, 99, true);
  assert.match(read(), /^ub = 512$/m);
  serve.writePresetFor(moe, 8192, "f16", 512, true);
  assert.ok(!/moe-cache/.test(read()));
  assert.strictEqual(serve.streaming({}, moe), "no");
  assert.strictEqual(serve.streaming({ stream: "on" }, { ...moe, meta: { expertCount: null } }), "no");
});

test("a port held by another program is named with both ways out, also when it does not speak HTTP", async (t) => {
  const net = require("net");
  const exe = path.join(process.env.ARCFLARE_HOME, "llama-server");
  fs.writeFileSync(exe, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const ollama = "HTTP/1.1 200 OK\r\nContent-Length: 17\r\nConnection: close\r\n\r\nOllama is running";
  for (const [answer, who] of [[ollama, "Ollama"], ["SSH-2.0-x\r\n", "another program"]]) {
    const server = net.createServer((s) => { s.on("error", () => {}); s.end(answer); });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    const { port } = server.address();
    await assert.rejects(serve.ensureServer({ port, llamaServer: exe }, { port }), (e) => {
      assert.strictEqual(e.code, "PORT_IN_USE");
      assert.ok(e.message.includes(`port ${port} is already in use by ${who}`), e.message);
      assert.ok(e.message.includes(`"port": ${port + 1}`), e.message);
      return true;
    });
  }
});
