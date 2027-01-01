// Runs local coding agents for the hub, in-process.
//
// The hub lets a phone drive agents that live on the computer. This file is the
// part that owns them: it validates where an agent may work, starts and stops
// them, keeps their event history for late-joining browsers, and turns every
// tool approval into a question somebody has to answer.
//
// Decisions worth knowing:
//
//   Folders are an allowlist. An agent's cwd must resolve (symlinks and ../
//   included) to somewhere inside one of the configured roots, checked again at
//   start, because a link can be swapped after create.
//
//   Approval is "ask" by default. Every bash/MCP call becomes an "approval"
//   event and waits for approve(); no answer within approveTimeoutMs is a deny,
//   and stop() denies everything pending. One agent at a time can be put in
//   YOLO mode (setYolo, owner accounts only, behind a warning on the phone):
//   its calls are approved at once, and each still appears as an
//   approval_resolved event with auto: true, so the transcript shows what ran.
//   The tools' own refusals (rm -rf / and the like) still apply. The host-only
//   `trusted` flag approves everything for every agent.
//
//   No model is started here. The model backend is injected (`backend(tier)`
//   returns a port/model), and so is the agent factory (`makeAgent`), which is
//   how tests run without a GPU. The real factory requires lib/agent lazily.
//
//   One turn at a time per agent. A second wake while a turn runs is rejected
//   with code "BUSY". Lining messages up is a separate, explicit call:
//   enqueue() keeps them on the agent record (up to MAX_QUEUE, saved with it)
//   and each one starts its own turn when the previous turn ends well. A failed
//   turn pauses the queue; the person's next message resumes it. Stop clears it.
//
//   start()/wake() return as soon as the turn is under way (status "running"),
//   not when it ends: an HTTP request must not hang for minutes. Follow it
//   through events, or await whenIdle(id).
//
// State: <dir>/agents.json (atomic, 0600) holds the agent records; conversations
// live in lib/agent/sessions so `arcflare agent --resume` can open them too.
// After a restart every agent is "stopped" (its process is gone); waking one
// resumes its saved conversation.

const { EventEmitter } = require("events");

// A model id as the hub lists them (`name:quant`, or `hf.co/org/name:quant` with slashes). The server also checks it is installed.
const validModel = (m) => typeof m === "string" && m.length > 0 && m.length <= 200 && !/\\|\.\./.test(m) && !/^\./.test(m);
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const sessions = require("../agent/sessions");
const router = require("./router");

const RING = 2000;
const RING_BYTES = 2 * 1024 * 1024; // 50 agents x 2000 events of 20 KB would otherwise be 2 GB

// YOLO mode keeps going on its own: the model is told it has permission, and a reply that ends by asking the
// person something is answered for them, a few times per message, so a phone user gets one "done" at the end.
const YOLO_NOTE = "[YOLO mode is on: you have permission to act without asking. Do not ask me for confirmation or to " +
  "choose between options; pick sensible defaults, say what you assumed, and keep working until the task is done.]";
const YOLO_CONTINUE = "Yes, go ahead. Use your best judgment for any choice, say what you assumed, and keep going until " +
  "the task is done. Don't ask me again unless you are truly blocked.";
const YOLO_MAX_CONTINUES = 3;
const MAX_QUEUE = 20;

