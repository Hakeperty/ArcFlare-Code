"use strict";
const test = require("node:test");
const assert = require("node:assert");
const github = require("../lib/github");
const { settle, unfit, onlyIn } = require("../lib/github-merge");

const file = (filename, more = {}) => ({ filename, status: "modified", deletions: 0, ...more });
const ok = { status: "completed", conclusion: "success", name: "test" };

/** Pull request #12 by the bot, and one look at it an hour after it was opened. */
async function look({ pr = {}, files = [file("lib/a.js")], runs = [ok], statuses = [], state = "success", job = {}, hours = 1, refuse = false } = {}) {
  const sent = [];
  const as = (who) => async (url, body, { method = body ? "POST" : "GET" } = {}) => {
    const p = url.split("?")[0];
    if (method !== "GET") {
      sent.push({ who, method, path: p, body });
      if (refuse && method === "PUT") throw new Error("GitHub said 405");
      return { data: {} };
    }
    if (p === "/repos/o/r/pulls/12") return { data: { state: "open", draft: false, mergeable: true, changed_files: files.length, head: { sha: "s" }, base: { ref: "main", repo: { default_branch: "main" } }, ...pr } };
    if (p.endsWith("/files")) return { data: files };
    if (p.endsWith("/check-runs")) return { data: { check_runs: runs } };
    if (p.endsWith("/status")) return { data: { state, statuses } };
    throw new Error("unexpected " + p);
  };
  const pending = new Set([{ repo: "o/r", number: 12, sha: "s", only: null, mustName: false, at: 0, ...job }]);
  await settle({ api: as("owner"), reviewer: { api: as("bot") }, pending, log() {} }, hours * 3600000);
  return { sent, waits: pending.size === 1, why: sent.filter((s) => s.method === "POST").map((s) => s.body.body).join() };
}

test("merge: with passed checks it is merged once, as the owner, and only the commit that was checked", async () => {
  const r = await look({ runs: [ok, { ...ok, conclusion: "skipped" }], statuses: [{ state: "success", context: "Vercel" }] });
  assert.deepEqual(r.sent, [{ who: "owner", method: "PUT", path: "/repos/o/r/pulls/12/merge", body: { sha: "s", merge_method: "merge" } }]);
  assert.equal(r.waits, false);
});

test("merge: it waits for checks, and leaves it to the owner when they fail, never ran or never end", async () => {
  const busy = { status: "in_progress", conclusion: null, name: "test" };
  for (const w of [{ runs: [ok, busy] }, { statuses: [{ state: "pending", context: "Vercel" }] }, { hours: 0.01 }, { pr: { mergeable: null } }]) {
    const r = await look(w);
    assert.ok(r.waits && !r.sent.length, JSON.stringify(w));
  }
  const left = [
    [{ runs: [ok, { ...ok, name: "lint", conclusion: "failure" }] }, /did not pass: lint/],
    [{ runs: [{ ...ok, conclusion: "cancelled" }] }, /did not pass/],
    [{ statuses: [{ state: "error", context: "Vercel" }] }, /did not pass: Vercel/],
    [{ runs: [], state: "pending" }, /no check ran/],
    [{ runs: [{ ...ok, conclusion: "skipped" }] }, /no check ran/],
    [{ runs: [busy], hours: 7 }, /6 hours/],
    [{ pr: { mergeable: false } }, /conflicts/],
    [{ pr: { base: { ref: "fix", repo: { default_branch: "main" } } } }, /goes into fix/],
    [{ pr: { changed_files: 101 } }, /too many/],
  ];
  for (const [w, why] of left) {
    const r = await look(w);
    assert.ok(!r.waits && !r.sent.some((s) => s.method === "PUT"), JSON.stringify(w));
    assert.match(r.why, why);
  }
  assert.match((await look({ refuse: true })).why, /refused/);
});

test("merge: when somebody closed it, pushed to it or made it a draft, it is theirs", async () => {
  for (const pr of [{ state: "closed" }, { head: { sha: "other" } }, { draft: true }]) assert.deepEqual(await look({ pr }), { sent: [], waits: false, why: "" });
});

