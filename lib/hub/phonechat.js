"use strict";
// The computer's model for ArcFlare Agent on the phone (lib/hub/ui/localai.js, "Model for this chat").
//
// The phone keeps the chat, shows every change and runs every tool; this only turns the messages it sends into one
// answer. Nothing is stored: an answer lives in memory until the phone has it, a minute at most. Owner accounts only
// (server.js), one answer at a time per account, and an answer nobody reads any more is stopped.
//
// With an Arc chosen for the chat the phone sends only the Arc's id. Its instructions are put before the messages here, each
// time, and never go to the phone (lib/arcs.js).
//
//   status()                      -> { model, running, arcs }   the model loaded now, if any, and the Arcs here: id, name, purpose
//   start(who, messages, max, { arc, tools })   -> { id }   tools: the messages describe the phone's own tools
//   read(who, id, after, waitMs)  -> { text, thinking, loading, done, error }   text: what came after `after` characters
//   stop(who, id) / stopAll()

const crypto = require("crypto");

const MAX_MESSAGES = 400;
const MAX_TOKENS = 4096;
const MAX_CHARS = 60000;       // of one answer
const MAX_WAIT_MS = 10000;     // of one read; the phone's own requests end at 30 s
const LEFT_MS = 60000;         // no read for this long: the phone is gone

const fail = (status, message) => Object.assign(new Error(message), { status });

/** The phone's messages, checked. Neighbours of one role become one message: many chat templates refuse two in a row. */
function clean(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > MAX_MESSAGES) throw fail(400, "messages must be a list");
  const out = [];
  messages.forEach((m, i) => {
    if (!m || typeof m.content !== "string" || !["system", "user", "assistant"].includes(m.role) || (m.role === "system" && i > 0)) throw fail(400, "each message needs a role and text");
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += "\n" + m.content;
    else out.push({ role: m.role, content: m.content });
  });
  return out;
}

class PhoneChat {
  constructor(o = {}) {
    this.backend = o.backend;
    this.loaded = o.status || (async () => ({ modelRef: null, running: false }));
    this.arcs = o.arcs || require("../arcs");
    this.models = o.models || (() => []);
    this.fetch = o.fetch || globalThis.fetch;
    this.leftMs = o.leftMs || LEFT_MS;
    this.jobs = new Map();
  }

  async status() {
    const s = await this.loaded();
    const arcs = this.arcs.all().map((a) => ({ id: a.id, name: a.name, focus: a.focus || "", description: a.description || "" }));
    return { model: s.modelRef || null, running: !!s.running, arcs };
  }

  start(who, messages, max, { arc = null, tools = false } = {}) {
    const msgs = clean(messages);
    const chosen = arc === null || arc === undefined || arc === "" ? null : typeof arc === "string" ? this.arcs.all().find((a) => a.id === arc) : undefined;
    if (chosen === undefined) throw fail(400, "That Arc is not on this computer any more. Choose another one in Chat options.");
    const maxTokens = Number.isInteger(max) && max > 0 ? Math.min(max, MAX_TOKENS) : 1024;
    // The phone asks again only after its last answer ended or was given up.
    for (const j of this.jobs.values()) if (j.who === who) this._drop(j);
    const job = { id: crypto.randomBytes(8).toString("hex"), who, text: "", thinking: false, loading: null, done: false, error: null, abort: new AbortController(), waiting: new Set(), timer: null };
    this.jobs.set(job.id, job);
    this._touch(job);
    this._run(job, msgs, maxTokens, chosen, tools === true);
    return { id: job.id };
  }

  async read(who, id, after, waitMs) {
    const job = this._job(who, id);
    const from = Number.isInteger(after) && after > 0 ? after : 0;
    this._touch(job);
    if (!job.done && job.text.length <= from && waitMs > 0) {
      await new Promise((resolve) => {
        const end = () => { clearTimeout(t); job.waiting.delete(end); resolve(); };
        const t = setTimeout(end, Math.min(waitMs, MAX_WAIT_MS));
        job.waiting.add(end);
      });
    }
    return { text: job.text.slice(from), thinking: job.thinking && !job.text, loading: job.loading, done: job.done, error: job.error };
  }

