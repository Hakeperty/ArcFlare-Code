// The agent and its context window: counting tokens, and what a request does
// when the conversation no longer fits.

const test = require("node:test");
const assert = require("node:assert");
const http = require("http");
const os = require("os");

const ctxmod = require("../lib/agent/context");
const { Agent } = require("../lib/agent/agent");

/**
 * A stand-in for llama-server. `handler(body, n)` gets each request and returns
 * { content?, call?: [name, args], usage?, status?, error? }.
 */
async function fake(t, handler) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      const r = (await handler(body, bodies.length)) || {};
      if (res.destroyed) return;
      if (r.status) {
        res.writeHead(r.status, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: r.error }));
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const delta = r.call
        ? { tool_calls: [{ index: 0, id: `c${bodies.length}`, function: { name: r.call[0], arguments: JSON.stringify(r.call[1]) } }] }
        : { content: r.content ?? "ok" };
      res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      if (r.usage) res.write(`data: ${JSON.stringify({ choices: [], usage: r.usage })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const events = [];
  const agent = (o = {}) => new Agent({ port: server.address().port, model: "m", cwd: os.tmpdir(), onEvent: (e) => events.push(e), ...o });
  return { bodies, events, agent };
}

/** An earlier conversation of `n` questions, each answered from a tool result of `size` characters. */
function history(n, size, first = "first request") {
  const m = [];
  for (let i = 0; i < n; i++) {
    m.push({ role: "user", content: i ? `question ${i}` : first });
    m.push({ role: "assistant", content: "", tool_calls: [{ id: "h" + i, type: "function", function: { name: "read_file", arguments: `{"path":"f${i}.js"}` } }] });
    m.push({ role: "tool", tool_call_id: "h" + i, content: "x".repeat(size) });
    m.push({ role: "assistant", content: `answer ${i}` });
  }
  return m;
}
const realSize = (body) => ctxmod.totalTokens(body.messages) + ctxmod.estimate(body.tools);

// -------------------------------------------------------------- counting ----

// Real counts from Qwen3's tokenizer (llama-server /tokenize) for the same text.
test("the estimate holds for Chinese, Japanese, emoji and long numbers", () => {
  const cases = [
    ["当对话填满上下文窗口时，旧的内容会被压缩成摘要，这样模型仍然记得你最初的请求以及已经修改过的文件。请先阅读配置文件，然后修复解析器中的错误，最后运行所有测试并报告结果。", 50],
    ["会話がコンテキストウィンドウを埋めると、古い内容は要約されます。まず設定ファイルを読み、次にパーサーのエラーを修正し、最後にすべてのテストを実行して結果を報告してください。", 55],
    ["🎉🚀✅❌🔥😀🧪👩‍💻🏳️‍🌈🇯🇵💾🗂️".repeat(5), 110],
    [Array.from({ length: 1500 }, (_, i) => (i * 7919) % 100000).join(" "), 8826],
  ];
  for (const [text, real] of cases) {
    const n = ctxmod.estimate(text);
    assert.ok(n > real * 0.8 && n < real * 2, `${text.slice(0, 12)}: estimated ${n}, really ${real}`);
  }
});

test("the server's own count corrects the estimate", async (t) => {
  const f = await fake(t, (body) => ({ usage: { prompt_tokens: realSize(body) * 2 } }));
  const agent = f.agent({ nCtx: 32768 });
  agent.loadConversation(history(8, 6000));
  await agent.send("one more");
  assert.deepStrictEqual(f.bodies[0].stream_options, { include_usage: true });
  const u = agent.usage();
  const total = u.system + u.notes + u.skills + u.mcp + u.tools + u.conversation;
  assert.ok(Math.abs(total / (realSize(f.bodies[0]) * 2) - 1) < 0.05, `${total} for ${realSize(f.bodies[0]) * 2} real tokens`);
  assert.ok(!f.events.some((e) => e.type === "compact"));

  // Twice what was thought: the same history is now too much, and is trimmed before it is sent.
  agent.loadConversation(history(12, 6000));
  await agent.send("and again");
  assert.ok(f.events.some((e) => e.type === "compact"));
  assert.ok(realSize(f.bodies[1]) * 2 < 32768 - 4096, "the prompt leaves room for the reply");
});

test("project notes are counted once, not twice", async (t) => {
  const f = await fake(t, () => ({}));
  const agent = f.agent({ nCtx: 32768, projectNotes: "Use tabs. ".repeat(3000) });
  agent.loadConversation(history(5, 8000));
  await agent.send("go");
  assert.ok(realSize(f.bodies[0]) < 32768 - 4096);
  assert.ok(!f.events.some((e) => e.type === "compact"), "it fits, so nothing is trimmed");
});

// ------------------------------------------------------- nothing left to trim ----

const reads = (sizes) => sizes.flatMap((n, i) => [
  { role: "assistant", content: "", tool_calls: [{ id: "r" + i, type: "function", function: { name: "read_file", arguments: `{"path":"big${i}.js"}` } }] },
  { role: "tool", tool_call_id: "r" + i, content: `start ${i} ` + "x".repeat(n) + ` end ${i}` },
]);

test("huge recent tool results are cut when that is the only way to fit, the newest least", () => {
  const m = [{ role: "system", content: "sys" }, { role: "user", content: "compare the files" }, ...reads([20000, 20000, 9000])];
  const r = ctxmod.compact(m, 5000);
  assert.ok(ctxmod.totalTokens(r.messages) <= 5000, `${ctxmod.totalTokens(r.messages)} tokens`);
  assert.strictEqual(r.used, ctxmod.totalTokens(r.messages));
  const kept = r.messages.filter((x) => x.role === "tool").map((x) => x.content);
  assert.strictEqual(kept.length, 3, "every call keeps its result");
  assert.ok(kept[2].length > kept[0].length, "the newest keeps the most");
  for (const [i, text] of kept.entries()) assert.ok(text.startsWith(`start ${i} `) && text.endsWith(` end ${i}`), "both ends stay");
  assert.match(kept[0], /\[\d+ characters cut to fit the context window/);
  assert.ok(r.actions.length > 0);
});

test("a file the model wrote is cut in its call too, and the call stays valid JSON", () => {
  const m = [
    { role: "system", content: "sys" }, { role: "user", content: "write it" },
    { role: "assistant", content: "", tool_calls: [{ id: "w", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "a.js", content: "y\n".repeat(20000) }) } }] },
    { role: "tool", tool_call_id: "w", content: "wrote a.js" },
  ];
  const before = m[2].tool_calls[0].function.arguments;
  const r = ctxmod.compact(m, 3000);
  assert.ok(ctxmod.totalTokens(r.messages) <= 3000);
  const args = JSON.parse(r.messages[2].tool_calls[0].function.arguments);
  assert.strictEqual(args.path, "a.js");
  assert.match(args.content, /characters cut/);
  assert.strictEqual(m[2].tool_calls[0].function.arguments, before, "the caller's messages are not changed");
});

/** Refuses a prompt over `window` the way llama-server does, counting `factor` real tokens per estimated one. */
const strict = (window, factor, reply = {}) => (body) => {
  const n = Math.round(realSize(body) * factor);
  if (n <= window) return { usage: { prompt_tokens: n }, ...reply };
  return { status: 400, error: { code: 400, type: "exceed_context_size_error", n_prompt_tokens: n, n_ctx: window,
    message: `request (${n} tokens) exceeds the available context size (${window} tokens), try increasing it` } };
};

test("a prompt the server refuses as too long is compacted and sent again", async (t) => {
  const f = await fake(t, strict(16384, 2.5));   // text far denser than the estimate thinks
  const agent = f.agent({ nCtx: 16384 });
  agent.loadConversation(history(9, 3000));
  const r = await agent.send("go on");
  assert.strictEqual(r.ok, true, JSON.stringify(f.events.filter((e) => e.type === "error")));
  assert.strictEqual(f.bodies.length, 2);
  assert.ok(f.events.some((e) => e.type === "compact"));
  assert.strictEqual(f.bodies[1].messages.at(-1).content, "go on");
});

test("a server running a smaller window than it was asked for is believed", async (t) => {
  const f = await fake(t, strict(8192, 1));
  const agent = f.agent({ nCtx: 65536 });
  agent.loadConversation(history(20, 3000));
  assert.strictEqual((await agent.send("go on")).ok, true);
  assert.strictEqual(agent.usage().window, 8192);
});

test("a prompt refused twice ends the turn and says why", async (t) => {
  const f = await fake(t, () => strict(10, 1)({ messages: [{ role: "user", content: "x".repeat(999) }], tools: [] }));
  const r = await f.agent({ nCtx: 16384 }).send("hello");
  assert.strictEqual(r.ok, false);
  assert.strictEqual(f.bodies.length, 2, "asked again once, no more");
  assert.match(r.error, /exceeds the available context size/);
});
