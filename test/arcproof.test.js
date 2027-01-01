// ArcProof, ArcFlare's own language: which models are told to write in it, how strongly, and when nothing is said.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "af-arcproof-"));
process.env.ARCFLARE_HOME = HOME; // before the modules read it
const arcproof = require("../lib/arcproof");
const arcs = require("../lib/arcs");
const skills = require("../lib/agent/skills");
const { Agent } = require("../lib/agent/agent");
const { ChatManager } = require("../lib/hub/chat");
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const dir = path.join(HOME, "arcproof");
const compiler = path.join(dir, "bin", process.platform === "win32" ? "arcproof.exe" : "arcproof");
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
function install() {
  put(compiler, "x");
  put(path.join(dir, "guide.md"), "GUIDE: every loop has invariants.\n");
  put(path.join(dir, "skills", "arcproof", "SKILL.md"), "---\nname: arcproof\ndescription: Write ArcProof\n---\nTHE WHOLE SKILL\n");
  skills.setEnabled("arcproof", true, HOME);
}
const none = { file: path.join(HOME, "none.dat"), customDir: path.join(HOME, "none") };
const code = () => arcs.find("arc-code", none);
const agent = (o = {}) => new Agent({ port: 1, model: "m", cwd: HOME, skills: skills.discover(HOME), ...o });

test("without the compiler, or without its guide, no model hears of ArcProof", () => {
  fs.rmSync(dir, { recursive: true, force: true });
  const quiet = () => {
    assert.strictEqual(arcproof.active(), null);
    assert.strictEqual(arcproof.forChat(), "");
    for (const surface of ["chat", "agent"]) assert.doesNotMatch(arcs.compose(code(), { surface }), /ArcProof/);
    assert.doesNotMatch(agent().system, /ArcProof first/);
  };
  quiet();
  put(compiler, "x");
  quiet();
});

test("an Arc has the strong rule and the whole guide in its instructions", () => {
  install();
  for (const surface of ["chat", "agent"]) {
    const text = arcs.compose(code(), { surface, extra: "Answer in Swedish." });
    assert.match(text, /it is the language you write new programs in/);
    assert.match(text, /GUIDE: every loop has invariants/);
    assert.ok(text.includes(`${compiler} check <file>`) && !text.includes("{compiler}"), "it names the compiler");
    assert.ok(text.startsWith("You are Arc Code"), "who it is still comes first");
    assert.ok(text.endsWith("Answer in Swedish."), "what the user added still comes last");
  }
  // The agent does not say it a second time.
  const sys = agent({ systemPrompt: arcs.compose(code(), { surface: "agent" }) }).system;
  assert.strictEqual(sys.split("## ArcProof first").length, 2);
  // An answer with a fixed form is never a program, and the user's own Arc says what the user wrote.
  assert.doesNotMatch(arcs.compose(code(), { surface: "chat", code: false }), /ArcProof/);
  assert.strictEqual(arcs.compose({ custom: true, name: "P", prompt: "You are Pirate." }), "You are Pirate.");
});