  stop(who, id) { this._drop(this._job(who, id)); return { ok: true }; }
  stopAll() { const n = [...this.jobs.values()].filter((j) => !j.done).length; for (const j of [...this.jobs.values()]) this._drop(j); return n; }

  _job(who, id) {
    const j = this.jobs.get(id);
    if (!j || j.who !== who) throw fail(404, "That answer is gone. Ask again.");
    return j;
  }
  _touch(job) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => this._drop(job), this.leftMs);
    if (job.timer.unref) job.timer.unref();
  }
  _drop(job) {
    clearTimeout(job.timer);
    this.jobs.delete(job.id);
    job.done = true;
    job.abort.abort();
    this._wake(job);
  }
  _wake(job) { for (const w of [...job.waiting]) w(); }

  // The Arc's instructions first, then what the phone says about its own tools and folders, which the Arc needs to use them.
  _withArc(arc, tools, messages, nCtx) {
    const mine = messages[0].role === "system" ? messages[0].content : "";
    const rest = messages.filter((m) => m.role !== "system");
    // In a window too small for the whole ArcProof guide the phone's short one serves.
    const small = nCtx && nCtx < require("../arcproof").ROOM;
    const system = this.arcs.compose(arc, tools ? { surface: "phone", extra: mine, nCtx, code: false } : { surface: "chat", nCtx, extra: small ? mine : "", message: require("../arcproof").requestOf(rest) });
    return [{ role: "system", content: system }, ...rest];
  }

  async _run(job, messages, maxTokens, arc, tools) {
    try {
      // The model in use now: a question from the phone does not swap an agent's model. With none in use, the Arc's own
      // base when it is here, else the computer's standard model.
      const now = await this.loaded();
      const base = !(now.running && now.modelRef) && arc ? this.arcs.pickBase(arc, { local: this.models() }).model : null;
      const be = await this.backend(now.running && now.modelRef ? { modelRef: now.modelRef } : base ? { modelRef: base.id } : {}, {
        onProgress: (p) => { job.loading = p && p.phase === "loading" ? Math.round(Number(p.pct) || 0) : null; },
      });
      job.loading = null;
      if (job.done) return;
      const s = { ...(be.sampling || {}), ...(arc && arc.sampling) };
      if (arc) messages = this._withArc(arc, tools, messages, be.nCtx);
      const res = await this.fetch(`http://127.0.0.1:${be.port}/v1/chat/completions`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: job.abort.signal,
        body: JSON.stringify({
          model: be.model, messages, max_tokens: maxTokens, stream: true,
          ...(typeof s.temperature === "number" ? { temperature: s.temperature } : {}),
          ...(typeof s.top_p === "number" ? { top_p: s.top_p } : {}),
          ...(typeof s.top_k === "number" ? { top_k: s.top_k } : {}),
        }),
      });
      if (!res.ok) {
        const why = await res.text().catch(() => "");
        throw new Error(/exceed_context_size|context size/i.test(why) ? "TOO_LONG" : `the model server answered ${res.status}`);
      }
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:") || line === "data: [DONE]") continue;
          let j;
          try { j = JSON.parse(line.slice(5)); } catch { continue; }
          const d = j && j.choices && j.choices[0] && j.choices[0].delta;
          if (!d) continue;
          if (d.reasoning_content) job.thinking = true;
          if (typeof d.content === "string" && d.content) { job.text += d.content; this._wake(job); }
        }
        if (job.text.length > MAX_CHARS) { job.abort.abort(); break; }
      }
    } catch (e) {
      if (!job.abort.signal.aborted) job.error = String((e && e.message) || e).slice(0, 300);
    }
    job.done = true;
    this._wake(job);
  }
}

module.exports = { PhoneChat, clean, MAX_TOKENS };
