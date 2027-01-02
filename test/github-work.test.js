const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const github = require("../lib/github");
const gw = require("../lib/github-work");

const ME = { id: 1, login: "owner" };
const BOT = { id: 9, login: "bot" };
const HOUR = 3600000;
const ago = (h) => new Date(Date.now() - h * HOUR).toISOString();

/** A GitHub with issue #7 by the owner and pull request #8. Everything that is sent is kept, with who sent it; the comment about progress apart. */
function hub({ text = "/arc after 2 hours\nIt must open.", comments = [], issues = [], pulls = [], head = { ref: "fix", repo: { full_name: "o/r" } } } = {}) {
  const sent = [], progress = [];
  const as = (who) => async (url, body, { method } = {}) => {
    const p = decodeURIComponent(url.split("?")[0]);
    if (method === "PATCH" || (body && /^\*\*Working on it/.test(body.body))) { progress.push({ who, path: p, body }); return { data: { id: 77 } }; }
    if (body) {
      sent.push({ who, path: p, body });
      return { data: p.endsWith("/pulls") ? { number: 12 } : { sha: `sha${sent.length}` } };
    }
    if (p === "/repos/o/r/issues/comments") return { data: comments };
    if (p === "/repos/o/r/issues") return { data: issues };
    if (p === "/repos/o/r/pulls") return { data: pulls };
    if (p === "/repos/o/r/issues/7") return { data: { title: "Add a door", body: text, user: ME } };
    if (p === "/repos/o/r/issues/8") return { data: { title: "Half a door", body: "", user: ME, pull_request: {} } };
    if (p === "/repos/o/r/pulls/8") return { data: { mergeable: true, state: "open", changed_files: 0, head, base: { ref: "main" } } };
    if (p === "/repos/o/r/pulls/8/files") return { data: [] };
    if (p === "/repos/o/r/issues/7/comments") return { data: [{ user: { id: 5, login: "x" }, body: "stranger says" }, { user: ME, body: "owner says" }] };
    if (p === "/repos/o/r") return { data: { default_branch: "main" } };
    if (/^\/repos\/o\/r\/branches\/(main|fix)$/.test(p)) return { data: { commit: { sha: "base", commit: { tree: { sha: "tree" } } } } };
    if (p === "/repos/o/r/tarball/base") return { data: Buffer.from("tar") };
    if (p === "/repos/o/r/git/trees/tree") return { data: { tree: [{ path: "run.sh", mode: "100755" }] } };
    throw new Error("unexpected " + p);
  };
  return { api: as("owner"), bot: as("bot"), sent, progress };
}

const comment = (body, number, more = {}) => ({ id: 1, body, user: ME, created_at: "2027-01-01T10:00:00Z", updated_at: "2027-01-01T10:00:00Z", issue_url: `https://api.github.com/repos/o/r/issues/${number}`, ...more });
const setup = (h, work) => ({
  api: h.api, me: ME, repos: ["o/r"], since: { "o/r": { at: "2027-01-01T09:00:00Z", start: "2027-01-01T09:00:00Z", standby: 0 } }, seen: new Set(),
  model: "tiny", log() {}, ask: async () => "words", work, reviewer: { me: BOT, api: h.bot },
});
const done = (files) => async ({ build }) => { done.prompt = await build(5000); return { text: "Fixed it, @claude.", notes: [], left: [], files }; };

