// The agent loop.
//
// Everything here is shaped by one fact: the model is running on your own GPU
// at tens of tokens a second, and llama.cpp will reuse its prompt cache only
// for the longest unchanged prefix. So the prompt is built to be *append-only*:
// a fixed system message, a fixed tool array, and a conversation that only ever
// grows at the end. Discovered MCP tools and skill bodies arrive as tool
// results rather than being spliced into the prefix, because editing the prefix
// throws away the cache and re-reads the whole session.

const http = require("http");
const tools = require("./tools");

// Node 19+ turns on keep-alive in the global agent. llama.cpp's router closes
// idle upstream sockets, so a pooled socket is often already dead by the next
// turn and the reuse surfaces as "socket hang up". Localhost connection setup
// is free, so take a fresh socket every time.
const AGENT = new http.Agent({ keepAlive: false, maxSockets: 8 });
const ctxmod = require("./context");
const { resultToText } = require("./mcp");
const loopguard = require("./loopguard");

const DEFAULT_SYSTEM = `You are ArcFlare, a coding agent running on a local model.

Work directly. Use tools rather than describing what you would do. Prefer
reading a file over guessing its contents, and prefer one targeted edit over
rewriting a file.

Think a step through once, then act on it. When an idea can be tested, test it
with a tool instead of working it out again, and do not repeat a call that
already gave its answer: change something first.

Keep replies short. The user sees your tool calls, so do not narrate them.`;

/**
 * The system prompt as named sections, so /context can say what each costs.
 * Order is fixed: base, ArcProof, project notes, skills, MCP — all stable for a session.
 */
function systemSections(opts) {
  const sec = { base: (opts.systemPrompt || DEFAULT_SYSTEM) + `\n\nWorking directory: ${opts.cwd}`, arcproof: opts.arcproof || "", notes: "", skills: "", mcp: "", caps: "" };

  if (opts.projectNotes && opts.projectNotes.trim()) {
    sec.notes =
      `## Project notes\n` +
      `Instructions this repository keeps for coding agents. Follow them.\n\n` +
      opts.projectNotes.trim();
  }

  if (opts.skillIndex && opts.skillIndex.length) {
    sec.skills = (
      `## Skills\n` +
      `Instructions available on demand. When one matches the task, call ` +
      `skill_load with its name before starting.\n` +
      opts.skillIndex.map((s) => `- ${s}`).join("\n"));
  }

  if (opts.mcpCount) {
    sec.mcp = (
      `## MCP tools\n` +
      `${opts.mcpCount} tools are available from connected servers, but their ` +
      `schemas are not loaded. Call tool_search with keywords to get the ones ` +
      `you need, then invoke them with mcp_call.` +
      (opts.mcpIndexSample && opts.mcpIndexSample.length
        ? `\nServers: ${opts.mcpServers.join(", ")}`
        : ""));
  }

  // ArcFlare's own tools that are switched on, named outright: a model that is
  // only told "there are tools, search for them" tends to forget it can browse.
  if (opts.capabilities && opts.capabilities.trim()) sec.caps = opts.capabilities.trim();

  return sec;
}

function buildSystem(opts) {
  const sec = systemSections(opts);
  return [sec.base, sec.arcproof, sec.notes, sec.skills, sec.mcp, sec.caps].filter(Boolean).join("\n\n");
}

/** The error for what a model server reported; `overflow` is set when the prompt was too long for its window. */
function serverError(prefix, error) {
  const text = String((error && error.message) || error || "").slice(0, 300);
  const e = new Error(prefix + text);
  // "context the overflows" is how LM Studio words it.
  if (/context (size|length|window)|context the overflows/i.test(text)) {
    e.overflow = { prompt: Number(error.n_prompt_tokens) || 0, window: Number(error.n_ctx) || 0 };
  }
  return e;
}