/** Does this reply stop to ask the person something (rather than just offering more help at the end)? */
function asksToContinue(text) {
  const tail = String(text || "").trim().slice(-400);
  if (!tail) return false;
  if (/(anything else|any (other|further|more) questions|let me know if (you|there)|happy to help|hope (this|that) helps)[^?]*\??\s*$/i.test(tail)) return false;
  const lastLine = tail.split(/\n/).filter((l) => l.trim()).pop() || "";
  if (/\?\s*[*_`)"']*\s*$/.test(lastLine)) return true;
  return /\b(should i|shall i|do you want me to|would you like me to|want me to|which (one|option|approach) (do|would|should) you|let me know (which|whether|how|if i should)|please confirm|awaiting your)\b/i.test(tail);
}
const TIERS = router.TIERS;

function homeDir() {
  return process.env.ARCFLARE_HOME || path.join(os.homedir(), ".arcflare");
}

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * The real agent: tools, skills, project notes and undo checkpoints, as
 * lib/agent/run.js builds them. MCP comes from the hub's shared registry
 * (lib/hub/mcphub.js): only the servers switched on from the phone.
 */
function defaultMakeAgent(o) {
  const { Agent } = require("../agent/agent");
  const skills = require("../agent/skills").discover(o.cwd);
  const notes = require("../agent/notes").load(o.cwd);
  const { Checkpoints } = require("../agent/checkpoints");
  let team = null;
  if (o.team) {
    // Team mode: swarm and advisor picked from the installed models (or ~/.arcflare/team.json), on the helper server.
    const T = require("../agent/team");
    const all = require("../models").discover({ meta: true });
    const tcfg = T.loadConfig();
    const picked = o.team.pick || T.pick(all, o.team.modelRef, tcfg);
    const { swarm, advisor } = picked;
    if (!swarm || !advisor) throw fail("NO_TEAM", "Team mode needs a second, smaller model on the computer for the helpers (up to 7 GB); pull one or turn Team mode off");
    team = new T.Team({ helper: o.team.helper(), swarm, advisor, swarms: picked.swarms, advisors: picked.advisors, think: tcfg.think === true, cwd: o.cwd,
      roots: o.roots && o.roots.length ? o.roots : [o.cwd], onEvent: o.onEvent });
  }
  // The Arc chosen on the phone, if any: its instructions lead the system prompt. What the model file
  // declares for sampling still wins over the Arc's general setting.
  const arc = o.arc || null;
  return new Agent({
    port: o.port, model: o.model, cwd: o.cwd, nCtx: o.nCtx,
    sampling: arc ? { ...(arc.sampling || {}), ...(o.sampling || {}) } : o.sampling || null,
    systemPrompt: arc ? require("../arcs").compose(arc, { surface: "agent", nCtx: o.nCtx }) : undefined,
    // File tools stay inside the hub's allowed folders, not just the start folder.
    roots: o.roots && o.roots.length ? o.roots : [o.cwd],
    skills, projectNotes: notes.text, mcp: o.mcp || null,
    checkpoints: Checkpoints.load(path.join(o.oneTime ? oneTimeDir(o.sessionId) : sessions.folderFor(o.sessionId), "checkpoints.json")),
    approve: o.approve, onEvent: o.onEvent, team,
  });
}

const MAX_AGENTS = 50;
// A one-time agent deletes itself after this long with nothing happening, or the moment it is stopped.
const ONE_TIME_TTL_MS = 10 * 60 * 1000;
const MIN_TTL_MIN = 1, MAX_TTL_MIN = 240;
/**
 * Where a one-time agent keeps its undo snapshots: a scratch folder in this user's ArcFlare home, never the hub's
 * saved sessions. Not the shared OS temp folder: on a computer with several users, others could read the copies of
 * your files there, or plant the folder first.
 */
const oneTimeRoot = () => path.join(homeDir(), "onetime");
const oneTimeDir = (sessionId) => path.join(oneTimeRoot(), String(sessionId));
const MAX_APPROVAL_DETAIL = 8000;
// Fixed wording for start failures worth naming; the raw error text never reaches a phone.
const START_ERRORS = {
  SERVER_DOWN: "the model server did not start. On the computer, check that its port is free (Ollama uses the same default) and read the server log.",
  PORT_IN_USE: "another program on the computer (often Ollama) is using the model server's port. Stop it, or set another \"port\" in ~/.arcflare/config.json there.",
  NO_MODEL: "no local model was found on the computer",
};

class Supervisor extends EventEmitter {
  /**
   * @param {object} o
   * @param {string}   [o.dir]       state folder (default <home>/hub)
   * @param {string[]} o.roots       absolute folders agents may work in
   * @param {function} o.backend     async (tier) => {port, model, nCtx, modelRef, sampling}
   * @param {number}   [o.approveTimeoutMs]
   * @param {function} [o.now]
   * @param {function} [o.makeAgent] (opts) => agent-like; tests inject a fake
   * @param {boolean}  [o.trusted]   host-only: approve everything without asking
   * @param {object}   [o.mcp]       McpHub (lib/hub/mcphub.js): MCP servers for new agents
   * @param {function} [o.arc]       () => the Arc agents run under, or null
   */
  constructor(o = {}) {
    super();
    this.dir = o.dir || path.join(homeDir(), "hub");
    this.roots = (o.roots || []).map(String);
    this.backend = o.backend || null;
    this.approveTimeoutMs = o.approveTimeoutMs ?? 300000;
    this.stopWaitMs = o.stopWaitMs ?? 5000;
    this._finishing = new Map(); // id -> turn of a stopped agent that has not ended yet
    this.now = o.now || Date.now;
    this.makeAgent = o.makeAgent || defaultMakeAgent;
    this.trusted = o.trusted === true;
    this.mcpHub = o.mcp || null;
    // () => the Arc new agents run under, or null (lib/hub/settings.js).
    this.arc = typeof o.arc === "function" ? o.arc : () => null;
    this.file = path.join(this.dir, "agents.json");
    this.oneTimeTtlMs = o.oneTimeTtlMs ?? ONE_TIME_TTL_MS;
    this._ttl = new Map();     // id -> idle timer of a one-time agent
    // A one-time agent never outlives the hub: anything left in its scratch folder is from a crash.
    try { fs.rmSync(oneTimeRoot(), { recursive: true, force: true }); } catch { /* nothing there */ }
    // Older versions kept it in the shared temp folder: remove that one exact folder too (a symlink there goes, not its target).
    // shortcut: runs on every hub start and costs one rm of a folder that is normally absent; delete this line once nobody runs a release older than the one that first shipped it.
    try { fs.rmSync(path.join(require("os").tmpdir(), "arcflare-onetime"), { recursive: true, force: true }); } catch { /* not there, or not ours */ }
    this.agents = new Map();   // id -> record (persisted, except one-time agents)
    this.rt = new Map();       // id -> runtime (agent, approvals, ring, turn)
    this._load();
  }

  // ------------------------------------------------------------- persistence --

  _load() {
    let doc;
    try { doc = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { return; }
    for (const r of (doc && doc.agents) || []) {
      // Ids end up in file paths (sessions folder), so a hand-edited file must
      // not be able to point them elsewhere.
      if (!r || !/^[0-9a-f]{12}$/.test(String(r.id)) || !/^\d{8}-\d{4}-[0-9a-f]{6}$/.test(String(r.sessionId))) continue;
      // Whatever it was doing, the process that did it is gone.
      this.agents.set(r.id, { ...r, status: "stopped" });
    }
  }

  _save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ agents: [...this.agents.values()].filter((r) => !r.oneTime) }, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* Windows */ }
  }

  /** For paths nothing awaits: a throw would be an unhandled rejection that ends the hub, so tell the person instead. */
  _saveOrWarn(rec) {
    try { this._save(); } catch (e) {
      this._emit(rec.id, "error", { text: `could not save the agent list (${e.code || "error"}); changes since the last save are lost on restart` });
    }
  }

  _touch(rec) { rec.updatedAt = new Date(this.now()).toISOString(); }

  // ---------------------------------------------------------------- reading --

  _snap(rec) {
    const rt = this.rt.get(rec.id);
    const first = rt && rt.approvals.size ? rt.approvals.values().next().value : null;
    return {
      id: rec.id, name: rec.name, cwd: rec.cwd, tier: rec.tier, modelRef: rec.modelRef || null, model: rec.model || null,
      status: rec.status, createdAt: rec.createdAt, updatedAt: rec.updatedAt,
      lastText: rec.lastText || "",
      pendingApproval: first ? { id: first.id, kind: first.kind, detail: first.detail } : null,
      turns: rec.turns || 0,
      yolo: rec.yolo === true,
      team: rec.team === true,
      oneTime: rec.oneTime === true,
      ttlMinutes: rec.oneTime ? Math.round(this._ttlOf(rec) / 60000) : undefined,
      queue: Array.isArray(rec.queue) ? rec.queue.slice() : [],
    };
  }

  list() {
    return [...this.agents.values()]
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map((r) => this._snap(r));
  }

  get(id) {
    const r = this.agents.get(id);
    return r ? this._snap(r) : null;
  }

  _rec(id) {
    const r = this.agents.get(id);
    if (!r) throw fail("NOT_FOUND", "no such agent");
    return r;
  }

  history(id, afterSeq = 0) {
    this._rec(id);
    const rt = this.rt.get(id);
    const ring = rt ? rt.ring : (this._cold.get(id) || []);
    return ring.filter((e) => e.seq > afterSeq);
  }

  // ----------------------------------------------------------------- events --

  // History must outlive stop(): keep the ring of a stopped agent here.
  get _cold() { return this.__cold || (this.__cold = new Map()); }

  _emit(id, type, data = {}) {
    const rt = this.rt.get(id);
    // A removed agent's stopped turn can still report: its history must not come back.
    if (!rt && !this.agents.has(id)) return null;
    const ring = rt ? rt.ring : (this._cold.get(id) || this._cold.set(id, []).get(id));
    const seqs = this._seq || (this._seq = new Map());
    const seq = (seqs.get(id) || 0) + 1;
    seqs.set(id, seq);
    const ev = { seq, t: this.now(), type, ...data };
    ring.push(ev);
    if (ring.length > RING) ring.splice(0, ring.length - RING);
    // Byte total kept on the array (it moves between rt and _cold); keep at least the newest event.
    const sizes = ring.sizes || (ring.sizes = []);
    sizes.push(JSON.stringify(ev).length);
    ring.bytes = (ring.bytes || 0) + sizes[sizes.length - 1];
    while (sizes.length > ring.length) ring.bytes -= sizes.shift();
    let drop = 0;
    while (ring.bytes > RING_BYTES && ring.length - drop > 1) ring.bytes -= sizes[drop++];
    if (drop) { ring.splice(0, drop); sizes.splice(0, drop); }
    this.emit("event", { agentId: id, ...ev });
    if (type !== "removed") { const r = this.agents.get(id); if (r && r.oneTime) this._arm(r); }   // activity: not idle yet
    return ev;
  }

  // ------------------------------------------------------------ one-time --

  _ttlOf(rec) { return rec.ttlMs || this.oneTimeTtlMs; }

  /** (Re)start the idle clock of a one-time agent. */
  _arm(rec) {
    if (!rec.oneTime) return;
    const old = this._ttl.get(rec.id);
    if (old) clearTimeout(old);
    const t = setTimeout(() => { this._expire(rec.id).catch(() => {}); }, this._ttlOf(rec));
    if (t.unref) t.unref();
    this._ttl.set(rec.id, t);
  }

  /** The idle clock ran out. Busy or waiting on you is not idle; anything else is stopped and deleted. */
  async _expire(id) {
    const rec = this.agents.get(id);
    if (!rec || !rec.oneTime) return;
    const rt = this.rt.get(id);
    if (rt && (rt.turn || rt.booting || rt.approvals.size)) return this._arm(rec);
    try { await this.stop(id); } catch { /* stop() forgets a one-time agent even when it complains */ }
    if (this.agents.has(id)) this._forget(rec);
  }

  /** Take an agent out of the hub completely: the record, its event history, and every file kept for it. */
  _forget(rec) {
    const t = this._ttl.get(rec.id);
    if (t) clearTimeout(t);
    this._ttl.delete(rec.id);
    this._emit(rec.id, "removed", { oneTime: rec.oneTime === true });   // the phone hears it before the history goes
    this.agents.delete(rec.id);
    this._cold.delete(rec.id);
    if (this._seq) this._seq.delete(rec.id);
    this._eraseFiles(rec);
  }

  /** Delete the saved conversation, the undo snapshots and the one-time scratch folder of an agent. */
  _eraseFiles(rec) {
    const sid = String(rec.sessionId || "");
    if (!/^\d{8}-\d{4}-[0-9a-f]{6}$/.test(sid)) return;          // ids become paths: never trust an odd one
    try { fs.rmSync(sessions.fileFor(sid), { force: true }); } catch { /* already gone */ }
    try { fs.rmSync(sessions.folderFor(sid), { recursive: true, force: true }); } catch { /* already gone */ }
    try { fs.rmSync(oneTimeDir(sid), { recursive: true, force: true }); } catch { /* already gone */ }
  }

  _setStatus(rec, status) {
    if (rec.status === status) return;
    rec.status = status;
    this._touch(rec);
    this._emit(rec.id, "status", { status });
  }

  // ------------------------------------------------------------------ roots --

  /** Real path of `cwd` if it is a directory inside a root; throws BAD_CWD otherwise. */
  _checkCwd(cwd) {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw fail("BAD_CWD", "folder must be an absolute path");
    let real;
    try {
      real = fs.realpathSync(cwd);
      if (!fs.statSync(real).isDirectory()) throw new Error("not a directory");
    } catch { throw fail("BAD_CWD", "folder does not exist"); }
    for (const root of this.roots) {
      let r;
      try { r = fs.realpathSync(root); } catch { continue; }
      const rel = path.relative(r, real);
      if (rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))) return real;
    }
    throw fail("BAD_CWD", "folder is outside the allowed roots");
  }

  // ---------------------------------------------------------------- lifecycle --

  create({ name, cwd, tier, task, model, oneTime, ttlMinutes } = {}) {
    if (this.agents.size >= MAX_AGENTS) throw fail("LIMIT", `at most ${MAX_AGENTS} agents; remove one first`);
    const real = this._checkCwd(cwd);
    if (tier !== undefined && tier !== null && !TIERS.includes(tier)) throw fail("BAD_TIER", "unknown tier");
    if (model != null && !validModel(model)) throw fail("BAD_MODEL", "unknown model");
    const nm = String(name || path.basename(real)).trim().slice(0, 80) || path.basename(real);
    const t = task ? String(task).slice(0, 20000) : "";
    // No tier asked for: let the router decide, which never picks "hard" for ordinary work.
    const chosen = tier || router.classify(t).tier;
    const now = new Date(this.now()).toISOString();
    const rec = {
      id: crypto.randomBytes(6).toString("hex"), name: nm, cwd: real, tier: chosen,
      modelRef: null, model: model || null, status: "stopped", createdAt: now, updatedAt: now,
      lastText: "", turns: 0, sessionId: sessions.newId(new Date(this.now())),
      sessionCreated: now, task: t || undefined,
    };
    if (oneTime === true) {
      rec.oneTime = true;
      const m = Number(ttlMinutes);
      if (ttlMinutes != null && (!Number.isFinite(m) || m < MIN_TTL_MIN || m > MAX_TTL_MIN)) throw fail("BAD_TTL", `ttlMinutes must be ${MIN_TTL_MIN} to ${MAX_TTL_MIN}`);
      if (ttlMinutes != null) rec.ttlMs = Math.round(m * 60000);
    }
    this.agents.set(rec.id, rec);
    this._save();
    this._arm(rec);
    this._emit(rec.id, "status", { status: "stopped" });
    return this._snap(rec);
  }

  /**
   * Pin the agent to one installed model (null: back to its tier's model). A running agent is stopped so its next
   * message starts it on the new model; its conversation is kept. Refused mid-turn.
   */
  async setModel(id, model) {
    const rec = this._rec(id);
    if (model != null && !validModel(model)) throw fail("BAD_MODEL", "unknown model");
    const rt = this.rt.get(id);
    if (rt && (rt.turn || rt.booting)) throw fail("BUSY", "agent is busy; stop it or wait for the turn to end");
    rec.model = model || null;
    rec.updatedAt = new Date(this.now()).toISOString();
    if (rt) return this.stop(id, { keep: true });
    this._save();
    this._emit(rec.id, "status", { status: rec.status });
    return this._snap(rec);
  }

  async start(id, { task } = {}) {
    const rec = this._rec(id);
    if (!this.rt.has(id)) await this._boot(rec);
    else if (this.rt.get(id).booting) await this.rt.get(id).booting;
    const first = task !== undefined ? task : rec.task;
    if (first) {
      delete rec.task;
      this._save();
      this._beginTurn(rec, String(first));
    }
    return this._snap(rec);
  }

  /** Send now when the agent is free; otherwise line the message up behind the running turn. */
  async enqueue(id, text) {
    const rec = this._rec(id);
    if (typeof text !== "string" || !text.trim()) throw fail("BAD_REQUEST", "message is empty");
    const rt = this.rt.get(id);
    const free = !rt || (!rt.booting && !rt.turn && !(rt.agent && rt.agent.busy));
    if (free && !(rec.queue && rec.queue.length)) return { ...(await this.wake(id, text)), queued: false };
    if (!Array.isArray(rec.queue)) rec.queue = [];
    if (rec.queue.length >= MAX_QUEUE) throw fail("QUEUE_FULL", `the queue holds ${MAX_QUEUE} messages; wait for some to run`);
    rec.queue.push(text);
    this._touch(rec);
    this._save();
    this._emitQueue(rec);
    if (free) this._drain(rec);
    return { ...this._snap(rec), queued: true };
  }

  /** Drop one queued message (by position), or all of them. */
  unqueue(id, index) {
    const rec = this._rec(id);
    const q = Array.isArray(rec.queue) ? rec.queue : [];
    if (index === undefined || index === null) q.length = 0;
    else {
      if (!Number.isInteger(index) || index < 0 || index >= q.length) throw fail("BAD_REQUEST", "no such queued message");
      q.splice(index, 1);
    }
    rec.queue = q;
    this._touch(rec);
    this._save();
    this._emitQueue(rec);
    return this._snap(rec);
  }

  _emitQueue(rec, extra) {
    this._emit(rec.id, "queue", { items: Array.isArray(rec.queue) ? rec.queue.slice() : [], ...(extra || {}) });
  }

  /** Start the next queued message if the agent is free. A stopped agent is started for it. */
  _drain(rec) {
    if (!Array.isArray(rec.queue) || !rec.queue.length) return;
    const rt = this.rt.get(rec.id);
    if (rt && (rt.stopping || rt.turn || rt.booting)) return;
    const next = rec.queue.shift();
    this._saveOrWarn(rec);
    this._emitQueue(rec);
    this.wake(rec.id, next).catch(() => {
      // Could not start it: put it back at the front and leave the rest for the person.
      rec.queue.unshift(next);
      this._saveOrWarn(rec);
      this._emitQueue(rec, { paused: true });
    });
  }

  async wake(id, text) {
    const rec = this._rec(id);
    if (typeof text !== "string" || !text.trim()) throw fail("BAD_REQUEST", "message is empty");
    const rt = this.rt.get(id);
    if (rt && rt.booting) await rt.booting;
    else if (!rt) await this._boot(rec);
    this._beginTurn(rec, text);
    return this._snap(rec);
  }

  /** Build the agent for a stopped record. Concurrent callers share one boot. */
  async _boot(rec) {
    // A stopped agent whose turn ignored abort still writes the same session; do not run a second one beside it.
    if (this._finishing.has(rec.id)) throw fail("BUSY", "the agent is still finishing its last step");
    const rt = { agent: null, approvals: new Map(), ring: this._cold.get(rec.id) || [],
      turn: null, stopping: false, booting: null };
    this._cold.delete(rec.id);
    this.rt.set(rec.id, rt);
    rt.booting = (async () => {
      this._setStatus(rec, "starting");
      try {
        rec.cwd = this._checkCwd(rec.cwd);
        if (!this.backend) throw fail("NO_BACKEND", "no model backend configured");
        let teamPick = null;
        const bopts = {};
        if (rec.team === true) {
          // Helpers are restarted on demand; stopping them now lets the lead's memory be measured honestly.
          if (this._helper) this._helper.stop();
          bopts.reserveFor = (budget, lead) => {
            const T = require("../agent/team");
            teamPick = T.pick(require("../models").discover({ meta: true }), lead.id, T.loadConfig(), T.helperRoom(budget, require("../serve").gpuBytes(lead)));
            this._lastTeamPick = teamPick;
            return teamPick.reserve;
          };
        }
        const b = await this.backend(rec.model ? { modelRef: rec.model } : rec.tier, bopts);
        if (!b) throw fail("NO_BACKEND", "no model available for this tier");
        rec.modelRef = b.modelRef || b.model || null;
        // A server that will not connect is left out, not a reason to fail the agent.
        const mcp = this.mcpHub ? await this.mcpHub.registry().catch(() => null) : null;
        const agent = this.makeAgent({
          mcp,
          arc: this.arc(),
          port: b.port, model: b.model, nCtx: b.nCtx, sampling: b.sampling, cwd: rec.cwd,
          roots: this.roots, sessionId: rec.sessionId, oneTime: rec.oneTime === true,
          team: rec.team === true ? { modelRef: rec.modelRef, pick: teamPick || this._lastTeamPick || null, helper: () => this._teamHelper() } : null,
          approve: (kind, detail) => this._ask(rec, rt, kind, detail),
          onEvent: (ev) => this._onAgentEvent(rec, ev),
        });
        const doc = rec.oneTime ? null : sessions.load(rec.sessionId);
        if (doc && doc.messages && doc.messages.length) agent.loadConversation(doc.messages);
        if (rt.stopping) return;       // stop() arrived while the backend was loading
        rt.agent = agent;
        this._setStatus(rec, "idle");
      } catch (e) {
        this.rt.delete(rec.id);
        this._cold.set(rec.id, rt.ring);
        this._setStatus(rec, "error");
        this._emit(rec.id, "error", { text: ["BAD_CWD", "NO_BACKEND", "NO_TEAM"].includes(e.code) ? e.message : START_ERRORS[e.code] || "could not start the agent" });
        throw e;
      } finally { rt.booting = null; }
    })();
    await rt.booting;
    if (rt.stopping) throw fail("STOPPED", "agent was stopped");
  }

  _beginTurn(rec, text) {
    const rt = this.rt.get(rec.id);
    if (!rt || !rt.agent) throw fail("NOT_RUNNING", "agent is not running");
    if (rt.turn || rt.agent.busy) throw fail("BUSY", "agent is busy with another turn");
    this._setStatus(rec, "running");
    rec.lastText = "";
    rt.turn = this._runTurn(rec, rt, text).finally(() => {
      if (this.rt.get(rec.id) !== rt) return;
      rt.turn = null;
      if (rt.stopping || !Array.isArray(rec.queue) || !rec.queue.length) return;
      if (rt.lastOk === false) this._emitQueue(rec, { paused: true });   // a failed turn holds the line
      else this._drain(rec);
    });
  }

  async _runTurn(rec, rt, text) {
    const agent = rt.agent;
    this._emit(rec.id, "user", { text: String(text).slice(0, 20000) });
    let res = null, err = null;
    let send = rec.yolo === true ? `${text}\n\n${YOLO_NOTE}` : text;
    for (let round = 0; ; round++) {
      res = null;
      try {
        if (agent.checkpoints && agent.checkpoints.begin) agent.checkpoints.begin(send);
        res = await agent.send(send, round > 0 ? { plan: false } : undefined);
      } catch (e) { err = e; }
      finally { try { if (agent.checkpoints && agent.checkpoints.end) agent.checkpoints.end(); } catch {} }
      this._saveSession(rec, agent);
      if (rt.stopping || this.rt.get(rec.id) !== rt) return;   // stop() owns the wrap-up
      const said = res && typeof res.content === "string" ? res.content : "";
      // YOLO: a reply that stops to ask is answered here, so the agent keeps working; the phone hears once, at the end.
      if (err || !res || res.ok === false || rec.yolo !== true || round >= YOLO_MAX_CONTINUES || !asksToContinue(said)) break;
      this._emit(rec.id, "auto_continue", { text: YOLO_CONTINUE, round: round + 1, asked: said.slice(-300) });
      send = YOLO_CONTINUE;
    }
    rec.turns = (rec.turns || 0) + 1;
    const ok = !err && (!res || res.ok !== false);
    rt.lastOk = ok;
    const out = res && typeof res.content === "string" ? res.content : "";
    if (err) this._emit(rec.id, "error", { text: "the turn failed" });
    if (out) rec.lastText = out.slice(0, 500);
    this._emit(rec.id, "turn_end", { ok, ...(out ? { text: out.slice(0, 20000) } : {}) });
    this._setStatus(rec, "idle");
    this._touch(rec);
    this._saveOrWarn(rec);
  }

  _saveSession(rec, agent) {
    if (rec.oneTime) return;       // a one-time agent leaves nothing behind
    try {
      sessions.save({
        id: rec.sessionId, cwd: rec.cwd, model: agent.model || null, modelRef: rec.modelRef,
        created: rec.sessionCreated, messages: agent.conversation(),
      });
    } catch { /* a full disk should not end the agent */ }
  }

  /** Agent events in, hub events out (shape shared with the /rc relay). */
  _onAgentEvent(rec, ev) {
    if (ev.type === "team") {
      const { type, ...rest } = ev;
      return this._emit(rec.id, "team", rest);
    }
    if (ev.type === "tool_result") {
      const out = String(ev.out || "");
      return this._emit(rec.id, "tool_result", { name: ev.name, line: out.split("\n")[0].slice(0, 200), error: out.startsWith("ERROR") });
    }
    const m = require("../rc").toRemote(ev);
    if (!m || m.type === "note") return;
    const { type, ...rest } = m;
    if (type === "tool_result") return;
    this._emit(rec.id, type, rest);
  }

  async stop(id, { clearQueue = false, keep = false } = {}) {
    const rec = this._rec(id);
    if (clearQueue && Array.isArray(rec.queue) && rec.queue.length) {
      rec.queue = [];
      this._save();
      this._emitQueue(rec);
    }
    const rt = this.rt.get(id);
    if (!rt) {
      if (rec.status !== "stopped") this._setStatus(rec, "stopped");
      const snap = this._snap(rec);
      if (rec.oneTime && !keep) this._forget(rec);       // a one-time agent ends when it is stopped
      return snap;
    }
    rt.stopping = true;
    this._denyAll(rec, rt, "stopped");       // unblock tools waiting on a human first
    if (rt.agent) rt.agent.abort();
    const turn = rt.turn;
    if (turn) {
      let t;
      const ended = await Promise.race([turn.then(() => true, () => true), new Promise((r) => { t = setTimeout(() => r(false), this.stopWaitMs); })]);
      clearTimeout(t);
      if (!ended) {
        this._finishing.set(id, turn);
        const done = () => { if (this._finishing.get(id) === turn) this._finishing.delete(id); };
        turn.then(done, done);
      }
    }
    if (rt.booting) await rt.booting.catch(() => {});
    if (rt.agent) this._saveSession(rec, rt.agent);
    this.rt.delete(id);
    this._cold.set(id, rt.ring);
    this._setStatus(rec, "stopped");
    this._save();
    this._releaseHelper();
    const snap = this._snap(rec);
    if (rec.oneTime && !keep) this._forget(rec);         // a one-time agent ends when it is stopped
    return snap;
  }

  async remove(id) {
    const rec = this._rec(id);
    await this.stop(id, { keep: true });
    this._forget(rec);
    this._save();
  }

  async stopAll() {
    await Promise.all([...this.rt.keys()].map((id) => this.stop(id).catch(() => {})));
    for (const rec of [...this.agents.values()]) if (rec.oneTime) this._forget(rec);
    if (this._helper) this._helper.stop();
  }

  /** Resolves when the agent's current turn (if any) is over. */
  async whenIdle(id) {
    this._rec(id);
    const rt = this.rt.get(id);
    if (rt && rt.booting) await rt.booting.catch(() => {});
    if (rt && rt.turn) await rt.turn;
  }

  // -------------------------------------------------------------- approvals --

  _ask(rec, rt, kind, detail) {
    if (this.trusted) return Promise.resolve(true);
    if (rt.stopping) return Promise.resolve(false);
    if (rec.yolo === true) {
      // Approved without asking, but never silently: the event carries what ran.
      const id = crypto.randomBytes(6).toString("hex");
      this._emit(rec.id, "approval_resolved", { id, allow: true, auto: true, reason: "YOLO mode", kind: String(kind), detail: String(detail).slice(0, MAX_APPROVAL_DETAIL) });
      return Promise.resolve(true);
    }
    const id = crypto.randomBytes(6).toString("hex");
    // The person approving must see all of what runs. A model can pad a command
    // so the harmful part sits past a cut-off, so never truncate: show it whole,
    // and refuse what is too long to read on a phone.
    const full = String(detail);
    if (full.length > MAX_APPROVAL_DETAIL) {
      const aid = crypto.randomBytes(6).toString("hex");
      this._emit(rec.id, "approval_resolved", { id: aid, allow: false, reason: "too long to review safely" });
      return Promise.resolve(false);
    }
    const shown = full;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this._settle(rec, rt, id, false, "timed out"), this.approveTimeoutMs);
      rt.approvals.set(id, { id, kind: String(kind), detail: shown, timer, resolve });
      this._setStatus(rec, "waiting_approval");
      this._emit(rec.id, "approval", { id, kind: String(kind), detail: shown });
    });
  }

  _settle(rec, rt, approvalId, allow, reason) {
    const p = rt.approvals.get(approvalId);
    if (!p) return false;
    rt.approvals.delete(approvalId);
    clearTimeout(p.timer);
    this._emit(rec.id, "approval_resolved", { id: approvalId, allow, ...(reason ? { reason } : {}) });
    if (!rt.approvals.size && rec.status === "waiting_approval") if (!rt.stopping) this._setStatus(rec, "running");
    p.resolve(allow);
    return true;
  }

  _denyAll(rec, rt, reason) {
    for (const id of [...rt.approvals.keys()]) this._settle(rec, rt, id, false, reason);
  }

  /**
   * Team mode for one agent: helper models and an advisor work with it (lib/agent/team.js). Slower answers,
   * more memory. A running agent is stopped so its next message starts it with the team; its conversation is kept.
   */
  async setTeam(id, on) {
    const rec = this._rec(id);
    const rt = this.rt.get(id);
    if (rt && (rt.turn || rt.booting)) throw fail("BUSY", "agent is busy; wait for the turn to end or stop it");
    rec.team = on === true;
    rec.updatedAt = new Date(this.now()).toISOString();
    this._save();
    this._emit(rec.id, "team_mode", { on: rec.team });
    if (rt) return this.stop(id, { keep: true });
    return this._snap(rec);
  }

  /** The helper model server, shared by every Team agent; started on first use. */
  _teamHelper() {
    if (!this._helper) {
      const { HelperServer } = require("../agent/team");
      let exe = null;
      try { const cfg = require("../serve").loadConfig(); exe = require("../engine").findServer(cfg.llamaServer, cfg.backend); } catch { exe = null; }
      this._helper = new HelperServer({ exe, logFile: path.join(this.dir, "team-helper.log") });
    }
    return this._helper;
  }

  /** Free the helper's memory once no running agent is in Team mode. */
  _releaseHelper() {
    if (!this._helper) return;
    const teamLive = [...this.rt.keys()].some((id) => { const r = this.agents.get(id); return r && r.team === true; });
    if (!teamLive) this._helper.stop();
  }

  /** YOLO mode for one agent: approve its calls without asking. Turning it on also approves what is waiting now. */
  setYolo(id, on) {
    const rec = this._rec(id);
    rec.yolo = on === true;
    rec.updatedAt = new Date(this.now()).toISOString();
    this._save();
    this._emit(rec.id, "yolo", { on: rec.yolo });
    const rt = this.rt.get(id);
    if (rec.yolo && rt) for (const aid of [...rt.approvals.keys()]) this._settle(rec, rt, aid, true, "YOLO mode");
    return this._snap(rec);
  }

  approve(id, approvalId, allow) {
    const rec = this._rec(id);
    const rt = this.rt.get(id);
    if (!rt) return false;
    return this._settle(rec, rt, String(approvalId), allow === true, allow === true ? undefined : "denied");
  }
}

module.exports = { Supervisor, defaultMakeAgent, oneTimeDir, ONE_TIME_TTL_MS, RING, asksToContinue, YOLO_MAX_CONTINUES, MAX_QUEUE };
