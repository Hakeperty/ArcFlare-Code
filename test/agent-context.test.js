// The agent and its context window: counting tokens, and what a request does
// when the conversation no longer fits.

const test = require("node:test");
const assert = require("node:assert");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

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

// ------------------------------------------------------------- summaries ----

test("a long paste in the first request is shortened, not the work after it", () => {
  const m = [{ role: "system", content: "sys" }, ...history(8, 300, "find the crash in this log:\n" + "z".repeat(30000) + "\nit is at the end")];
  const r = ctxmod.compact(m, 6000);
  assert.strictEqual(r.messages.length, m.length, "no turn was dropped");
  assert.match(r.messages[1].content, /^find the crash[\s\S]*characters cut[\s\S]*it is at the end$/);
});

const isSummary = (body) => !!body.max_tokens;
/** user, assistant, user...: tool calls and their results sit inside the assistant's side. */
function assertOrder(messages) {
  let prev = "assistant";
  for (const [i, m] of messages.slice(1).entries()) {
    if (m.role === "user") assert.notStrictEqual(prev, "user", `two user messages in a row at ${i + 1}`);
    if (m.role === "assistant") assert.ok(prev === "user" || prev === "tool", `assistant after ${prev} at ${i + 1}`);
    if (m.role === "tool") assert.ok(prev === "assistant" || prev === "tool", `a tool result after ${prev} at ${i + 1}`);
    prev = m.role;
  }
}

test("the first request and the current one survive any compaction", () => {
  const m = [{ role: "system", content: "sys" }, ...history(10, 1500, "add a --json flag"),
    { role: "user", content: "the current task" }, ...reads(Array(8).fill(1500))];
  for (const budget of [600, 1500, 3000]) {
    const r = ctxmod.compact(m, budget);
    const asked = r.messages.filter((x) => x.role === "user").map((x) => x.content);
    assert.ok(asked[0].startsWith("add a --json flag"), `first request lost at ${budget}`);
    assert.ok(asked.includes("the current task"), `current request lost at ${budget}`);
    assertOrder(r.messages);
  }
});

test("dropped turns are replaced by a summary the model writes", async (t) => {
  const f = await fake(t, (body) => isSummary(body) ? { content: "Task: the json flag. Files: list.js changed." } : {});
  const agent = f.agent({ nCtx: 12288 });
  agent.loadConversation(history(90, 400, "add a --json flag"));
  assert.strictEqual((await agent.send("next one")).ok, true);

  assert.strictEqual(f.bodies.length, 2);
  const [ask, step] = f.bodies;
  assert.ok(isSummary(ask));
  assert.deepStrictEqual(ask.chat_template_kwargs, { enable_thinking: false });
  assert.deepStrictEqual(ask.tools, step.tools, "the same tools, so the cached prefix is used");
  assert.strictEqual(ask.messages[1].content, "add a --json flag", "asked after the conversation as the server has it");
  assertOrder(ask.messages);

  const first = step.messages[1].content;
  assert.ok(first.startsWith("add a --json flag\n\n"));
  assert.match(first, /Files: list\.js changed\./);
  assert.strictEqual(step.messages.at(-1).content, "next one");
  assertOrder(step.messages);
  assert.ok(realSize(step) < 12288 - 4096);
  const types = f.events.map((e) => e.type).filter((x) => /compact/.test(x));
  assert.deepStrictEqual(types, ["compacting", "compact"]);
  assert.ok(!f.events.some((e) => e.type === "content" && /Files: list/.test(e.text)), "the summary is not shown as an answer");
});

test("a second compaction replaces the summary instead of adding another", async (t) => {
  let n = 0;
  const f = await fake(t, (body) => isSummary(body) ? { content: `summary number ${++n}` } : {});
  const agent = f.agent({ nCtx: 12288 });
  agent.loadConversation(history(90, 400, "add a --json flag"));
  await agent.send("one");
  agent.messages.push(...history(25, 200, "more"));
  await agent.send("two");
  assert.strictEqual(n, 2);
  assert.match(f.bodies[2].messages[1].content, /summary number 1/, "the model sees the earlier summary");
  assert.match(f.bodies[2].messages.at(-1).content, /earlier summary/);
  const first = agent.messages[1].content;
  assert.ok(first.startsWith("add a --json flag"));
  assert.match(first, /summary number 2/);
  assert.doesNotMatch(first, /summary number 1/);
});