/** Stream a chat completion, accumulating content and tool calls. */
function streamChat(port, body, onDelta, timeoutMs = 3600000, _retry = 0, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError({ content: "", reasoning: "" }));
    let partial = { content: "", reasoning: "" };
    // Text cut through an emoji leaves half a pair, which llama-server refuses as invalid JSON.
    const whole = (k, v) => (typeof v === "string"
      ? v.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd") : v);
    const payload = JSON.stringify({ ...body, stream: true }, whole);
    if (process.env.ARCFLARE_DEBUG) {
      try {
        require("fs").writeFileSync(
          require("path").join(require("os").tmpdir(), "arcflare-last-request.json"), payload);
      } catch {}
    }
    const req = http.request({
      host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST",
      timeout: timeoutMs,
      agent: AGENT,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        Connection: "close",
      },
    }, (res) => {
      let buf = "";
      let content = "";
      let reasoning = "";
      const calls = [];
      let finish = null;
      let timings = null;
      let promptTokens = null;
      let streamError = null;
      let refused = "";

      partial = { get content() { return content; }, get reasoning() { return reasoning; } };
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        if (res.statusCode >= 400) { refused = (refused + chunk).slice(0, 4000); return; }
        buf += chunk;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith("data:")) continue;
          const raw = line.slice(5).trim();
          if (raw === "[DONE]") continue;
          let j;
          try { j = JSON.parse(raw); } catch { continue; }
          // llama-server reports a failure mid-stream (out of GPU memory, a bad request) as an error object.
          if (j.error) { streamError = j.error; continue; }
          if (j.timings) timings = j.timings;
          if (j.usage) promptTokens = j.usage.prompt_tokens;
          const ch = j.choices && j.choices[0];
          if (!ch) continue;
          if (ch.finish_reason) finish = ch.finish_reason;
          const d = ch.delta || {};
          if (d.reasoning_content) {
            reasoning += d.reasoning_content;
            if (onDelta) onDelta({ type: "reasoning", text: d.reasoning_content });
          }
          if (d.content) {
            content += d.content;
            if (onDelta) onDelta({ type: "content", text: d.content });
          }
          for (const tc of d.tool_calls || []) {
            const idx = tc.index ?? 0;
            calls[idx] = calls[idx] || { id: "", type: "function", function: { name: "", arguments: "" } };
            if (tc.id) calls[idx].id = tc.id;
            if (tc.function) {
              if (tc.function.name) calls[idx].function.name += tc.function.name;
              if (tc.function.arguments) calls[idx].function.arguments += tc.function.arguments;
            }
          }
        }
      });
      res.on("end", () => {
        if (signal && signal.aborted) return;
        if (res.statusCode >= 400) {
          let error = refused;
          try { error = JSON.parse(refused).error || refused; } catch { /* not JSON: show it as it is */ }
          return reject(serverError(`server returned ${res.statusCode}: `, error));
        }
        if (streamError) return reject(serverError("the model server failed: ", streamError));
        resolve({
          content, reasoning, finish, timings, promptTokens,
          tool_calls: calls.filter(Boolean).filter((c) => c.function.name),
        });
      });
      // A server that dies mid-answer fires neither "end" nor a request error, and the
      // closed socket can no longer time out: without this the turn waits forever.
      res.on("close", () => {
        if (!res.complete && !(signal && signal.aborted)) reject(new Error("the model server closed the answer early"));
      });
    });
    // Ctrl+C: drop the connection (llama.cpp stops generating when the client
    // goes away) and hand back what had streamed so far.
    const onAbort = () => { req.destroy(); reject(abortError({ content: partial.content, reasoning: partial.reasoning })); };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => { if (signal) signal.removeEventListener("abort", onAbort); });
    req.on("error", (e) => {
      if (signal && signal.aborted) return;
      // A connection dropped before any bytes arrived is safe to retry once.
      const transient = e.code === "ECONNRESET" || /socket hang up/i.test(e.message);
      if (transient && _retry < 2) {
        return setTimeout(
          () => streamChat(port, body, onDelta, timeoutMs, _retry + 1, signal).then(resolve, reject),
          250 * (_retry + 1));
      }
      reject(new Error(`${e.message} (payload ${Buffer.byteLength(payload)} bytes, ` +
        `${(body.messages || []).length} messages)`));
    });
    req.on("timeout", () => { req.destroy(); reject(new Error("request timed out")); });
    req.end(payload);
  });
}

function abortError(partial) {
  const e = new Error("interrupted");
  e.name = "AbortError";
  e.partial = partial;
  return e;
}

const INTERRUPTED_NOTE = "[interrupted by the user]";
const STUCK_NOTE = "[stopped: I kept going round the same thought without acting]";