test("github work: /arc do makes one commit in the owner's name on a new branch, and a draft by the bot", async () => {
  const h = hub({ comments: [comment("/arc do paint the door", 7)] });
  await github.round(setup(h, done([
    { path: "run.sh", content: Buffer.from("echo"), exec: false },
    { path: "a.png", content: Buffer.from([0xff, 0xfe]), exec: false },
    { path: "old.js", content: null },
  ])));
  assert.match(done.prompt, /The owner's task: Add a door\n\nIt must open\.\n\npaint the door$/);
  assert.ok(h.sent.every((s) => s.who === "bot"));
  const at = (end) => h.sent.find((s) => s.path.endsWith(end)).body;
  const tree = at("/git/trees");
  assert.equal(tree.base_tree, "tree");
  assert.deepEqual(tree.tree.map((t) => [t.path, t.mode, t.content, t.sha]), [
    ["run.sh", "100755", "echo", undefined], ["a.png", "100644", undefined, "sha1"], ["old.js", "100644", undefined, null]]);
  const commit = at("/git/commits");
  assert.deepEqual(commit.parents, ["base"]);
  assert.deepEqual(commit.author, { name: "owner", email: "1+owner@users.noreply.github.com" });
  assert.match(at("/git/refs").ref, /^refs\/heads\/arc\/7-[0-9a-f]{6}$/);
  const pr = at("/pulls");
  assert.equal(pr.draft, true);
  assert.equal(pr.base, "main");
  assert.equal(pr.title, "paint the door");
  assert.match(pr.body, /^Closes #7\./);
  assert.ok(!pr.body.includes("@claude"));
  assert.match(at("/issues/7/comments").body, /#12/);
  assert.deepEqual(h.progress.map((p) => [p.who, p.path]), [["bot", "/repos/o/r/issues/7/comments"], ["bot", "/repos/o/r/issues/comments/77"]]);
  assert.match(h.progress[1].body.body, /^\*\*Done\*\*/);
});

test("github work: on a pull request it builds on that branch and leaves the branch alone; one from a fork is refused", async () => {
  const h = hub({ comments: [comment("/arc do finish it", 8)] });
  await github.round(setup(h, done([{ path: "a", content: Buffer.from("a") }])));
  assert.equal(h.sent.find((s) => s.path.endsWith("/pulls")).body.base, "fix");
  const f = hub({ comments: [comment("/arc do finish it", 8)], head: { ref: "main", repo: { full_name: "stranger/r" } } });
  await github.round(setup(f, async () => assert.fail("not to be worked on")));
  assert.deepEqual(f.sent.map((s) => s.path), ["/repos/o/r/issues/8/comments"]);
});

test("github work: a stranger starts nothing, and without --work /arc do is only a question", async () => {
  const h = hub({ comments: [comment("/arc do it", 7, { user: { id: 5, login: "owner" } })] });
  await github.round(setup(h, async () => assert.fail("a stranger asked")));
  assert.equal(h.sent.length, 0);
  const q = hub({ comments: [comment("/arc do it", 7)] });
  await github.round(setup(q, null));
  assert.deepEqual(q.sent.map((s) => [s.who, s.path]), [["owner", "/repos/o/r/issues/7/comments"]]);
  assert.match(q.sent[0].body.body, /words/);
});

test("github work: nothing changed means no pull request", async () => {
  const h = hub({ comments: [comment("/arc do it", 7)] });
  await github.round(setup(h, done([])));
  assert.deepEqual(h.sent.map((s) => s.path), ["/repos/o/r/issues/7/comments"]);
  assert.match(h.sent[0].body.body, /no file was changed/);
});

test("standby: an issue is due when the owner wrote it and nobody touched it for as long as it says", async () => {
  const issue = (number, body, h, more = {}) => ({ number, body, user: ME, updated_at: ago(h), ...more });
  const pr = (ref, state, repo = "o/r") => ({ state, head: { ref, repo: { full_name: repo } } });
  const h = hub({
    issues: [
      issue(1, "/arc every 14 hours\nWrite the post", 15),
      issue(2, "/arc every 14 hours", 13),
      issue(3, "/arc after 2 days", 49),
      issue(4, "/arc after 2 days", 47),
      issue(5, "/arc every 1 hour", 9, { user: { id: 5 } }),
      issue(6, "Please use /arc every 1 hour", 9),
      issue(7, "/arc every 1 hour", 9),
      issue(8, "/arc every 1 hour", 9),
      issue(9, "/arc after 1 hour", 9),
      issue(10, "/arc after 1 hour", 9),
      issue(11, "/arc after 1 hour", 9, { pull_request: {} }),
    ],
    pulls: [pr("arc/7-aaaaaa", "open"), pr("arc/8-aaaaaa", "closed"), pr("arc/9-aaaaaa", "closed"), pr("arc/10-aaaaaa", "open", "stranger/r")],
  });
  assert.deepEqual(await github.due({ api: h.api, me: ME }, "o/r"), [
    { number: 1, recurring: true }, { number: 3, recurring: false }, { number: 8, recurring: true }, { number: 10, recurring: false }]);
});

test("standby: a due issue is worked on, once per look, and a repeated one is not closed by its pull request", async () => {
  const h = hub({ issues: [{ number: 7, body: "/arc every 1 hour", user: ME, updated_at: ago(2) }] });
  const opts = setup(h, done([{ path: "a", content: Buffer.from("a") }]));
  await github.round(opts);
  await github.round(opts);
  const prs = h.sent.filter((s) => s.path.endsWith("/pulls"));
  assert.equal(prs.length, 1);
  assert.ok(done.prompt.includes("owner says") && !done.prompt.includes("stranger says"), "nobody read what strangers wrote");
  assert.match(prs[0].body.body, /^For #7\./);
  const early = hub({ text: "/arc every 1 hour", comments: [comment("/arc do", 7)] });
  await github.round(setup(early, done([{ path: "a", content: Buffer.from("a") }])));
  assert.match(early.sent.find((s) => s.path.endsWith("/pulls")).body.body, /^For #7\./, "also when the owner starts it early");
});

test("github work: only plain files inside the folder are sent, never a workflow, a git folder or what a link leads to", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-collect-"));
  const secret = fs.mkdtempSync(path.join(os.tmpdir(), "arc-secret-"));
  t.after(() => { for (const d of [dir, secret]) fs.rmSync(d, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(secret, "key"), "secret");
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "a.js"), "a");
  let links = true;
  try {
    fs.symlinkSync(path.join(secret, "key"), path.join(dir, "link"));
    fs.symlinkSync(secret, path.join(dir, "folder"), "junction");
  } catch { links = false; }   // Windows without the right to make links
  const bad = [".github/workflows/x.yml", ".GitHub/x", ".claude/settings.json", "src/.npmrc", "src/.git/config", "../key", "src//a.js", ...(links ? ["link", "folder/key"] : []), "gone"];
  const { files, left } = gw.collect(dir, ["M\tsrc/a.js", "D\told.js", ...bad.map((b) => `A\t${b}`)].join("\n") + "\n");
  assert.deepEqual(files.map((f) => [f.path, f.content && f.content.toString()]), [["src/a.js", "a"], ["old.js", null]]);
  assert.deepEqual(left, bad);
  assert.throws(() => gw.collect(dir, "A\tx\n".repeat(201)), /201 files/);
});

test("github work: one comment shows the progress, without commands or what the model writes", async () => {
  const sent = [];
  const as = async (path, body, { method = "POST" } = {}) => { sent.push({ path, body: body.body, method }); return { data: { id: 5 } }; };
  const s = await github.live(as, "o/r", 7, { model: "tiny", log() {}, every: 5 });
  s.step("bash", { command: "cd /work && npm test --token=abc" });
  await new Promise((r) => setTimeout(r, 40));
  await s.end("Done");
  const n = sent.length;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, n, "nothing after the end");
  assert.deepEqual(sent.map((x) => `${x.method} ${x.path}`).filter((x, i, all) => all.indexOf(x) === i), ["POST /repos/o/r/issues/7/comments", "PATCH /repos/o/r/issues/comments/5"]);
  assert.match(sent[1].body, /^\*\*Working on it\*\*[^]*1 steps\. Last: runs `npm`\./);
  assert.match(sent.at(-1).body, /^\*\*Done\*\*/);
  assert.ok(!JSON.stringify(sent).includes("abc"));
  assert.equal(github.doing("edit_file", { path: "lib/a.js" }), "edit_file `lib/a.js`");
  assert.equal(github.doing("edit_file", { path: "the key is abc" }), "edit_file");
  assert.equal(github.doing("bash", { command: "KEY=abc node x" }), "runs a command");
  assert.equal(github.doing("browser_open", { url: "https://a.com/x?key=abc" }), "reads a page on a.com");
  const quiet = await github.live(async () => { throw new Error("no"); }, "o/r", 7, { model: "tiny", log() {} });
  quiet.step("bash"); await quiet.end("Done");
});

test("github work: a model that only reads is told to begin, until it has changed a file", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "arc-nudge-"));
  const old = process.env.ARCFLARE_HOME;
  process.env.ARCFLARE_HOME = home;
  t.after(() => { if (old === undefined) delete process.env.ARCFLARE_HOME; else process.env.ARCFLARE_HOME = old; fs.rmSync(home, { recursive: true, force: true }); });
  let changed = "";
  const told = [];
  const sandbox = {
    Policy: class {}, makeTools: (o) => o,
    open: async () => ({ tools: [], close() {}, call: async (name, { command = "" }) => (/status --porcelain/.test(command) ? `${changed}arc-ok` : name === "bash" ? "arc-ok" : "text") }),
  };
  class Agent {
    constructor(o) { this.o = o; }
    async send() {
      for (let i = 1; i <= 130; i++) {
        if (i === 60) changed = " M a.js\n";
        const out = await this.o.tools.call("read_file", { path: "a.js" });
        if (/no file is changed yet/.test(out)) told.push(i);
        if (/only about 30 more steps/.test(out)) told.push("finish", i);
        if (/owner says to you now: be quick/.test(out)) told.push("owner");
      }
      return { ok: true, content: "done" };
    }
  }
  await gw.work({ ready: { sites: [] }, load: async () => ({ port: 1, id: "m", ctx: 9000 }), tarball: Buffer.from(""), build: async () => "", log() {}, sandbox, Agent, steer: { said: ["be quick"] } });
  assert.deepEqual(told, ["owner", 25, 50, "finish", 120]);
});

