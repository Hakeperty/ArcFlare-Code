// "Check on your computer" (lib/hub/arcpcheck.js and /api/arcproof-check): owner accounts only, the text and nothing else, only
// `check`, in an empty folder that goes away, with limits, one at a time; and "proven" only when the compiler said so both ways.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { ArcpCheck, MAX_SOURCE } = require("../lib/hub/arcpcheck");
const { createHubServer } = require("../lib/hub/server");

const skip = process.platform === "linux" ? false : "the compiler is checked with Linux limits";
const real = path.join(os.userInfo().homedir, ".arcflare", "arcproof", "bin", "arcproof");
const noReal = skip || (fs.existsSync(real) ? false : "ArcProof is not installed here");
const OK = '{"file":"program.arcp","proven":true,"problems":[],"remarks":[]}';

// A compiler that is a shell script, and a checker that makes its folders in `tmp`.
function fake(t, script, o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arcpcheck-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const compiler = path.join(dir, "arc proof"), tmp = path.join(dir, "tmp");
  fs.writeFileSync(compiler, "#!/bin/sh\n" + script + "\n", { mode: 0o755 });
  fs.mkdirSync(tmp);
  return { dir, tmp, check: new ArcpCheck({ find: () => ({ compiler, version: "9.9.9" }), tmp, ...o }) };
}
const left = (f) => fs.readdirSync(f.tmp);

test("it runs only `check`, on one file in an empty folder, with an empty environment, and leaves nothing behind", { skip }, async (t) => {
  // The answer carries what the program saw, in the one place that comes back.
  const f = fake(t, `n=$(ls -A | tr '\\n' ' '); e=$(/usr/bin/env | grep -v -e ^PWD= -e ^SHLVL= -e ^_= -e ^OLDPWD= | tr '\\n' ' '); echo "{\\"proven\\":false,\\"problems\\":[{\\"code\\":\\"X\\",\\"line\\":1,\\"text\\":\\"$* | $n | $e | $(cat program.arcp)\\"}]}"; exit 1`);
  const r = await f.check.check("fn main() {}");
  assert.strictEqual(r.proven, false);
  assert.strictEqual(r.problems[0].text, "check program.arcp --json | program.arcp  |  | fn main() {}");
  assert.deepStrictEqual(left(f), []);
});

test("proven only when the answer and the exit both say so; anything else is not checked", { skip }, async (t) => {
  assert.strictEqual((await fake(t, `echo '${OK}'`).check.check("x")).proven, true);
  for (const s of [`echo '${OK}'; exit 1`, "echo proven", "exit 0", 'echo \'{"proven":"yes"}\'', "kill -9 $$"]) await assert.rejects(fake(t, s).check.check("x"), /not checked/, s);
});

test("limits: too long a text, too slow, too much output, too much memory, writing files; its children end with it", { skip }, async (t) => {
  const quick = fake(t, "sleep 30 & sleep 30", { timeMs: 300 });
  await assert.rejects(quick.check.check("x".repeat(MAX_SOURCE + 1)), { status: 413 });
  for (const bad of [undefined, 5, "", "  \n", ["x"]]) await assert.rejects(quick.check.check(bad), { status: 400 });
  const t0 = Date.now();
  await assert.rejects(quick.check.check("x"), /took too long/);
  assert.ok(Date.now() - t0 < 5000);
  assert.deepStrictEqual(left(quick), []);
  await assert.rejects(fake(t, "yes aaaaaaaaaaaaaaaaaaaaaaaa").check.check("x"), /too much output/);
  await assert.rejects(fake(t, `echo hello > made; [ -s made ] && echo '${OK}'`).check.check("x"), /not checked/);
  const limit = await fake(t, 'echo "{\\"proven\\":false,\\"problems\\":[{\\"text\\":\\"$(ulimit -v) $(ulimit -f) $(ulimit -c)\\"}]}"; exit 1').check.check("x");
  assert.strictEqual(limit.problems[0].text, "2097152 0 0");
});

test("one check at a time, and the next one may start when it ended", { skip }, async (t) => {
  const f = fake(t, `sleep 0.3; echo '${OK}'`);
  const first = f.check.check("a");
  await assert.rejects(f.check.check("b"), { status: 429 });
  await first;
  assert.ok((await f.check.check("c")).proven);
});