/**
 * Add a note for the model to the end of the conversation without breaking the
 * turn order a chat template expects: it rides on the last user or tool
 * message. Only the last message changes, so the cached prefix survives.
 */
function addNote(messages, note) {
  const m = messages[messages.length - 1];
  if (!m || (m.role !== "user" && m.role !== "tool")) return void messages.push({ role: "user", content: note });
  if (Array.isArray(m.content)) m.content.push({ type: "text", text: note });
  else m.content = m.content ? `${m.content}\n\n${note}` : note;
}
// Tools that only look. A turn that used nothing else changed nothing, so Team mode skips its review.
const LOOK_ONLY = new Set(["read_file", "list_dir", "glob", "grep", "skill_load", "tool_search", "delegate", "ask_advisor"]);

const TEAM_NOTE = "You are the lead of a small team, all running on this computer. You do the work: you edit files " +
  "and run commands. Two helpers support you: `delegate` hands read-only jobs (mapping folders, finding where " +
  "things are defined or used, summarising files, checking code) to fast helper models that run in parallel, so " +
  "use it instead of reading many files yourself. `ask_advisor` asks a stronger model that reads the whole session " +
  "and never writes code; it is slow, so use it when you are stuck or unsure. The advisor also checks in on its " +
  "own: before you start, when an error repeats, and before you finish. Its notes are advice: weigh them, and " +
  "never claim work that a tool result shows failed.";

class Agent {
  /**
   * @param {object} o
   * @param {number} o.port        llama-server port
   * @param {string} o.model       served model id
   * @param {string} o.cwd
   * @param {object} o.mcp         McpRegistry or null
   * @param {Array}  o.skills      discovered skills
   * @param {boolean} [o.adapter] the model runs with the ArcProof adapter (lib/arcproof.js, plan)
   * @param {number} o.nCtx        context window
   * @param {function} o.onEvent   UI callback
   * @param {function} o.approve   async (kind, detail, call) => boolean | { action, command?, reason? }
   *   kind is "bash", "write" or "mcp"; call carries the full tool call
   *   (command, or path with oldText/newText for a preview). action is
   *   allow | deny | skip | edit (edit: run `command` instead; bash only).
   * @param {boolean}  [o.approveWrites=true]  ask before write_file/edit_file too
   * @param {string}   [o.projectNotes]  AGENTS.md and friends, for the prompt
   * @param {object}   [o.checkpoints]   a Checkpoints, to make edits undoable
   * @param {object}   [o.tools]  { schemas, run(name, args, { signal }) }: these tools instead of the built-in ones
   */
  constructor(o) {
    this.port = o.port;
    this.model = o.model;
    this.cwd = o.cwd || process.cwd();
    this.mcp = o.mcp || null;
    // With the ArcProof adapter a model does better without the guide, and the skill "arcproof" is the guide.
    this.skills = (o.skills || []).filter((s) => !(o.adapter && s.name === "arcproof"));
    this.nCtx = o.nCtx || 32768;
    this.onEvent = o.onEvent || (() => {});
    this.maxSteps = o.maxSteps || 40;
    // Qwen3-class models publish the sampling they were tuned for, and their
    // thinking and non-thinking presets differ (top_p 0.95 vs 0.8). These
    // models think, so the non-thinking preset costs output quality. Prefer
    // what the file declares; fall back only when it declares nothing.
    const rec = o.sampling || {};
    this.temperature = o.temperature ?? rec.temperature ?? 0.7;
    this.topP = rec.top_p ?? 0.8;
    this.topK = rec.top_k ?? 20;
    this.minP = rec.min_p;

    this.checkpoints = o.checkpoints || null;
    this.pendingNote = "";
    this._ctl = null;
    // Team mode (lib/agent/team.js): extra tools and three advisor checkpoints. A swarm helper instead gets
    // `toolNames`, a read-only subset, and `noThink` for fast answers.
    this.team = o.team || null;
    this.toolNames = o.tools ? new Set(o.tools.schemas.map((t) => t.function.name)) : Array.isArray(o.toolNames) ? new Set(o.toolNames) : null;
    this.noThink = o.noThink === true;
    this.doneReviews = 0;
    this.turnActed = false;   // did this turn write, edit, run or call out? Only then is there work to review.
    // The loop guard (lib/agent/loopguard.js): cuts thinking that repeats or runs past `thinkCap` tokens,
    // and answers a look that brings the same result a third time in one line. `loopGuard: false` turns it off.
    this.guard = loopguard.settings({ loopGuard: o.loopGuard, thinkCap: o.thinkCap, nCtx: this.nCtx });
    this.callWatch = null;

    const run = tools.makeExecutor({
      cwd: this.cwd,
      roots: o.roots || null,
      mcp: this.mcp,
      skills: this.skills,
      approve: o.approve,
      approveWrites: o.approveWrites !== false,
      // Read through `this`, so /clear or /resume can swap the checkpoints.
      onBeforeWrite: (f) => { if (this.checkpoints) this.checkpoints.record(f); },
    });
    this.execute = async (name, args, ctx = {}) => {
      if (this.team) {
        const out = await this.team.run(name, args, { signal: ctx.signal, messages: this.messages });
        if (out !== undefined) return out;
      }
      if (this.toolNames && !this.toolNames.has(name)) return `ERROR: ${name} is not available here`;
      if (o.tools) return o.tools.run(name, args, ctx);
      return run(name, args, ctx);
    };

    this._systemOpts = {
      cwd: this.cwd,
      systemPrompt: o.systemPrompt,
      arcproof: require("../arcproof").forAgent({ skills: o.skills, toolNames: this.toolNames, systemPrompt: o.systemPrompt, adapter: o.adapter }),
      projectNotes: o.projectNotes || "",
      skillIndex: require("./skills").index(this.skills),
      mcpCount: this.mcp ? this.mcp.all().length : 0,
      mcpServers: this.mcp ? [...this.mcp.servers.keys()] : [],
      mcpIndexSample: this.mcp ? this.mcp.all().slice(0, 5) : [],
      // Only for an agent that can make the calls: a helper without mcp_call is not told about them.
      capabilities: o.capabilities ?? (this.mcp && (!this.toolNames || this.toolNames.has("mcp_call"))
        ? require("../arcs").capabilityNotes(this.mcp.all().map((t) => t.id)) : ""),
    };
    this.system = buildSystem(this._systemOpts) + (this.team ? "\n\n" + TEAM_NOTE : "");

    // Fixed for the life of the session: this is the cached prefix.
    this.toolSchemas = (o.tools ? o.tools.schemas : this.toolNames ? tools.SCHEMAS.filter((t) => this.toolNames.has(t.function.name)) : tools.SCHEMAS)
      .concat(this.team ? this.team.schemas : []);
    this.messages = [{ role: "system", content: this.system }];
    this.stats = { steps: 0, toolCalls: 0, tokensOut: 0, tps: [], guard: { loops: 0, caps: 0, repeats: 0 } };
    this.tokenRatio = 1;   // real prompt tokens per estimated one, from the last count the server gave
  }