test("github work: a review in a new conversation sends the work back, twice at most, and changes nothing itself", { skip: process.platform === "win32" }, async (t) => {
  const { execFileSync } = require("child_process");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "arc-review-"));
  const old = process.env.ARCFLARE_HOME;
  process.env.ARCFLARE_HOME = home;
  t.after(() => { if (old === undefined) delete process.env.ARCFLARE_HOME; else process.env.ARCFLARE_HOME = old; fs.rmSync(home, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(home, "repo"));
  fs.writeFileSync(path.join(home, "repo", "a.txt"), "old\n");
  const tarball = execFileSync("tar", ["czf", "-", "-C", home, "repo"]);
  const job = async (reviews, { changes = true, steer = { said: [] }, check } = {}) => {
    const got = { worker: [], reviewer: [], logs: [], models: [] };
    let dir;
    const sandbox = {
      Policy: class {}, makeTools: (o) => o,
      open: async ({ work }) => { dir = work; return { tools: [], close() {}, call: async (_, { command }) => execFileSync("bash", ["-c", `{ ${command}\n} 2>&1 || true`], { cwd: dir, encoding: "utf8" }) }; },
    };
    class Agent {
      constructor(o) { this.by = o.systemPrompt === gw.REVIEWER ? "reviewer" : "worker"; this.fresh = true; got.models.push(`${this.by} ${o.model}`); }
      abort() {}
      async send(text) {
        got[this.by].push(text);
        if (this.by === "worker") {
          if (changes) fs.appendFileSync(path.join(dir, "a.txt"), `version ${got.worker.length}\n`);
          return { ok: true, content: `my reasons ${got.worker.length}` };
        }
        assert.ok(this.fresh, "each review is a new conversation");
        this.fresh = false;
        fs.writeFileSync(path.join(dir, "a.txt"), "by the reviewer");
        fs.writeFileSync(path.join(dir, "new.txt"), "by the reviewer");
        const said = reviews.shift();
        if (typeof said === "function") return said(steer);
        return { ok: true, content: said };
      }
    }
    const r = await gw.work({ ready: { sites: [] }, load: async () => ({ port: 1, id: "m", ctx: 9000 }), tarball, build: async () => "make it new", log: (x) => got.logs.push(x), sandbox, Agent, steer, check });
    return { ...got, ...r, files: r.files.map((f) => [f.path, f.content.toString()]) };
  };
  const two = await job(["1. a.txt: the licence is wrong\n\n**VERDICT: WRONG**", "VERDICT: GOOD"]);
  assert.match(two.reviewer[0], /make it new[^]*\+version 1/);
  assert.ok(!two.reviewer[0].includes("my reasons"), "it does not see how the work was done");
  assert.match(two.worker[1], /the licence is wrong/);
  assert.match(two.reviewer[1], /the licence is wrong[^]*my reasons 2/);
  assert.deepEqual([two.files, two.left, two.notes], [[["a.txt", "old\nversion 1\nversion 2\n"]], [], []]);
  assert.match(two.text, /^my reasons 2[^]*1\. The same model: found this:[^]*the licence is wrong[^]*2\. The same model: found nothing wrong\.$/);
  const never = await job(["1. bad\nVERDICT: WRONG", "1. bad\nVERDICT: WRONG", "1. still bad\nVERDICT: WRONG"]);
  assert.equal(never.worker.length, 3);
  assert.match(never.notes.join(), /after 2 corrections/);
  assert.match(never.text, /3\. The same model: found this:[^]*still bad$/);
  assert.match((await job(["I like it."])).notes.join(), /did not finish/, "no verdict is not a good one");
  assert.match((await job([(steer) => { steer.stopped = true; return { ok: false, aborted: true }; }])).notes.join(), /you stopped it/);
  const more = await job([(steer) => { steer.said.push("in green"); return { ok: true, content: "VERDICT: GOOD" }; }, "VERDICT: GOOD"]);
  assert.deepEqual([more.reviewer.length, more.notes], [2, []]);
  assert.match(more.worker[1], /says to you now[^]*in green/);
  const check = async () => ({ port: 2, id: "small", ctx: 3000 });
  const second = await job(["1. bad\nVERDICT: WRONG", "VERDICT: GOOD"], { check });
  assert.deepEqual(second.models, ["worker m", "reviewer small", "reviewer small"]);
  assert.match(second.text, /1\. small: found this:[^]*2\. small: found nothing wrong/);
  assert.deepEqual((await job([() => ({ ok: false, error: "gone" }), "VERDICT: GOOD"], { check })).models, ["worker m", "reviewer small", "reviewer m"], "without an answer of the second model, the first one reviews");
  assert.deepEqual((await job(["VERDICT: GOOD"], { check: async () => { throw new Error("not there"); } })).models, ["worker m", "reviewer m"]);
  assert.equal((await job([], { changes: false })).reviewer.length, 0, "nothing to review");
  assert.deepEqual(["VERDICT: GOOD", "1. x\nVERDICT: WRONG.", "VERDICT: WRONG", "VERDICT: GOOD\nbut look at this", ""].map(gw.findings), ["", "1. x", "It is wrong, but the review does not say what.", null, null]);
});