test("the compiler's words come back short and without control characters", { skip }, async (t) => {
  const p = { code: "AP0301", line: 3, text: "bad\u001b[31m\u202e", source: "x".repeat(900), hint: "do this", example: { a: "1" }, add: ["invariant k <= n"] };
  const f = fake(t, `cat <<'E'\n${JSON.stringify({ proven: false, problems: Array(40).fill(p) })}\nE\nexit 1`);
  const r = await f.check.check("x");
  assert.strictEqual(r.problems.length, 5);
  assert.ok(r.text.length <= 2000 && !/\u001b/.test(r.text));
  assert.match(r.text, /^Line 3: AP0301 bad .*\n {2}x{200}\n {2}for example with a = 1\n {2}hint: do this; invariant k <= n/);
});

test("the real compiler: right and wrong programs, and no file outside the folder can be used or seen", { skip: noReal }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arcpcheck-real-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, "secret.arcp"), "fn secret() -> (r: i32) = 42;\n");
  const c = new ArcpCheck({ find: () => ({ compiler: real, version: "x" }), tmp });
  assert.ok((await c.check("use math;\nfn main(a: i32) {\n  print(max_i32(a, 0));\n}\n")).proven);
  const wrong = await c.check("fn next(a: i32) -> (r: i32)\n  ensures r > a\n{\n  return a + 1;\n}\nfn main() { print(next(1)); }\n");
  assert.ok(!wrong.proven);
  assert.match(wrong.text, /^Line 4: AP0301 [\s\S]*2147483647/);
  for (const u of ["../secret.arcp", path.join(tmp, "secret.arcp"), "/etc/passwd", "./../secret.arcp", "x/../../secret.arcp", "/proc/self/environ", "/dev/zero", "secret.arcp", "~/.bashrc", "file:///etc/passwd", "..\\\\secret.arcp"]) {
    const r = await c.check(`use "${u}";\nfn main() { print(1); }\n`);
    assert.ok(!r.proven, u);
    assert.doesNotMatch(r.text.replace(/`?use [^\n]*|"[^"\n]*"/g, ""), /root:|secret\(|42|PATH=/, u);
  }
  assert.deepStrictEqual(fs.readdirSync(tmp), ["secret.arcp"]);
});

// ---- over the hub's API
function serve(t, role, arcpCheck) {
  const sup = new EventEmitter();
  sup.list = () => [];
  const helpers = {
    cookieName: () => "sid", cookieHeader: (x) => `sid=${x}; Path=/`, clearCookieHeader: () => "sid=; Path=/",
    parseCookies: (v) => Object.fromEntries(String(v || "").split(";").map((p) => p.trim().split("=")).filter((p) => p[0])),
    checkCsrf: (s, h) => !!s && s.csrf === h,
  };
  const auth = { hasAccounts: () => true, login: async () => ({ ok: false }), authenticate: (x) => (x === "t1" ? { user: { username: "alice", role }, session: { id: "s1" }, csrf: "c1" } : null), logout() {}, listSessions: () => [], revokeSession: () => false, revokeAll: () => 0 };
  const s = createHubServer({ auth, supervisor: sup, helpers, arcpCheck, uiDir: fs.mkdtempSync(path.join(os.tmpdir(), "arcpcheck-ui-")) });
  t.after(() => s.close());
  return s.listen({ port: 0, host: "127.0.0.1" }).then(({ port }) => async (method, body, { sid = "t1", csrf = "c1" } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/arcproof-check`, { method, headers: { Cookie: "sid=" + sid, "X-CSRF-Token": csrf, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  });
}

test("/api/arcproof-check: owners only, signed in, with the CSRF token; an older hub has none", { skip }, async (t) => {
  const f = fake(t, `echo '${OK}'`);
  let ran = 0;
  const run = f.check._run.bind(f.check);
  f.check._run = (...a) => { ran++; return run(...a); };
  const member = await serve(t, "member", f.check), call = await serve(t, "owner", f.check);
  assert.strictEqual((await member("GET")).status, 403);
  assert.strictEqual((await member("POST", { source: "x" })).status, 403);
  assert.strictEqual((await call("GET", null, { sid: "none" })).status, 401);
  assert.strictEqual((await call("POST", { source: "x" }, { csrf: "x" })).status, 403);
  assert.strictEqual((await call("POST", {})).status, 400);
  assert.strictEqual((await call("DELETE")).status, 405);
  assert.strictEqual(ran, 0, "no refused request reached the compiler");
  assert.deepStrictEqual((await call("GET")).json, { version: "9.9.9" });
  assert.deepStrictEqual((await call("POST", { source: "x", args: ["run"], path: "/etc/passwd" })).json, { proven: true, version: "9.9.9", problems: [], text: "" });
  assert.deepStrictEqual((await (await serve(t, "owner", new ArcpCheck({ find: () => null })))("GET")).json, { version: null });
  assert.strictEqual((await (await serve(t, "owner", null))("GET")).status, 404);
});
