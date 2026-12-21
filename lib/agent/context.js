// Context budgeting.
//
// A local model's context is a hard wall and its prefill is slow, so the two
// jobs here are: never exceed the window, and disturb the *front* of the
// conversation as little as possible. llama.cpp caches the longest common
// prefix of a prompt; if we rewrite early messages, that cache is thrown away
// and the whole conversation is reprocessed. So compaction works strictly from
// the oldest reclaimable message forward, and leaves the system prompt and the
// most recent turns untouched.

const http = require("http");

/**
 * Cheap token estimate for budgeting: about 3.6 characters a token in code and
 * prose. Digits, and scripts from U+0900 up (Indic, Thai, Chinese, Japanese,
 * Korean, emoji), take up to a token each, so they count as one. The agent
 * corrects the total with the count the server reports.
 */
function estimate(text) {
  if (!text) return 0;
  const s = typeof text === "string" ? text : JSON.stringify(text);
  let dense = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 48 && c <= 57) || c >= 0x900) dense++;
  }
  return Math.ceil(dense + (s.length - dense) / 3.6);
}

function messageTokens(m) {
  let n = 4; // role + framing overhead
  if (typeof m.content === "string") n += estimate(m.content);
  else if (m.content) n += estimate(m.content);
  if (m.tool_calls) n += estimate(m.tool_calls);
  return n;
}

function totalTokens(messages) {
  return messages.reduce((a, m) => a + messageTokens(m), 0);
}

