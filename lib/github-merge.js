// `arcflare github --work --merge`: a pull request that the model made is merged when GitHub's checks pass.
//
// The model wrote it and nobody read it, so it is only merged when all of this holds. Otherwise it stays open, with a
// comment that says why:
//   - this program opened it since it was started, for an issue that the owner wrote, and nobody pushed to it since;
//   - it goes into the default branch and has no conflicts;
//   - at least one check passed, whichever it is, and none failed;
//   - it deletes no file, takes nothing out of a test, changes a test only when the issue names it, and touches no file that decides about releases, licences,
//     rules, sign-in, updates, the sandbox or this merging;
//   - it changes only the files that the issue names in a line "Only: a.js, docs/", when there is one. There must be
//     one when the sandbox can reach a website, because a page can steer a model, and for a task that comes back.

const SETTLE_MS = 3 * 60000;        // checks take a moment to appear
const GIVE_UP_MS = 6 * 3600000;
const ONLY = /^\s*only:\s*(.+)$/im;
const GUARDED = /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|[^/]*\.(lock|gradle|kts|toml)|AGENTS\.md|CLAUDE\.md|dockerfile[^/]*)$|(^|\/)(rules|signing|scripts|sandbox)\/|(^|\/)(install|update|github)[^/]*$|licen[cs]e|notice|secret|credential|password|token|(^|[^a-z])(o?auth(?!or)|login|signin|sign-in)/i;
const TEST = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[^/]+$/i;

/** The files an issue limits its task to, or null. */
function onlyIn(body) {
  const m = ONLY.exec(body || "");
  return m ? m[1].split(",").map((s) => s.trim().replace(/^`|`$/g, "")).filter(Boolean) : null;
}

/** Why these files (from GitHub's list of a pull request) are for the owner to merge, or null. */
function unfit(files, only, mustName) {
  if (mustName && !only) return "a task that comes back, or that could reach a website, is merged only when its issue has a line that begins with `Only:` and names the files it may change";
  for (const f of files) {
    const name = `\`${f.filename.replace(/`/g, "")}\``;
    if (f.status !== "added" && f.status !== "modified") return `${name} was ${f.status}`;
    if (GUARDED.test(f.filename)) return `${name} is a file that only you change`;
    if (TEST.test(f.filename) && f.deletions) return `lines were taken out of the test ${name}`;
    const named = only && only.some((o) => f.filename === o || (o.endsWith("/") && f.filename.startsWith(o)));
    if (TEST.test(f.filename) && f.status !== "added" && !named) return `it changes the test ${name}, which the issue does not allow with an \`Only:\` line`;
    if (only && !named) return `${name} is not one of the files that the issue allows`;
  }
  return null;
}

/** What GitHub's checks say about a commit: { wait } or { bad: reason } or {}. */
async function checks(api, repo, sha) {
  const runs = [];
  for (let page = 1; ; page++) {
    const { data } = await api(`/repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`);
    runs.push(...data.check_runs);
    if (data.check_runs.length < 100) break;
  }
  const { data: old } = await api(`/repos/${repo}/commits/${sha}/status?per_page=100`);   // the older kind, which Vercel uses
  const failed = [
    ...runs.filter((r) => r.status === "completed" && !["success", "neutral", "skipped"].includes(r.conclusion)).map((r) => r.name),
    ...old.statuses.filter((s) => s.state === "failure" || s.state === "error").map((s) => s.context)];
  if (failed.length || old.state === "failure") return { bad: `these checks did not pass: ${failed.slice(0, 10).join(", ") || "unknown"}` };
  if (runs.some((r) => r.status !== "completed") || old.statuses.some((s) => s.state === "pending")) return { wait: true };
  if (!runs.some((r) => r.conclusion === "success") && !old.statuses.length) return { bad: "no check ran on it" };
  return {};
}

/** Look at each pull request in `pending` once: merge it, leave it to the owner with the reason, or wait longer. */
async function settle({ api, pending, log, reviewer }, now = Date.now()) {
  const as = reviewer ? reviewer.api : api;
  for (const job of [...pending]) {
    const { repo, number, sha, only, mustName, at } = job;
    if (now - at < SETTLE_MS) continue;
    const end = async (why) => {
      pending.delete(job);
      log(`${repo}#${number}: ${why ? `not merged: ${why}` : "merged"}`);
      if (why) await as(`/repos/${repo}/issues/${number}/comments`, { body: `Not merged by itself: ${why}. It waits for you.` });
    };
    const { data: pr } = await api(`/repos/${repo}/pulls/${number}`);
    if (pr.state !== "open" || pr.draft || pr.head.sha !== sha) { pending.delete(job); continue; }   // somebody took it over
    if (pr.base.ref !== pr.base.repo.default_branch) { await end(`it goes into ${pr.base.ref}`); continue; }
    const { data: files } = await api(`/repos/${repo}/pulls/${number}/files?per_page=100`);
    const why = pr.changed_files > files.length ? "it changes too many files" : unfit(files, only, mustName);
    if (why) { await end(why); continue; }
    const got = await checks(api, repo, sha);
    if (got.bad) { await end(got.bad); continue; }
    if (pr.mergeable === false) { await end("it has merge conflicts"); continue; }
    if (got.wait || pr.mergeable === null) {
      if (now - at > GIVE_UP_MS) await end("its checks did not finish within 6 hours");
      continue;
    }
    // By the owner's account, so that the merge is in the owner's name. `sha` makes GitHub refuse a newer commit.
    let refused = null;
    try { await api(`/repos/${repo}/pulls/${number}/merge`, { sha, merge_method: "merge" }, { method: "PUT" }); } catch (e) { refused = e; }
    if (refused) log(`${repo}#${number}: ${refused.message}`);
    await end(refused ? "GitHub refused the merge" : null);
  }
}

module.exports = { settle, unfit, onlyIn, checks };