  /** Is a turn running? */
  get busy() { return !!this._ctl; }

  /** Stop the turn in progress (Ctrl+C). Safe to call when idle. */
  abort() {
    if (this._ctl) this._ctl.abort();
  }

  /**
   * Start over: an empty conversation after a freshly built prefix (project
   * notes are re-read by the caller and passed in). The one moment the prefix
   * may change, since the cache is being thrown away anyway.
   */
  reset(opts = {}) {
    if (opts.projectNotes !== undefined) this._systemOpts.projectNotes = opts.projectNotes;
    this.system = buildSystem(this._systemOpts) + (this.team ? "\n\n" + TEAM_NOTE : "");
    this.messages = [{ role: "system", content: this.system }];
    this.pendingNote = "";
    this.stats = { steps: 0, toolCalls: 0, tokensOut: 0, tps: [], guard: { loops: 0, caps: 0, repeats: 0 } };
  }

  /** Continue a saved conversation after today's prefix. */
  loadConversation(messages) {
    this.messages = [{ role: "system", content: this.system }, ...(messages || []).filter((m) => m.role !== "system")];
  }

  /** The conversation without the system message, for saving. */
  conversation() {
    return this.messages.slice(1);
  }

  /** Token cost of each part of the prompt, for /context. */
  usage() {
    const sec = systemSections(this._systemOpts);
    const count = (n) => Math.round(n * this.tokenRatio);
    return {
      system: count(ctxmod.estimate(sec.base) + ctxmod.estimate(sec.arcproof)),
      notes: count(ctxmod.estimate(sec.notes)),
      skills: count(ctxmod.estimate(sec.skills)),
      mcp: count(ctxmod.estimate(sec.mcp) + ctxmod.estimate(sec.caps)),
      tools: count(ctxmod.estimate(this.toolSchemas)),
      conversation: count(ctxmod.totalTokens(this.messages.slice(1))),
      window: this.nCtx,
    };
  }