/** Exact count from the server when we can afford one round trip. */
function countTokens(port, text, timeout = 10000) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ content: text });
    const req = http.request({
      host: "127.0.0.1", port, path: "/tokenize", method: "POST", timeout,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      let out = "";
      res.on("data", (d) => (out += d));
      res.on("end", () => {
        try {
          const j = JSON.parse(out);
          resolve(Array.isArray(j.tokens) ? j.tokens.length : null);
        } catch { resolve(null); }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.end(body);
  });
}

/** `text` with its middle taken out, so that `share` of it is left, but at least `least` characters. */
function cutMiddle(text, share, least) {
  const keep = Math.max(least, Math.floor(text.length * share));
  if (text.length <= keep) return text;
  const head = Math.ceil(keep * 0.7);
  return text.slice(0, head) +
    `\n… [${text.length - keep} characters cut to fit the context window; read a smaller part if you need them] …\n` +
    text.slice(text.length - (keep - head));
}

/** Cut the long strings in a tool call's arguments, which must stay valid JSON. */
function cutArguments(json, share, least) {
  try {
    return JSON.stringify(JSON.parse(json), (k, v) => (typeof v === "string" ? cutMiddle(v, share, least) : v));
  } catch { return json; }
}

// How far to shrink once the budget is passed, as a share of it.
const COMPACT_TO = 0.7;

// The summary of dropped messages rides on the first request, behind this line:
// a message of its own would put two user or two assistant messages in a row.
const SUMMARY_MARK = "\n\n[Summary of the work so far. The messages it covers were removed to fit the context window.]\n";

/**
 * Shrink a conversation to fit `budget` tokens.
 *
 * It shrinks well below the budget in one go. Stopping just under it puts the
 * next step over it again, and each time early messages change, llama.cpp has
 * to read everything after them again.
 *
 * Tool results are the bulk of a coding session and the least valuable to keep
 * verbatim, so they are truncated first, oldest first. Only if that is not
 * enough do whole turns get dropped. The last `keepRecent` messages are cut only
 * when they alone are too much, and the system prompt is never touched. The first
 * request and the current one are never dropped.
 *
 * `dropped` in the result holds the messages that went, for a summary.
 */
function compact(messages, budget, opts = {}) {
  const keepRecent = opts.keepRecent ?? 6;
  const stub = opts.stub ?? 220;
  const out = messages.map((m) => ({ ...m }));
  let used = totalTokens(out);
  if (used <= budget) return { messages: out, used, changed: false, actions: [], dropped: [] };
  const target = budget * COMPACT_TO;

  const actions = [];
  const lastIdx = out.length - 1;
  const protectedFrom = Math.max(1, lastIdx - keepRecent + 1);

  // Pass 1: squeeze old tool results.
  for (let i = 1; i < protectedFrom && used > target; i++) {
    const m = out[i];
    if (m.role !== "tool" || typeof m.content !== "string") continue;
    if (m.content.length <= stub) continue;
    const before = messageTokens(m);
    const dropped = m.content.length - stub;
    m.content = m.content.slice(0, stub) +
      `\n… [${dropped} characters trimmed to fit context; re-run the tool if you need them]`;
    used -= before - messageTokens(m);
    actions.push(`trimmed tool result #${i}`);
  }

  // Pass 2: drop whole old turns, oldest first.
  //
  // An assistant message and the tool results answering it are one unit. Drop
  // the call but keep its result and you get a `tool` message with nothing it
  // answers: llama-server accepts it (measured), but the model is handed a
  // result it never asked for, and stricter OpenAI-compatible servers reject
  // the request outright. So a dropped call takes its results with it, and the
  // bound is recomputed as the array shrinks rather than read from a stale
  // index.
  const src = [...messages], dropped = [];   // src loses the same entries as out
  const asked = out.filter((m) => m.role === "user");
  const kept = new Set([out[0], asked[0], asked[asked.length - 1]]);
  // It may be a long paste. Only its start and end are worth keeping turns out for.
  if (used > target && asked.length > 1 && typeof asked[0].content === "string") {
    const m = asked[0], before = messageTokens(m);
    const [request, ...summary] = m.content.split(SUMMARY_MARK);
    m.content = [cutMiddle(request, target / 4 / estimate(request), 0), ...summary].join(SUMMARY_MARK);
    if (messageTokens(m) < before) { used -= before - messageTokens(m); actions.push("shortened the first request"); }
    else m.content = [request, ...summary].join(SUMMARY_MARK);
  }
  let i = 1;
  while (used > target && i < Math.max(1, out.length - keepRecent)) {
    const m = out[i];
    if (m.role === "system" || kept.has(m)) { i++; continue; }
    let span = 1;
    const ids = new Set((m.tool_calls || []).map((t) => t.id).filter(Boolean));
    if (m.tool_calls) {
      while (i + span < out.length && out[i + span].role === "tool" &&
             (!out[i + span].tool_call_id || ids.has(out[i + span].tool_call_id))) {
        span++;
      }
    }
    for (let k = 0; k < span; k++) used -= messageTokens(out[i + k]);
    out.splice(i, span);
    dropped.push(...src.splice(i, span));
    actions.push(span > 1
      ? `dropped an early call and its ${span - 1} result(s)`
      : "dropped an early message");
    // splice shifted everything left; do not advance i
  }

  // Whatever the passes above did, a tool result with no surviving call is
  // context spent on something the model cannot interpret. Drop any that
  // remain - compaction is running precisely because context is scarce.
  for (let j = out.length - 1; j >= 0; j--) {
    if (out[j].role !== "tool") continue;
    // One call can be answered by several results, so the owning assistant
    // sits before this run of tool messages, not necessarily right behind it.
    let k = j - 1;
    while (k >= 0 && out[k].role === "tool") k--;
    const call = out[k];
    const answered = call && call.role === "assistant" && call.tool_calls &&
      (!out[j].tool_call_id ||
        call.tool_calls.some((t) => t.id === out[j].tool_call_id));
    if (!answered) {
      used -= messageTokens(out[j]);
      out.splice(j, 1);
      actions.push("dropped an orphaned tool result");
    }
  }

  // Chat templates want an answer between two user messages.
  const first = out.indexOf(asked[0]);
  if (dropped.length && out[first + 1] && out[first + 1].role === "user") {
    const gap = { role: "assistant", content: "[earlier steps removed to fit the context window]" };
    out.splice(first + 1, 0, gap);
    used += messageTokens(gap);
  }

  // Pass 3: what is left alone does not fit. Cut its longest texts, oldest
  // first so that the newest keeps the most: tool results, and after those
  // what the user pasted and the model wrote.
  for (const least of [2000, stub]) {
    for (const tools of [true, false]) {
      for (let j = 1; j < out.length && used > budget; j++) {
        const m = out[j];
        if (m.role === "system" || (m.role === "tool") !== tools) continue;
        const before = messageTokens(m);
        const share = Math.max(0, 1 - (used - target) / before);
        if (typeof m.content === "string") m.content = cutMiddle(m.content, share, least);
        if (m.tool_calls) {
          m.tool_calls = m.tool_calls.map((t) => ({ ...t, function: { ...t.function, arguments: cutArguments(t.function.arguments, share, least) } }));
        }
        if (messageTokens(m) >= before) continue;
        used -= before - messageTokens(m);
        actions.push(`cut a long ${tools ? "tool result" : "message"} #${j}`);
      }
    }
  }

  return { messages: out, used, changed: actions.length > 0, actions, dropped };
}

/** The summary in the first request, or "". */
function summaryOf(messages) {
  const m = messages.find((x) => x.role === "user");
  return (m && typeof m.content === "string" && m.content.split(SUMMARY_MARK)[1]) || "";
}

/** `messages` with `text` as the summary, in place of an earlier one. */
function withSummary(messages, text) {
  const i = messages.findIndex((x) => x.role === "user");
  if (i < 0 || typeof messages[i].content !== "string") return messages;
  const out = [...messages];
  out[i] = { ...out[i], content: out[i].content.split(SUMMARY_MARK)[0] + SUMMARY_MARK + text };
  return out;
}

/** What to ask the model for. `keep` is what the user wants kept, in their words. */
function summaryRequest(words, { earlier = false, keep = "" } = {}) {
  return `The messages above are about to be removed to make room. Write a summary to carry on from, in at most ${words} words of plain text:
Task: what the user asked for, the latest request included, and any limits they set.
Decisions: what was decided or found out, and why.
Files: which files were created or changed, and how.
Left: what still has to be done.
${earlier ? "The first message ends with an earlier summary: fold what still matters into this one.\n" : ""}` +
    `${keep ? `The user wants this kept in particular: ${keep}\n` : ""}` +
    `State only what the conversation shows. Do not call a tool.`;
}

/** A summary made without the model: the other requests, the files changed, the last commands, the last answer. */
function plainSummary(earlier, dropped, limit) {
  const asked = [], files = new Set(), ran = [];
  let said = "";
  for (const m of dropped) {
    if (m.role === "user") asked.push(short(m.content, 200));
    if (m.role === "assistant" && m.content) said = short(m.content, 300);
    for (const t of m.tool_calls || []) {
      let a;
      try { a = JSON.parse(t.function.arguments) || {}; } catch { continue; }
      if (["write_file", "edit_file"].includes(t.function.name)) files.add(a.path);
      if (t.function.name === "bash") ran.push(short(a.command, 120));
    }
  }
  return clipTokens([
    earlier && clipTokens(earlier, limit / 2),
    files.size && `Files written or edited: ${[...files].slice(-20).join(", ")}`,
    ran.length && `Last commands: ${ran.slice(-5).join("; ")}`,
    said && `Last answer: ${said}`,
    asked.length && `The user also asked: ${asked.slice(-8).join(" | ")}`,
  ].filter(Boolean).join("\n"), limit);
}

const short = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** The start of `text`, at most about `limit` tokens of it. */
function clipTokens(text, limit) {
  const n = estimate(text);
  return n <= limit ? text : text.slice(0, Math.floor(text.length * limit / n));
}

/**
 * How much room is left for generation.
 * Reserve headroom so a long reply cannot run into the wall mid-sentence.
 */
function planBudget(nCtx, reserveForReply = 4096) {
  const usable = Math.max(2048, nCtx - reserveForReply);
  return { nCtx, reserveForReply, promptBudget: usable };
}

module.exports = {
  estimate, messageTokens, totalTokens, countTokens, compact, planBudget,
  summaryOf, withSummary, summaryRequest, plainSummary, clipTokens,
};