test("steer: the owner can tell a running task something and stop it; a stranger cannot", async () => {
  const at = "2027-01-01T10:30:00Z";
  const h = hub({ comments: [comment("/arc do paint the door", 7)] });
  const own = (id, body, user = ME) => ({ ...comment(body, 9), id, user, created_at: at, updated_at: at });
  let now = [comment("/arc do paint the door", 7)];
  const api = async (url, body, o) => (!body && url.startsWith("/repos/o/r/issues/comments?") ? { data: now } : h.api(url, body, o));
  const seen = new Set(), logs = [];
  let steered;
  const opts = { ...setup(h, async ({ steer }) => {
    steered = steer;
    let stopped = 0;
    steer.stop = () => { stopped++; };
    now = [own(20, "/arc tell make it green"), own(21, "/arc tell hack", { id: 5, login: "x" }), own(22, "/arc what is this?"), own(23, "/arc stop")];
    await github.hearOwner({ api, me: ME, repos: ["o/r"], seen, log: (t) => logs.push(t) }, steer, "2027-01-01T10:00:00Z");
    assert.equal(stopped, 1);
    return { text: "", notes: ["you stopped it"], left: [], files: [] };
  }), api, seen };
  await github.round(opts);
  assert.deepEqual([steered.said, steered.stopped], [["make it green"], true]);
  assert.ok(!seen.has(22), "a question waits");
  const before = h.sent.length;
  await github.round(opts);
  assert.match(h.sent.slice(before).map((s) => s.body.body).join(), /words/);
  assert.equal(h.sent.length, before + 1, "stop and tell are not done again");
});

