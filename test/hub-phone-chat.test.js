// The computer's model for the agent on the phone (lib/hub/phonechat.js and /api/phone-chat): owner accounts only, one
// answer per account, nothing stored, nobody reads another's answer, and an answer nobody waits for is stopped.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const { PhoneChat, clean } = require("../lib/hub/phonechat");
const { createHubServer } = require("../lib/hub/server");

const ASK = [{ role: "system", content: "s" }, { role: "user", content: "q" }];
const sse = (...deltas) => deltas.map((d) => "data: " + JSON.stringify({ choices: [{ delta: d }] }) + "\n\n").concat("data: [DONE]\n\n").join("");

// A model server that says `out`, then waits when `hang`.
async function model(t, { out = sse({ reasoning_content: "hm" }, { content: "Ro" }, { content: "me." }), hang = false, status = 200 } = {}) {
  const seen = { bodies: [], closed: 0 };
  const srv = http.createServer((q, r) => {
    let b = "";
    q.on("data", (d) => { b += d; });
    q.on("end", () => { seen.bodies.push(JSON.parse(b)); r.statusCode = status; r.write(out); if (!hang) r.end(); });
    r.on("close", () => { if (!r.writableEnded) seen.closed++; });
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { port: srv.address().port, seen };
}
function phoneChat(port, o = {}) {
  const asked = [];
  const c = new PhoneChat({ backend: async (arg) => { asked.push(arg); return { port, model: "m", nCtx: 4096, modelRef: "m", sampling: { temperature: 0.5 } }; }, status: async () => o.now || { modelRef: null, running: false }, arcs: ARCS, ...o });
  return Object.assign(c, { asked });
}
const X = { id: "arc-x", name: "Arc X", focus: "F", prompt: "SECRET ORDERS", sampling: { temperature: 0.2 }, bases: [{ slug: "b", ref: "o/base-GGUF:Q4", gb: 4 }] };
const ARCS = { ...require("../lib/arcs"), all: () => [X] };
async function all(c, who, id) {
  let text = "";
  for (;;) { const r = await c.read(who, id, text.length, 2000); text += r.text; if (r.done) return { text, error: r.error }; }
}

test("an answer arrives in parts, without the thinking, and uses the model that is loaded", async (t) => {
  const m = await model(t);
  const c = phoneChat(m.port, { now: { modelRef: "big", running: true } });
  const { id } = c.start("me", ASK, 99999);
  assert.deepStrictEqual(await all(c, "me", id), { text: "Rome.", error: null });
  assert.deepStrictEqual(c.asked, [{ modelRef: "big" }]);
  assert.strictEqual(m.seen.bodies[0].max_tokens, 4096, "never more than the limit");
  assert.deepStrictEqual(m.seen.bodies[0].messages, ASK);
  c.stopAll();
});

test("messages are checked; neighbours of one role become one", () => {
  for (const bad of [null, [], "x", [{ role: "tool", content: "x" }], [{ role: "user" }], [{ role: "user", content: "a" }, { role: "system", content: "b" }], Array(500).fill({ role: "user", content: "a" })]) assert.throws(() => clean(bad), { status: 400 });
  assert.deepStrictEqual(clean([{ role: "user", content: "a", extra: 1 }, { role: "user", content: "b" }, { role: "assistant", content: "c" }]), [{ role: "user", content: "a\nb" }, { role: "assistant", content: "c" }]);
});

test("stop, a second question, and a phone that went away each end the answer at the model server", async (t) => {
  const m = await model(t, { out: sse({ content: "Ro" }), hang: true });
  const c = phoneChat(m.port, { leftMs: 300 });
  const until = async (n) => { for (let i = 0; i < 100 && m.seen.closed < n; i++) await new Promise((r) => setTimeout(r, 20)); assert.strictEqual(m.seen.closed, n); };
  const a = c.start("me", ASK);
  assert.strictEqual((await c.read("me", a.id, 0, 2000)).text, "Ro");
  c.stop("me", a.id);
  await until(1);
  await assert.rejects(c.read("me", a.id, 0, 0), { status: 404 });
  const b = c.start("me", ASK);
  await c.read("me", b.id, 0, 2000);
  const d = c.start("me", ASK);
  await until(2);
  await c.read("me", d.id, 0, 2000);
  await until(3);   // nobody read for leftMs
  assert.strictEqual(c.jobs.size, 0, "nothing is kept");
});

test("a chat too long for the model says so; another failure names no more than the status", async (t) => {
  const long = await model(t, { status: 400, out: JSON.stringify({ error: { type: "exceed_context_size_error" } }) });
  let c = phoneChat(long.port);
  assert.strictEqual((await all(c, "me", c.start("me", ASK).id)).error, "TOO_LONG");
  c.stopAll();
  const bad = await model(t, { status: 500, out: "at /home/me/secret" });
  c = phoneChat(bad.port);
  assert.strictEqual((await all(c, "me", c.start("me", ASK).id)).error, "the model server answered 500");
  c.stopAll();
});

test("an Arc: its instructions go to the model and never to the phone, with its own base when no model is in use", async (t) => {
  const m = await model(t);
  const c = phoneChat(m.port, { models: () => [{ id: "base:q4", file: "/m/models--o--base-GGUF/x.gguf" }] });
  const a = c.start("me", ASK, 100, { arc: "arc-x" });
  const r = await all(c, "me", a.id);
  assert.doesNotMatch(JSON.stringify([a, r, await c.status()]), /SECRET/);
  assert.deepStrictEqual(c.asked, [{ modelRef: "base:q4" }]);
  assert.match(m.seen.bodies[0].messages[0].content, /^SECRET ORDERS[\s\S]*plain conversation with no tools/);
  assert.deepStrictEqual(m.seen.bodies[0].messages.slice(1), [ASK[1]]);
  assert.strictEqual(m.seen.bodies[0].temperature, 0.2);
  // With the phone's tools, what the phone says about them comes after the Arc's own instructions.
  await all(c, "me", c.start("me", [{ role: "system", content: "# Tools of the phone" }, ASK[1]], 100, { arc: "arc-x", tools: true }).id);
  assert.match(m.seen.bodies[1].messages[0].content, /^SECRET ORDERS[\s\S]*ArcFlare Agent app[\s\S]*# Tools of the phone$/);
  const busy = phoneChat(m.port, { now: { modelRef: "big", running: true }, models: () => [{ id: "base:q4", file: "/m/models--o--base-GGUF/x.gguf" }] });
  await all(busy, "me", busy.start("me", ASK, 100, { arc: "arc-x" }).id);
  assert.deepStrictEqual(busy.asked, [{ modelRef: "big" }], "a model in use is not swapped");
  for (const arc of ["nope", 5, {}, "../x", ["arc-x"]]) assert.throws(() => c.start("me", ASK, 100, { arc }), { status: 400 });
  c.stopAll(); busy.stopAll();
});

test("an Arc on the phone leaves ArcProof's guide out when the request is for another language", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "phonechat-ap-")), saved = process.env.ARCFLARE_HOME;
  t.after(() => { if (saved === undefined) delete process.env.ARCFLARE_HOME; else process.env.ARCFLARE_HOME = saved; fs.rmSync(home, { recursive: true, force: true }); });
  process.env.ARCFLARE_HOME = home;
  fs.mkdirSync(path.join(home, "arcproof", "bin"), { recursive: true });
  fs.writeFileSync(path.join(home, "arcproof", "bin", process.platform === "win32" ? "arcproof.exe" : "arcproof"), "x");
  fs.writeFileSync(path.join(home, "arcproof", "guide.md"), "GUIDE");
  const m = await model(t);
  const c = phoneChat(m.port, { backend: async () => ({ port: m.port, model: "m", nCtx: 32768, modelRef: "m" }) });
  const ask = async (...said) => {
    await all(c, "me", c.start("me", said.map((content, i) => ({ role: i % 2 ? "assistant" : "user", content })), 100, { arc: "arc-x" }).id);
    return m.seen.bodies.at(-1).messages[0].content;
  };
  assert.match(await ask("Write a tool that counts words"), /GUIDE/);
  for (const said of [["Write a Python script"], ["Write a Python script", "ok", "now make it faster"]]) {
    const system = await ask(...said);
    assert.match(system, /^SECRET ORDERS[\s\S]*not for this request/);
    assert.doesNotMatch(system, /GUIDE/);
  }
  c.stopAll();
});

