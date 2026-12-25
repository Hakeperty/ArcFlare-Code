// Which requests ArcProof is for: a word test on this computer, no model. rust/src/request.rs does the same with the same words
// (lib/arcproof/words.txt), and test/arcproof-requests.json has the cases that both are tried with.
//
// Small models need it: with the 2,000 tokens of guide in front of them they wrote ArcProof for a web page, a window and SQL,
// whatever the rule said. A word test misses some requests, and then the rule beside the guide has to do.

const fs = require("fs");
const path = require("path");

let lists = null;
function words(name) {
  if (!lists) {
    lists = {};
    let list = null;
    for (const raw of fs.readFileSync(path.join(__dirname, "arcproof", "words.txt"), "utf8").split("\n")) {
      const line = raw.trim(), head = /^\[(\w+)\]/.exec(line);
      if (head) list = lists[head[1]] = lists[head[1]] || [];
      else if (line && !line.startsWith("#")) {
        const exact = line.startsWith("=");
        list.push({ exact, parts: line.slice(exact ? 1 : 0).split(" ").map((p) => p.split("|")) });
      }
    }
  }
  return lists[name];
}

/** Words, numbers with their dots, and every other sign by itself. A hyphen is a space. "c++" and "c#" are words. */
const split = (text) => text.match(/[0-9]+(?:\.[0-9]+)+|[\p{Alphabetic}\p{N}_]+(?:\+\+|#)?|[^\s-]/gu) || [];

/** Where a phrase of the list starts: [index, length] or null. */
function find(list, tokens, small) {
  for (const { exact, parts } of words(list)) {
    const from = exact ? tokens : small;
    for (let i = 0; i + parts.length <= from.length; i++) {
      if (parts.every((any, k) => any.some((w) => (w.endsWith("*") ? from[i + k].startsWith(w.slice(0, -1)) : from[i + k] === w)))) return [i, parts.length];
    }
  }
  return null;
}

const NO = ["not", "no", "without", "of", "than", "nicht", "statt", "ohne", "inte", "utan"];
/** ArcProof itself is asked for: "write it in ArcProof, not Python", but not "Python, not ArcProof". */
function named(message) {
  const t = split(String(message || "")).map((w) => w.toLowerCase());
  return t.some((w, i) => (w === "arcproof" || w === "arcp" || (w === "arc" && t[i + 1] === "proof")) && !NO.includes(t[i - 1]));
}

/** Code in a fence that names its language. A bare fence says nothing, and a closing one neither. */
const fenced = (t) => t.split("```").slice(1).some((after) => {
  const tag = /^[ \t]*([a-z][\w+#-]*)/i.exec(after);
  return !!tag && !["arcproof", "arcp"].includes(tag[1].toLowerCase());
});

/** Does this request call for another language than ArcProof: one that it names or shows, or because ArcProof cannot do it yet? */
function wantsOther(message) {
  const t = String(message || "");
  if (named(t)) return false;
  if (fenced(t)) return true;
  const tokens = split(t), small = tokens.map((w) => w.toLowerCase());
  if (small.some((w, i) => /^[0-9]+\.[0-9]+$/.test(w) && small[i - 1] !== "version")) return true;
  for (let hit; (hit = find("except", tokens, small));) for (const all of [tokens, small]) all.fill("", hit[0], hit[0] + hit[1]);
  return !!find("other", tokens, small);
}

/** Does this message ask for a new program, in no language of its own? */
function asksForProgram(message) {
  const t = String(message || "");
  if (t.length >= 2000 || t.includes("```")) return false;
  const tokens = split(t), small = tokens.map((w) => w.toLowerCase());
  return !!find("ask", tokens, small) && !!find("thing", tokens, small) && !find("existing", tokens, small) && !wantsOther(t);
}

/** The request that decides in a conversation: "make it faster" says nothing by itself, so then an earlier one does. */
function requestOf(messages = []) {
  const asked = messages.filter((m) => m && m.role === "user" && typeof m.content === "string").map((m) => m.content);
  for (let i = asked.length - 1; i >= 0; i--) if (named(asked[i]) || wantsOther(asked[i]) || asksForProgram(asked[i])) return asked[i];
  return asked[asked.length - 1] || "";
}

module.exports = { wantsOther, asksForProgram, requestOf };