  /** The next prompt's estimated size: every message and the tool schemas. */
  promptEstimate() {
    return ctxmod.totalTokens(this.messages) + ctxmod.estimate(this.toolSchemas);
  }

  /** What the messages may add up to, in estimated tokens. */
  room() {
    return ctxmod.planBudget(this.nCtx).promptBudget / this.tokenRatio - ctxmod.estimate(this.toolSchemas);
  }

  /** Compact the conversation when it has outgrown the window. Turns that are dropped leave a summary behind. */
  async compact(signal, { budget = this.room(), keep = "" } = {}) {
    const fit = ctxmod.compact(this.messages, budget);
    if (!fit.changed) return false;
    let messages = fit.messages;
    if (fit.dropped.length) {
      // A summary gets what room there is, up to 800 tokens; under 60 it could not say anything.
      const limit = Math.floor(Math.min(800, this.room() * 0.15, this.room() - fit.used));
      if (limit >= 60) {
        this.onEvent({ type: "compacting" });
        const earlier = ctxmod.summaryOf(this.messages);
        const text = await this.summarize(fit.dropped, limit, earlier, signal, keep);
        messages = ctxmod.withSummary(messages, text || ctxmod.plainSummary(earlier, fit.dropped, limit));
      }
    }
    this.messages = messages;
    // Results may be gone from the conversation now, so the loop guard must not point the model back at them.
    if (this.callWatch) this.callWatch.calls.clear();
    this.onEvent({ type: "compact", actions: fit.actions });
    return true;
  }

  /** /compact: shrink the conversation now, to about half or less. False when it is short or all of it is recent. */
  async compactNow(keep = "") {
    const talk = ctxmod.totalTokens(this.conversation());
    if (talk < 1000) return false;
    this._ctl = new AbortController();
    try {
      return await this.compact(this._ctl.signal, { budget: Math.min(this.room(), ctxmod.totalTokens(this.messages) - talk / 2), keep });
    } finally { this._ctl = null; }
  }

  /**
   * The model's summary of messages about to be dropped, or "" when it gives
   * none. It is asked at the end of the conversation up to there, which the
   * server still has in its cache, so there is next to nothing to read.
   */
  async summarize(dropped, limit, earlier, signal, keep = "") {
    const messages = this.messages.slice(0, this.messages.lastIndexOf(dropped[dropped.length - 1]) + 1);
    if (messages[messages.length - 1].role !== "assistant") messages.push({ role: "assistant", content: "[pausing here]" });
    messages.push({ role: "user", content: ctxmod.summaryRequest(Math.floor(limit * 0.6), { earlier: !!earlier, keep }) });
    const max_tokens = limit + 1024;   // some models think even when asked not to
    const size = (ctxmod.totalTokens(messages) + ctxmod.estimate(this.toolSchemas)) * this.tokenRatio;
    if (size + max_tokens > this.nCtx) return "";
    try {
      const res = await streamChat(this.port, {
        model: this.model, messages, tools: this.toolSchemas, tool_choice: "none",
        temperature: 0.3, repeat_penalty: 1, max_tokens, chat_template_kwargs: { enable_thinking: false },
      }, null, undefined, 0, signal);
      return ctxmod.clipTokens(res.content.replace(/<think>[\s\S]*?<\/think>/g, "").trim(), limit);
    } catch { return ""; }   // failed or interrupted: the caller has a plain summary
  }

  /** Tokens the fixed prefix costs — useful for showing the real budget. */
  overhead() {
    return ctxmod.estimate(this.system) + ctxmod.estimate(this.toolSchemas);
  }