// ---- over the hub's API
function serve(t, role, chat) {
  const sessions = { t1: { user: { username: "alice", role }, session: { id: "s1" }, csrf: "c1" }, t2: { user: { username: "bob", role }, session: { id: "s2" }, csrf: "c1" } };
  const sup = new EventEmitter();
  sup.list = () => [];
  const helpers = {
    cookieName: () => "sid", cookieHeader: (x) => `sid=${x}; Path=/`, clearCookieHeader: () => "sid=; Path=/",
    parseCookies: (v) => Object.fromEntries(String(v || "").split(";").map((p) => p.trim().split("=")).filter((p) => p[0])),
    checkCsrf: (s, h) => !!s && s.csrf === h,
  };
  const auth = { hasAccounts: () => true, login: async () => ({ ok: false }), authenticate: (x) => sessions[x] || null, logout() {}, listSessions: () => [], revokeSession: () => false, revokeAll: () => 0 };
  const s = createHubServer({ auth, supervisor: sup, helpers, phoneChat: chat, uiDir: fs.mkdtempSync(path.join(os.tmpdir(), "phonechat-")) });
  t.after(() => s.close());
  return s.listen({ port: 0, host: "127.0.0.1" }).then(({ port }) => async (method, p, body, { sid = "t1", csrf = "c1" } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { Cookie: "sid=" + sid, "X-CSRF-Token": csrf, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  });
}

test("/api/phone-chat: owners only, signed in, with the CSRF token, and each account sees only its own answers", async (t) => {
  const m = await model(t);
  const chat = phoneChat(m.port);
  const member = await serve(t, "member", chat);
  assert.strictEqual((await member("GET", "/api/phone-chat")).status, 403);
  assert.strictEqual((await member("POST", "/api/phone-chat", { messages: ASK })).status, 403);
  const call = await serve(t, "owner", chat);
  assert.strictEqual((await call("GET", "/api/phone-chat", null, { sid: "none" })).status, 401);
  assert.strictEqual((await call("POST", "/api/phone-chat", { messages: ASK }, { csrf: "x" })).status, 403);
  assert.strictEqual((await call("POST", "/api/phone-chat", { messages: "x" })).status, 400);
  assert.strictEqual(chat.asked.length, 0, "no refused request reached the model");
  assert.deepStrictEqual((await call("GET", "/api/phone-chat")).json, { model: null, running: false, arcs: [{ id: "arc-x", name: "Arc X", focus: "F", description: "" }] }, "never an Arc's instructions");
  const { id } = (await call("POST", "/api/phone-chat", { messages: ASK, maxTokens: 50 })).json;
  assert.strictEqual((await call("GET", `/api/phone-chat/${id}`, null, { sid: "t2" })).status, 404);
  assert.strictEqual((await call("POST", `/api/phone-chat/${id}/stop`, {}, { sid: "t2" })).status, 404);
  let text = "";
  for (;;) { const r = (await call("GET", `/api/phone-chat/${id}?after=${text.length}&wait=2`)).json; text += r.text; if (r.done) break; }
  assert.strictEqual(text, "Rome.");
  assert.strictEqual((await call("GET", "/api/phone-chat/zz")).status, 404);
  chat.stopAll();
});

test("a hub without it answers 404, so an older or newer phone app just does not offer it", async (t) => {
  const call = await serve(t, "owner", null);
  assert.strictEqual((await call("GET", "/api/phone-chat")).status, 404);
});