test("another model gets the short rule in the agent, and loads the guide when it needs it", async () => {
  install();
  const a = agent();
  assert.match(a.system, /## ArcProof first/);
  assert.match(a.system, /call skill_load with "arcproof"/);
  assert.doesNotMatch(a.system, /GUIDE/);
  assert.match(await a.execute("skill_load", { name: "arcproof" }), /THE WHOLE SKILL/);
  assert.ok(a.usage().system > agent({ skills: [] }).usage().system, "/context counts it");
  // An agent that cannot run the compiler (Team mode's helpers) is not told.
  assert.doesNotMatch(agent({ toolNames: ["read_file", "grep"] }).system, /ArcProof first/);
});

test("in a chat the guide comes along, but not for a model with a small context", () => {
  install();
  assert.match(arcproof.forChat({ nCtx: 32768 }), /not checked yet[\s\S]*GUIDE/);
  assert.match(arcproof.forChat(), /GUIDE/);
  assert.strictEqual(arcproof.forChat({ nCtx: 8192 }), "");
  assert.doesNotMatch(arcs.compose(code(), { surface: "chat", nCtx: 8192 }), /ArcProof/);
  // An agent can load it on demand, so it still hears of it.
  const small = arcs.compose(code(), { surface: "agent", nCtx: 8192 });
  assert.match(small, /ArcProof first/);
  assert.doesNotMatch(small, /GUIDE/);
});

test("switching the skill off switches all of it off", () => {
  install();
  assert.ok(skills.toggle("arcproof", false, HOME, HOME));
  assert.strictEqual(arcproof.forChat(), "");
  assert.doesNotMatch(arcs.compose(code(), { surface: "agent" }), /ArcProof/);
  assert.doesNotMatch(agent().system, /ArcProof/);
  assert.ok(skills.toggle("arcproof", true, HOME, HOME), "it can be found again to switch it on");
  assert.match(arcproof.forChat(), /GUIDE/);
});

test("a chat from the phone hears of it after the chat's own instructions", () => {
  install();
  const system = ChatManager.prototype._system;
  const plain = { arc: () => null };
  assert.match(system.call(plain, { system: "Be brief." }, 32768), /^Be brief\.\n\n## ArcProof[\s\S]*GUIDE/);
  assert.strictEqual(system.call(plain, { system: "Be brief." }, 4096), "Be brief.");
  assert.match(system.call({ arc: code }, {}, 32768), /it is the language you write new programs in[\s\S]*GUIDE/);
});

test("with the ArcProof adapter a model gets a few lines and no guide, decided in one place", () => {
  install();
  assert.deepStrictEqual(arcproof.plan({ arc: true, surface: "chat", adapter: true }), { rule: "adapter-chat", guide: false });
  assert.deepStrictEqual(arcproof.plan({ arc: true, surface: "agent", adapter: true }), { rule: "adapter-agent", guide: false });
  assert.deepStrictEqual(arcproof.plan({ arc: true, surface: "chat", nCtx: 32768 }), { rule: "arc-chat", guide: true });
  assert.strictEqual(arcproof.plan({ surface: "chat", nCtx: 8192 }), null);
  for (const surface of ["chat", "agent"]) {
    const text = arcs.compose(code(), { surface, adapter: true });
    assert.match(text, /## ArcProof first/);
    assert.doesNotMatch(text, /GUIDE/);
    assert.ok(text.includes(`${compiler} check <file>`));
    assert.ok(text.length < arcs.compose(code(), { surface }).length);
  }
  // A small context does not take the rule away from an adapter, which needs no room for the guide.
  assert.match(arcs.compose(code(), { surface: "chat", nCtx: 4096, adapter: true }), /ArcProof first/);
  assert.match(arcproof.forChat({ adapter: true }), /not checked yet/);
  // The guide never comes in another way: not as the skill in the agent, and not in a harness.
  const a = agent({ adapter: true });
  assert.match(a.system, /## ArcProof first/);
  assert.doesNotMatch(a.system, /skill_load with "arcproof"|- arcproof:/);
  assert.match(agent().system, /- arcproof:/);
  assert.doesNotMatch(arcproof.forHarness({ adapter: true }), /GUIDE|skill_load/);
  assert.match(arcproof.forChat({ adapter: true, message: "Write a Python script" }), /not for this request/);
  // Without the compiler the adapter changes nothing: nothing is said.
  fs.rmSync(dir, { recursive: true, force: true });
  assert.strictEqual(arcproof.forChat({ adapter: true }), "");
});

test("another program's agent gets the harness rule and the guide, with the compiler's and the skill's paths", () => {
  install();
  const text = arcproof.forHarness();
  assert.match(text, /## ArcProof first[\s\S]*GUIDE/);
  assert.ok(text.includes(`${compiler} check <file>`) && text.includes(path.join(dir, "skills", "arcproof", "SKILL.md")));
  assert.doesNotMatch(text, /skill_load|\{compiler\}|\{skill\}/);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.strictEqual(arcproof.forHarness(), "");
});

test("Team mode's advisor hears in one line that new programs are written in ArcProof", async () => {
  install();
  const T = require("../lib/agent/team");
  const m = (id) => ({ id, sizeBytes: 1e9 });
  let system = "";
  const team = new T.Team({ helper: { use: async () => 1, release() {} }, swarm: m("s"), advisor: m("a"), cwd: HOME,
    chat: async (port, body) => { system = body.messages[0].content; return { content: "1. plan" }; } });
  await team.beforeTurn("write a tool that counts words", []);
  assert.match(system, /^You are the advisor[\s\S]*New programs are written in ArcProof/);
  assert.ok(arcproof.forAdvisor().length < 300, "one line");
  fs.rmSync(dir, { recursive: true, force: true });
  await team.beforeTurn("write a tool that counts words", []);
  assert.doesNotMatch(system, /ArcProof/);
});

test("ArcFlare's MCP server offers a prompt \"arcproof\" that the person picks, only while the compiler is here", async () => {
  const { createServer } = require("../lib/mcp/tools");
  const call = (s, method, params) => s.handle({ jsonrpc: "2.0", id: 1, method, params });
  fs.rmSync(dir, { recursive: true, force: true });
  const s = createServer({});
  assert.ok((await call(s, "initialize", { protocolVersion: "2025-06-18" })).result.capabilities.prompts);
  assert.deepStrictEqual((await call(s, "prompts/list")).result.prompts, []);
  assert.ok((await call(s, "prompts/get", { name: "arcproof" })).error);
  install();
  const listed = (await call(s, "prompts/list")).result.prompts;
  assert.deepStrictEqual(listed.map((p) => p.name), ["arcproof"]);
  const got = (await call(s, "prompts/get", { name: "arcproof", arguments: { task: "count the words in a file" } })).result;
  assert.match(got.messages[0].content.text, /## ArcProof first[\s\S]*GUIDE[\s\S]*The task: count the words in a file$/);
  assert.strictEqual(got.messages[0].role, "user");
  // The instructions every client reads at connect time stay as they were: nothing is pushed on another program.
  assert.doesNotMatch((await call(s, "initialize", {})).result.instructions, /ArcProof/);
  // The single-purpose servers (desktop, web, browser) have no prompts.
  assert.deepStrictEqual((await call(createServer({ preset: "web" }), "prompts/list")).result.prompts, []);
});

test("without the compiler, the first request for a new program brings one line on how to get it, once", () => {
  fs.rmSync(dir, { recursive: true, force: true });
  const mark = path.join(HOME, "arcproof-offered");
  fs.rmSync(mark, { force: true });
  const linux = { platform: "linux", arch: "x64" };
  // Not on a computer that no compiler is made for, and not for what is no request for a new program.
  assert.strictEqual(arcproof.offer("Write a program that counts words", { platform: "darwin", arch: "arm64" }), "");
  assert.strictEqual(arcproof.offer("Write a program that counts words", { platform: "linux", arch: "arm64" }), "");
  for (const no of ["What is the capital of France?", "Write a Python script that renames files", "Write a bash one-liner to find big files",
    "Fix the bug in my code", "Add a function to this project", "Make it in JavaScript: a tool that counts words", "```js\nlet a\n```\nwrite a function like this"]) {
    assert.strictEqual(arcproof.offer(no, linux), "", no);
  }
  // Not in a folder that is a project in another language.
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "af-proj-"));
  fs.writeFileSync(path.join(proj, "main.py"), "");
  assert.strictEqual(arcproof.offer("Write a tool that counts words", { ...linux, cwd: proj }), "");
  fs.rmSync(proj, { recursive: true, force: true });
  assert.ok(!fs.existsSync(mark), "nothing so far counted as the one time");
  assert.strictEqual(arcproof.offer("Write a tool that counts words", linux), arcproof.OFFER);
  assert.match(arcproof.OFFER, /arcflare arcproof \(less than 2 MB\)$/);
  assert.strictEqual(arcproof.offer("Write a game", linux), "", "once per computer");
  // Nothing was downloaded, and with the compiler here, or the skill off, it is never said.
  assert.ok(!fs.existsSync(dir));
  fs.rmSync(mark, { force: true });
  install();
  put(path.join(dir, "bin", "arcproof"), "x"); // the compiler of the Linux asked about, whatever this test runs on
  assert.strictEqual(arcproof.offer("Write a tool that counts words", linux), "");
  fs.rmSync(dir, { recursive: true, force: true });
  skills.setEnabled("arcproof", false, HOME);
  assert.strictEqual(arcproof.offer("Write a tool that counts words", linux), "");
  skills.setEnabled("arcproof", true, HOME);
});

test("a request that calls for another language gets the rule without the guide in a chat, and a line beside it in the agent", async () => {
  install();
  for (const q of ["Write a Python script that renames files", "Make a web page with a button", "Average 21.5 and 19.25",
    "Make a desktop app with a window", "Write a SQL query for customers", "Fix this:\n```rust\nfn f() {}\n```"]) {
    assert.ok(arcproof.wantsOther(q), q);
    const text = arcs.compose(code(), { surface: "chat", message: q });
    assert.match(text, /not for this request/, q);
    assert.doesNotMatch(text, /GUIDE/, q);
    assert.match(arcproof.forChat({ message: q }), /^## ArcProof\n[\s\S]*not for this request/);
  }
  for (const q of ["Write a binary search.", "Write a tool that counts words", "What does this do?\n```arcproof\nfn f() {}\n```", ""]) {
    assert.ok(!arcproof.wantsOther(q), q);
    assert.match(arcs.compose(code(), { surface: "chat", message: q }), /GUIDE/, q);
  }
  // The cases that the Rust version is tried with too (test/rust.test.js): other languages, words that mean something else.
  const cases = require("./arcproof-requests.json");
  for (const q of cases.other) assert.ok(arcproof.wantsOther(q), q);
  for (const q of cases.arcproof) assert.ok(!arcproof.wantsOther(q), q);
  // "Make it faster" says nothing by itself: the request before it decides.
  const user = (content) => ({ role: "user", content }), said = { role: "assistant", content: "ok" };
  assert.strictEqual(arcproof.requestOf([user("Write a Python tool"), said, user("now make it faster")]), "Write a Python tool");
  assert.strictEqual(arcproof.requestOf([user("Write a Python tool"), said, user("Write a tool that counts words")]), "Write a tool that counts words");
  assert.strictEqual(arcproof.requestOf([user("Skriv ett Pythonskript"), said, user("Skriv ett program som räknar ord")]), "Skriv ett program som räknar ord");
  assert.strictEqual(arcproof.requestOf([]), "");
  // A model with a small context heard nothing of ArcProof, so there is nothing to take back.
  assert.strictEqual(arcproof.forChat({ nCtx: 8192, message: "Write a Python script" }), "");
  // The agent's instructions are the cached prefix and stay the same; the request gets a line instead.
  let sent = null;
  const a = agent();
  a.loop = async () => { sent = a.messages.at(-1).content; return { ok: true }; };
  const before = a.system;
  await a.send("Write this in JavaScript: a debounce function");
  assert.match(sent, /^Write this in JavaScript: a debounce function\n\n\[ArcFlare: this request names another language/);
  assert.strictEqual(a.system, before);
  await a.send("Write a tool that counts words");
  assert.strictEqual(sent, "Write a tool that counts words");
  // An agent that was not told about ArcProof gets no line either.
  assert.strictEqual(arcproof.turnNote("Write it in Python", "You are an agent."), "");
  // A chat from the phone is decided by its last request.
  const system = ChatManager.prototype._system;
  assert.match(system.call({ arc: () => null }, { messages: [{ role: "user", content: "Write a Python script" }] }, 32768), /not for this request/);
  assert.match(system.call({ arc: () => null }, { messages: [{ role: "user", content: "Write a tool" }] }, 32768), /GUIDE/);
});