  async send(userText, opts = {}) {
    // Something the model should know but nobody said, e.g. an /undo.
    let text = this.pendingNote ? `${this.pendingNote}\n\n${userText}` : userText;
    this.pendingNote = "";
    this._ctl = new AbortController();
    this.doneReviews = 0;
    this.turnActed = false;
    this.callWatch = this.guard.enabled ? new loopguard.CallWatch() : null;
    if (this.team && opts.plan !== false && this.team.startTurn) this.team.startTurn();
    try {
      // Team checkpoint 1: the advisor plans before the lead starts (not on a "go on" that continues a task).
      if (this.team && opts.plan !== false) {
        try {
          const note = await this.team.beforeTurn(userText, this.messages, this._ctl.signal);
          if (note) text = `${text}\n\n${note}`;
        } catch (e) { if (e.name !== "AbortError") throw e; }
      }
      // A request that calls for another language than ArcProof gets a line saying so; the instructions stay the same.
      const apNote = require("../arcproof").turnNote(userText, this.system);
      if (apNote) text = `${text}\n\n${apNote}`;
      this.messages.push({ role: "user", content: text });
      if (this._ctl.signal.aborted) {
        this.messages.push({ role: "assistant", content: INTERRUPTED_NOTE });
        this.onEvent({ type: "interrupted" });
        return { ok: false, aborted: true, stats: this.stats };
      }
      return await this.loop(this._ctl.signal);
    } finally {
      this._ctl = null;
    }
  }