test("when the model cannot write a summary, a plain one says what was asked and changed", async (t) => {
  for (const broken of [{ status: 500, error: { message: "out of memory" } }, { content: "" }]) {
    const f = await fake(t, (body) => isSummary(body) ? broken : {});
    const agent = f.agent({ nCtx: 12288 });
    const h = history(90, 400, "add a --json flag");
    h[1].tool_calls[0].function = { name: "edit_file", arguments: '{"path":"lib/list.js","old_string":"a","new_string":"b"}' };
    h[5].tool_calls[0].function = { name: "bash", arguments: '{"command":"npm test"}' };
    agent.loadConversation(h);
    assert.strictEqual((await agent.send("next one")).ok, true);
    const first = agent.messages[1].content;
    assert.match(first, /lib\/list\.js/);
    assert.match(first, /npm test/);
    assert.match(first, /The user also asked: question \d+/, "what else the user asked");
    assert.ok(ctxmod.estimate(first) < 1000, "bounded");
    assertOrder(agent.messages);
  }
});

test("Ctrl+C while the summary is written stops the turn and leaves a sound conversation", async (t) => {
  let agent;
  const f = await fake(t, async (body) => {
    if (!isSummary(body)) return {};
    agent.abort();
    await new Promise((r) => setTimeout(r, 50));
    return {};
  });
  agent = f.agent({ nCtx: 12288 });
  agent.loadConversation(history(90, 400, "add a --json flag"));
  const r = await agent.send("next one");
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(f.bodies.length, 1, "nothing more is asked");
  assert.ok(agent.messages[1].content.startsWith("add a --json flag"));
  assert.strictEqual(agent.messages.at(-2).content, "next one");
  assertOrder(agent.messages);
});

test("a prompt too big to be read again gets the plain summary without a failed request", async (t) => {
  const f = await fake(t, strict(8192, 1));
  const agent = f.agent({ nCtx: 8192 });
  agent.loadConversation(history(300, 400, "add a --json flag"));   // resumed from a much larger window
  assert.strictEqual((await agent.send("next one")).ok, true);
  assert.strictEqual(f.bodies.length, 1);
  assert.match(agent.messages[1].content, /^add a --json flag\n\n\[/);
});

// llama-server answers half an emoji with a JSON parse error, and since the text stays in the conversation, so does
// every request after it.
test("text cut through the middle of an emoji is sent as valid text", async (t) => {
  let raw = "";
  const server = http.createServer((req, res) => {
    req.setEncoding("utf8").on("data", (d) => (raw += d)).on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const agent = new Agent({ port: server.address().port, model: "m", cwd: os.tmpdir() });
  await agent.send("a tool wrote 🎉".slice(0, -1) + ", this is whole: 🎉 and this is code: \\ud83c");
  assert.doesNotMatch(raw.replace(/\\\\/g, ""), /\\ud[89a-f]/i, "no half of a pair is left");
  assert.strictEqual(JSON.parse(raw).messages.at(-1).content, "a tool wrote \ufffd, this is whole: 🎉 and this is code: \\ud83c");
});

test("/compact makes room before the window is full, and tells the model what to keep", async (t) => {
  const f = await fake(t, (body) => isSummary(body) ? { content: "Task: the json flag." } : {});
  const agent = f.agent({ nCtx: 65536 });
  agent.loadConversation(history(2, 100));
  assert.strictEqual(await agent.compactNow(), false, "nothing old enough yet");
  assert.strictEqual(f.bodies.length, 0);

  agent.loadConversation(history(40, 200, "add a --json flag"));
  const before = ctxmod.totalTokens(agent.messages);
  assert.strictEqual(await agent.compactNow("the port number"), true);
  assert.ok(ctxmod.totalTokens(agent.messages) < before * 0.7);
  assert.match(f.bodies[0].messages.at(-1).content, /kept in particular: the port number/);
  assert.match(agent.messages[1].content, /^add a --json flag[\s\S]*Task: the json flag\./);
  assertOrder(agent.messages);
  assert.strictEqual(agent.busy, false);
  assert.strictEqual((await agent.send("go on")).ok, true);
});

test("a file read again after its result was compacted away is given in full", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-ctx-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "small.txt"), "the port is 4242\n");
  fs.writeFileSync(path.join(dir, "big.txt"), Array.from({ length: 400 }, (_, i) => `line ${i} ${"y".repeat(40)}`).join("\n"));
  const small = { call: ["read_file", { path: "small.txt" }] };
  const big = (offset) => ({ call: ["read_file", { path: "big.txt", offset, limit: 150 }] });
  const steps = [small, small, big(1), big(100), big(200), big(250), small];
  let i = 0;
  const f = await fake(t, (body) => (isSummary(body) ? { content: "read some files" } : steps[i++] || {}));
  const agent = f.agent({ nCtx: 12288, cwd: dir });
  assert.strictEqual((await agent.send("find the port")).ok, true);
  assert.ok(f.events.some((e) => e.type === "compact"), "the session was long enough to compact");
  assert.match(agent.messages.filter((m) => m.role === "tool").at(-1).content, /4242/);
});