test("steer: a pause keeps what is asked meanwhile, and only the owner ends it", async () => {
  const t = (n) => `2027-01-01T10:0${n}:00Z`;
  const say = (n, body, user = ME) => ({ ...comment(body, 7), id: n, user, created_at: t(n), updated_at: t(n) });
  const list = [say(1, "/arc pause")];
  let works = 0;
  const h = hub({ comments: list });
  const opts = setup(h, async () => { works++; return { text: "", notes: [], left: [], files: [] }; });
  await github.round(opts);
  list.push(say(2, "/arc do paint"), say(3, "/arc resume", { id: 5, login: "x" }));
  await github.round(opts);
  assert.equal(works, 0);
  list.push(say(4, "/arc resume"));
  await github.round(opts);
  assert.equal(works, 1);
  const said = h.sent.map((s) => s.body.body);
  assert.match(said[0], /^Paused/);
  assert.equal(said[1], "Going on.");
});

test("steer: a stop before the model begins says so, and \"tell me\" with no task running is a question", async () => {
  const h = hub({ comments: [comment("/arc do paint the door", 7)] });
  await github.round(setup(h, async ({ steer }) => { steer.stopped = true; throw new Error("the owner stopped it"); }));
  assert.match(h.sent.map((s) => s.body.body).join(), /you stopped it/);
  const q = hub({ comments: [comment("/arc tell me why it is slow", 7)] });
  const asked = [];
  await github.round({ ...setup(q, async () => assert.fail("no work")), ask: async ({ build }) => { asked.push(JSON.stringify(await build(1000))); return "Because."; } });
  assert.match(asked.join(), /tell me why it is slow/);
});