  async loop(signal = null) {
    let cuts = 0;            // thinking cut this many times in a row
    let noThinkOnce = false; // the retry after a cut answers without thinking
    let overflowed = false;  // this step was already refused once as too long

    for (let step = 0; step < this.maxSteps; step++) {
      this.stats.steps++;

      // Keep the conversation inside the window, disturbing the front last.
      await this.compact(signal);

      // The guard reads the thinking as it streams. When it repeats, or runs past the cap, the request is
      // dropped (llama.cpp stops generating when the client goes away) and the step is asked again.
      // The retry has no cap: a model that cannot switch thinking off would be cut again, and the turn lost.
      const watch = this.guard.enabled ? new loopguard.ThinkWatch({ capTokens: noThinkOnce ? 0 : this.guard.thinkCap }) : null;
      const inner = new AbortController();
      const relay = () => inner.abort();
      if (signal) { if (signal.aborted) inner.abort(); else signal.addEventListener("abort", relay, { once: true }); }
      let cut = null;

      const estimated = this.promptEstimate();
      let res;
      try {
        res = await streamChat(this.port, {
          model: this.model,
          messages: this.messages,
          tools: this.toolSchemas,
          tool_choice: "auto",
          temperature: this.temperature,
          top_p: this.topP,
          top_k: this.topK,
          ...(this.minP === undefined ? {} : { min_p: this.minP }),
          // llama-server's default, said out loud: LM Studio applies 1.1 when
          // a request names none, and that sends thinking models in circles.
          repeat_penalty: 1,
          stream_options: { include_usage: true },
          ...(this.noThink || noThinkOnce ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        }, (d) => {
          if (cut) return;
          if (watch && d.type === "reasoning" && (cut = watch.feed(d.text))) return void inner.abort();
          this.onEvent(d);
        }, undefined, 0, inner.signal);
      } catch (e) {
        if (e.name === "AbortError" && cut && !(signal && signal.aborted)) {
          cuts++;
          this.stats.guard[cut.kind === "think-cap" ? "caps" : "loops"]++;
          const tokens = Math.round(cut.chars / 4);
          if (cuts >= 2) {
            // Cut twice on one step: asking a third time would only spend more. Hand it back to the user.
            this.messages.push({ role: "assistant", content: STUCK_NOTE });
            this.onEvent({ type: "guard", kind: cut.kind, tokens, final: true });
            this.onEvent({ type: "error", text: "stopped: the model kept going round the same thought. Say \"go on\" to continue, or ask for a smaller step." });
            return { ok: false, error: "thinking in circles", stats: this.stats };
          }
          this.onEvent({ type: "guard", kind: cut.kind, tokens, detail: cut.detail });
          addNote(this.messages, loopguard.NUDGE[cut.kind]);
          noThinkOnce = true;
          continue;
        }
        if (e.name === "AbortError") {
          // Keep what was said so far, marked, so the next turn makes sense.
          const said = (e.partial && e.partial.content) || "";
          this.messages.push({ role: "assistant", content: said ? `${said}\n\n${INTERRUPTED_NOTE}` : INTERRUPTED_NOTE });
          this.onEvent({ type: "interrupted" });
          return { ok: false, aborted: true, stats: this.stats };
        }
        // Too long after all. Take the server's word for the count and the window; the next round then compacts.
        if (e.overflow && !overflowed) {
          overflowed = true;
          this.nCtx = Math.min(this.nCtx, e.overflow.window || this.nCtx);
          this.tokenRatio = Math.max(e.overflow.prompt, this.nCtx * 1.1) / estimated;
          continue;
        }
        this.onEvent({ type: "error", text: e.message });
        return { ok: false, error: e.message };
      } finally {
        if (signal) signal.removeEventListener("abort", relay);
      }
      cuts = 0;
      noThinkOnce = false;
      overflowed = false;
      if (res.promptTokens > 0) this.tokenRatio = res.promptTokens / estimated;

      if (res.timings && res.timings.predicted_per_second) {
        this.stats.tps.push(res.timings.predicted_per_second);
      }
      this.stats.tokensOut += res.timings ? (res.timings.predicted_n || 0) : 0;

      const assistant = { role: "assistant", content: res.content || "" };
      if (res.tool_calls.length) assistant.tool_calls = res.tool_calls;
      this.messages.push(assistant);

      if (!res.tool_calls.length) {
        // Team checkpoint 3: the advisor reviews before done; real problems send the lead back to work, once.
        // An answer that changed nothing (a question, a look around) has nothing to review.
        if (this.team && this.turnActed && this.doneReviews < 1 && !(signal && signal.aborted)) {
          this.doneReviews++;
          let review = "";
          try { review = await this.team.beforeDone(this.messages, signal); } catch (e) { if (e.name !== "AbortError") throw e; }
          if (review && !(signal && signal.aborted)) {
            this.messages.push({ role: "user", content: review });
            continue;
          }
        }
        this.onEvent({ type: "done", text: res.content });
        return { ok: true, content: res.content, stats: this.stats };
      }

      // Independent calls run together; the model gets them back in order.
      const results = await Promise.all(res.tool_calls.map(async (tc) => {
        let args = {};
        try { args = JSON.parse(tc.function.arguments || "{}"); }
        catch { return { tc, out: "ERROR: arguments were not valid JSON" }; }
        this.onEvent({ type: "tool", name: tc.function.name, args });
        this.stats.toolCalls++;
        if (!LOOK_ONLY.has(tc.function.name)) this.turnActed = true;
        let out = await this.execute(tc.function.name, args, { signal });
        if (this.callWatch) {
          const seen = this.callWatch.after(tc.function.name, args, out);
          if (seen.repeated) this.stats.guard.repeats++;
          out = seen.out;
        }
        this.onEvent({ type: "tool_result", name: tc.function.name, out });
        return { tc, out };
      }));

      // Team checkpoint 2: the same error twice brings the advisor in; its note rides on the last result.
      let teamNote = "";
      if (this.team && !(signal && signal.aborted)) {
        try { teamNote = await this.team.afterTools(results.map(({ tc, out }) => ({ name: tc.function.name, out })), this.messages, signal); }
        catch (e) { if (e.name !== "AbortError") throw e; }
      }
      results.forEach(({ tc, out }, i) => {
        this.messages.push({
          role: "tool",
          tool_call_id: tc.id || tc.function.name,
          content: String(out ?? "") + (teamNote && i === results.length - 1 ? `\n\n${teamNote}` : ""),
        });
      });

      // Interrupted while tools ran: every call has its answer (some of them
      // "interrupted"), and an assistant line closes the turn so the next user
      // message follows an assistant one, as every chat template expects.
      if (signal && signal.aborted) {
        this.messages.push({ role: "assistant", content: INTERRUPTED_NOTE });
        this.onEvent({ type: "interrupted" });
        return { ok: false, aborted: true, stats: this.stats };
      }
    }

    this.onEvent({ type: "error", text: `stopped after ${this.maxSteps} steps` });
    return { ok: false, error: "step limit reached", stats: this.stats };
  }
}

module.exports = { Agent, streamChat, buildSystem, systemSections, addNote, DEFAULT_SYSTEM, INTERRUPTED_NOTE, STUCK_NOTE };