test("merge: files for releases, licences, rules and sign-in, deleted files and weaker tests are left to the owner", () => {
  for (const f of ["package.json", "a/package-lock.json", "android/app/build.gradle", "LICENSE", "lib/licenses.ts", "THIRD_PARTY_NOTICE", "rules/x.md", "signing/k",
    "lib/auth.js", "lib/oauth/x.js", "app/login/page.tsx", "lib/mcp-auth.js", "AGENTS.md", "Cargo.toml", "lib/tokens.js",
    "lib/github-merge.js", "lib/update.js", "lib/sandbox/bubble.js", "scripts/postinstall.js", "site/install.sh"]) assert.match(unfit([file(f)], null, false) || "", /only you/, f);
  for (const f of ["lib/posts.ts", "lib/author.js", "README.md"]) assert.equal(unfit([file(f)], null, false), null, f);
  assert.match(unfit([file("a.js", { status: "removed" })], null, false), /removed/);
  assert.match(unfit([file("a.js", { status: "renamed" })], null, false), /renamed/);
  assert.match(unfit([file("test/a.js", { deletions: 1 })], ["test/"], false), /out of the test/);
  assert.match(unfit([file("test/a.js")], null, false), /changes the test/);   // a `return` on top of a test takes no line out
  assert.equal(unfit([file("test/a.js")], ["test/"], false), null);
  assert.equal(unfit([file("test/new.js", { status: "added" })], null, false), null);
});

test("merge: an issue can name the only files, and a task that comes back or could reach a website must", () => {
  const only = onlyIn("/arc every 14 hours\n\nOnly: `lib/posts.ts`, docs/\nWrite it");
  assert.deepEqual(only, ["lib/posts.ts", "docs/"]);
  assert.equal(onlyIn("We only: do"), null);
  assert.equal(unfit([file("lib/posts.ts"), file("docs/a.md")], only, true), null);
  assert.match(unfit([file("lib/posts.ts.js")], only, true), /not one of the files/);
  assert.match(unfit([file("lib/posts.ts")], null, true), /Only:/);
});

test("merge: only the whole work on the owner's own issue is put up for it, without what others wrote", async () => {
  const run = async ({ user = { id: 1 }, notes = [], pending = new Set() } = {}) => {
    const sent = []; let read = "";
    const api = async (url, body) => {
      const p = url.split("?")[0];
      if (body) { sent.push({ p, body }); return { data: p.endsWith("/pulls") ? { number: 12 } : { sha: "new" } }; }
      if (p.endsWith("/issues/comments")) return { data: [{ id: 3, body: "/arc do it", user: { id: 1 }, created_at: "2027-01-01T10:00:00Z", updated_at: "2027-01-01T10:00:00Z", issue_url: "x/issues/7" }] };
      if (p.endsWith("/issues/7")) return { data: { title: "T", body: "Only: a.js", user } };
      if (p.endsWith("/issues/7/comments")) return { data: [{ user: { id: 5 }, body: "stranger says" }] };
      if (p.includes("/branches/")) return { data: { commit: { sha: "base", commit: { tree: { sha: "tree" } } } } };
      if (p.includes("/git/trees/")) return { data: { tree: [] } };
      return { data: { default_branch: "main" } };
    };
    await github.round({
      api, me: { id: 1, login: "owner" }, repos: ["o/r"], seen: new Set(), model: "tiny", log() {}, pending, web: true,
      since: { "o/r": { at: "2027-01-01T09:00:00Z", start: "2027-01-01T09:00:00Z", standby: Date.now() } },
      work: async ({ build }) => { read = await build(5000); return { text: "Did it.", notes, left: [], files: [{ path: "a.js", content: Buffer.from("a") }] }; },
    });
    return { draft: sent.find((s) => s.p.endsWith("/pulls")).body.draft, jobs: [...(pending || [])], read };
  };
  const yes = await run();
  assert.equal(yes.draft, false);
  assert.ok(!yes.read.includes("stranger says"));
  const [{ at, ...job }] = yes.jobs;
  assert.deepEqual(job, { repo: "o/r", number: 12, sha: "new", only: ["a.js"], mustName: true });
  for (const no of [{ user: { id: 5 } }, { notes: ["it was stopped"] }, { pending: null }]) {
    const r = await run(no);
    assert.ok(r.draft === true && !r.jobs.length, JSON.stringify(no));
  }
});
