"use strict";
// Real calls to the phone app: it rings like any call, also when the app is closed or the phone is locked, and then
// both sides talk freely. (lib/hub/calls.js is the older kind: turn by turn, and only while the app is running.)
//
//   this hub --encrypted wake-up--> arcflare.net/api/call --> Google's push service --> the phone rings
//   the phone --WebSocket /api/live/<id>, home network first, else ArcFlare Connect--> this hub <--> livecall.py
//
// Who can take a call: only a phone that an owner switched calls on for, over the paired tunnel (register). The phone
// makes a 32-byte key then. The wake-up is encrypted with it, so arcflare.net and Google see that a call comes and
// nothing else. Each connection has its own keys, made from that key and a random number from each side, so a recorded
// connection is worth nothing later. A socket that does not prove the key within HELLO_MS is closed.
//
// On the socket (binary messages): the hub sends 16 random bytes, the phone 16 of its own. After that every message is
// AES-256-GCM(one byte of type + data) with a counter as nonce, its own key for each direction:
//   phone -> hub   j {"t":"ringing" | "answer" | "decline" | "end"}   a voice (16 kHz, 16-bit mono)
//                  v what the camera shows now (JPEG, about one a second), empty when it is switched off
//   hub -> phone   j {"t":"ok", "answered", "video"} | {"t":"video"} (the model can see)
//                  | {"t":"up"} (a call that the phone made is taken) | {"t":"end", "why"}      a voice (24 kHz)   f drop what is not played yet
// shortcut: sound is not compressed (about 5 MB a minute), use Opus when people call over mobile data a lot.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const PUSH_URL = process.env.ARCFLARE_PUSH_URL || "https://arcflare.net/api/call";
const RING_MS = 45_000;
const MAX_CALL_MS = 15 * 60_000;
const HELLO_MS = 5_000;
const LOST_MS = 35_000;        // a phone that lost the line has this long to come back
const KEEP_OUT = 2500;         // messages with the voice kept for it, 50 a second
const START_MS = 90_000;       // the speech models load, the model answers (up to 30 s), and the first line is made
const MAX_MSG = 64 * 1024;
const MAX_SAY = 1000;
const MAX_CONTEXT = 20_000;
const MAX_ABOUT = 6000;
const KEEP = 20;
const ID_RE = /^[0-9a-f]{16}$/;
const ENDED = ["ended", "declined", "missed", "failed"];
const NOTE = "Speech recognition can be wrong. A spoken yes is not an approval for money or for deleting.";

const err = (status, message) => Object.assign(new Error(message), { status });
const hkdf = (key, salt, info) => Buffer.from(crypto.hkdfSync("sha256", key, salt, info, 32));

/** The wake-up for one phone: base64(nonce + AES-256-GCM(JSON)). */
function sealPush(key, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", hkdf(key, Buffer.alloc(0), "arcflare push"), iv);
  return Buffer.concat([iv, c.update(JSON.stringify(obj), "utf8"), c.final(), c.getAuthTag()]).toString("base64");
}

/** One direction of a connection: messages are numbered, so none can be repeated, left out or swapped. */
class Lane {
  constructor(key) { this.key = key; this.n = 0n; }
  iv() { const b = Buffer.alloc(12); b.writeBigUInt64BE(this.n++, 4); return b; }
  seal(type, data) {
    const c = crypto.createCipheriv("aes-256-gcm", this.key, this.iv());
    return Buffer.concat([c.update(type), c.update(data), c.final(), c.getAuthTag()]);
  }
  open(msg) {
    if (msg.length < 17) throw new Error("short");
    const d = crypto.createDecipheriv("aes-256-gcm", this.key, this.iv());
    d.setAuthTag(msg.subarray(-16));
    const p = Buffer.concat([d.update(msg.subarray(0, -16)), d.final()]);
    return { type: String.fromCharCode(p[0]), data: p.subarray(1) };
  }
}
const lanes = (key, id, hubRandom, phoneRandom) => {
  const salt = Buffer.concat([hubRandom, phoneRandom]);
  return { up: new Lane(hkdf(key, salt, `arcflare call ${id} up`)), down: new Lane(hkdf(key, salt, `arcflare call ${id} down`)) };
};

/** The hub's side of a WebSocket: whole binary messages, ping and close. That is all the app uses. */
class Socket {
  constructor(req, socket, head, onMessage, onClose) {
    this.s = socket;
    this.closed = false;
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay(true);
    socket.setTimeout(30_000, () => this.close());
    let buf = Buffer.alloc(0);
    const take = (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (!this.closed && buf.length >= 2) {
        let len = buf[1] & 127, at = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
        if (len === 127 || len > MAX_MSG || !(buf[1] & 128) || !(buf[0] & 128)) return this.close();   // too long, not masked, or in pieces
        if (buf.length < at + 4 + len) return;
        const mask = buf.subarray(at, at + 4), data = Buffer.from(buf.subarray(at + 4, at + 4 + len)), op = buf[0] & 15;
        for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
        buf = buf.subarray(at + 4 + len);
        if (op === 2) onMessage(data);
        else if (op === 9) this._frame(10, data);
        else if (op !== 10) return this.close();
      }
    };
    socket.on("data", take);
    socket.on("error", () => {});
    socket.on("close", () => { this.closed = true; onClose(); });
    if (head.length) queueMicrotask(() => take(head));   // later, so that the caller has this socket first
  }
  _frame(op, data) {
    if (this.closed || this.s.destroyed) return;
    const h = data.length < 126 ? Buffer.from([128 | op, data.length]) : Buffer.from([128 | op, 126, data.length >> 8, data.length & 255]);
    this.s.write(Buffer.concat([h, data]));
  }
  send(data) { this._frame(2, data); }
  close() { if (this.closed) return; this._frame(8, Buffer.alloc(0)); this.closed = true; this.s.end(); setTimeout(() => this.s.destroy(), 1000).unref(); }
}

class LiveCalls {
  /**
   * @param {object} o
   * @param {string}   o.dir      the hub's folder: phones in <dir>/call-phones.json, finished calls in <dir>/calls/<id>
   * @param {function} o.urls     () => the addresses where a phone reaches this hub, best first (ws:// or wss://)
   * @param {function} o.worker   () => { cmd, args, config }: how to start livecall.py; throws when calls are not set up
   * @param {function} o.brain    async () => { brain, model }: the local model that talks
   * @param {function} [o.facts]  async () => what every call may know: the day, versions
   * @param {function} [o.search] async (words) => what the web says, as text
   * @param {function} [o.allows] HubSettings.phoneAllows (mute and hours)
   * @param {function} [o.paired] (deviceId) => false when that phone is no longer paired
   */
  constructor({ dir, urls, worker, brain, facts = async () => "", search = async () => "There is no web search.", allows = () => ({ ring: true }), paired = () => true, fetchImpl = fetch, log = () => {}, ringMs = RING_MS, lostMs = LOST_MS }) {
    Object.assign(this, { dir, urls, worker, brain, facts, search, allows, paired, fetchImpl, log, ringMs, lostMs });
    this.file = path.join(dir, "call-phones.json");
    this.call = null;
    this.calls = new Map();
  }

  // ---- phones ----

  phones() {
    try { const j = JSON.parse(fs.readFileSync(this.file, "utf8")); return j && typeof j === "object" ? j : {}; } catch { return {}; }
  }
  _savePhones(p) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file + ".tmp", JSON.stringify(p), { mode: 0o600 });
    fs.renameSync(this.file + ".tmp", this.file);
  }
  /** The app, over the paired tunnel: this phone takes calls. token: where Google's push service finds it. */
  register(deviceId, { token, key } = {}) {
    if (typeof token !== "string" || !/^[\w:.-]{20,4096}$/.test(token)) throw err(400, "token required");
    if (typeof key !== "string" || Buffer.from(key, "base64").length !== 32) throw err(400, "key is 32 bytes as base64");
    this._savePhones({ ...this.phones(), [deviceId]: { token, key } });
    return { on: true };
  }
  forget(deviceId) {
    const p = this.phones();
    delete p[deviceId];
    this._savePhones(p);
    return { on: false };
  }

  // ---- the computer's side ----

  /** The person calls from the app on this phone. Returns what the phone needs to connect, closed with its own key. */
  dial(deviceId) {
    const phone = this.phones()[deviceId];
    if (!phone) throw err(409, "Switch on Calls from your computer first");
    const old = this.call;
    if (old && old.answeredBy === deviceId && !old.sockets.has(deviceId)) this._end(old, "ended", "the connection to the phone was lost");   // they call again instead
    const c = this._begin([[deviceId, phone]], { say: "Hi. What can I do for you?", dialed: true });
    return { data: sealPush(Buffer.from(phone.key, "base64"), { id: c.id, from: c.from, kind: c.kind, urls: this._where(c) }) };
  }

  /** Rings. say: the first line. context: what the call is about, for the model. */
  async start({ say, context = "", from, kind = "check" } = {}) {
    if (typeof say !== "string" || !say.trim() || say.length > MAX_SAY) throw err(400, `say is required, up to ${MAX_SAY} characters: the first line of the call`);
    if (typeof context !== "string" || context.length > MAX_CONTEXT) throw err(400, `context is text, up to ${MAX_CONTEXT} characters`);
    if (kind !== "check" && kind !== "emergency") throw err(400, "kind is check or emergency");
    const ok = kind === "emergency" ? { ring: true } : this.allows();
    if (!ok.ring) throw err(409, `The phone was not rung: ${ok.why}.`);
    const phones = Object.entries(this.phones()).filter(([d]) => this.paired(d));
    if (!phones.length) throw err(409, "No phone takes calls yet. In the ArcFlare app: Tools, Calls from your computer");
    return { id: this._begin(phones, { say: say.trim(), context, from, kind }).id };
  }

  _begin(phones, { say, context = "", from, kind = "check", dialed = false }) {
    if (this.call) throw err(429, "The phone is already in a call");
    const w = this.worker();
    const c = this.call = {
      id: crypto.randomBytes(8).toString("hex"), from: String(from || "Your computer").slice(0, 60), kind, dialed, status: "starting", why: null,
      started: Date.now(), rung: Date.now(), turns: [], saying: [], log: [], out: [], outN: 0, heard: 0, phones: new Map(phones.map(([d, p]) => [d, Buffer.from(p.key, "base64")])), sockets: new Map(),
      answeredBy: null, reached: false, version: 0, waiters: new Set(), timer: null,
    };
    this.calls.set(c.id, c);
    for (const id of [...this.calls.keys()].slice(0, -KEEP)) this.calls.delete(id);
    this._timer(c, START_MS, () => this._end(c, "failed", "the speech models or the model did not start in time"));
    this._startWorker(c, w, say, context, phones);
    return c;
  }

  async _startWorker(c, w, say, context, phones) {
    try {
      const [b, facts] = await Promise.all([this.brain(), this.facts().catch(() => "")]);
      if (ENDED.includes(c.status)) return;
      const p = c.worker = spawn(w.cmd, w.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let errText = "", buf = Buffer.alloc(0);
      p.stderr.on("data", (d) => { errText = (errText + d).slice(-2000); });
      p.stdin.on("error", () => {});
      p.on("error", (e) => this._end(c, "failed", e.message));
      p.on("exit", () => this._end(c, "failed", "the voice stopped: " + errText.trim().split("\n").pop()));
      p.stdout.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        while (buf.length >= 5) {
          const len = buf.readUInt32BE(1);
          if (buf.length < 5 + len) return;
          this._fromWorker(c, String.fromCharCode(buf[0]), buf.subarray(5, 5 + len), phones);
          buf = buf.subarray(5 + len);
        }
      });
      this._toWorker(c, "c", Buffer.from(JSON.stringify({ ...w.config, ...b, say, context, facts: facts + this._about(), dialed: c.dialed })));
    } catch (e) { this._end(c, "failed", e.message); }
  }

  /** What a program of the owner wants said about every call, such as which tasks it takes from one. It reads the talk in calls/<id>/transcript.json. */
  _about() {
    try { return "\n\n" + fs.readFileSync(path.join(this.dir, "call-about.txt"), "utf8").slice(0, MAX_ABOUT); } catch { return ""; }
  }

  _toWorker(c, type, data = Buffer.alloc(0)) {
    if (!c.worker || !c.worker.stdin.writable) return;
    const h = Buffer.alloc(5);
    h.write(type, 0, "latin1");
    h.writeUInt32BE(data.length, 1);
    c.worker.stdin.write(Buffer.concat([h, data]));
  }

  _fromWorker(c, type, data, phones) {
    if (ENDED.includes(c.status)) return;
    if (type === "r") this._ready(c, phones);
    else if (type === "q") this._search(c, JSON.parse(data));
    else if (type === "a" || type === "f") { if (type === "f") this._log(c, "the voice stopped for them"); this._toPhone(c, c.answeredBy, type, data); }
    else if (type === "v") { c.video = true; for (const s of c.sockets.values()) this._json(s, { t: "video" }); }   // the model can see: the phone offers its camera
    else if (type === "l") this._log(c, JSON.parse(data));
    else if (type === "s") { c.saying.push(JSON.parse(data)); this._log(c, "a sentence began"); }   // a sentence begins; it is a turn of its own ("t") later
    else if (type === "t") { const t = JSON.parse(data); if (t.who === "agent") c.saying.shift(); c.turns.push(t); this._changed(c); }
    else if (type === "h") this._end(c, c.status === "starting" ? "failed" : "ended", JSON.parse(data).why);
  }

  /** The voice and the model are there. */
  _ready(c, phones) {
    if (!c.dialed) return this._ring(c, phones);
    c.status = "ringing";
    if (c.answeredBy) this._talk(c);
    else this._timer(c, this.ringMs, () => this._end(c, "missed", "the phone did not connect"));
  }

  async _search(c, words) {
    this._log(c, "a web search");
    let text;
    try { text = await this.search(words); } catch (e) { text = "The search did not work: " + e.message; }
    this._toWorker(c, "q", Buffer.from(JSON.stringify({ words, text })));
  }

  _where(c) { return this.urls().map((u) => `${u}/api/live/${c.id}`); }

  async _ring(c, phones) {
    c.status = "ringing";
    this._log(c, "the wake-up goes out");
    this._changed(c);
    this._timer(c, this.ringMs, () => this._end(c, "missed", c.reached ? "no answer" : "the phone was not reached: it is off, offline, or cannot reach this computer"));
    const urls = this._where(c);
    const sent = await Promise.all(phones.map(async ([device, p]) => {
      const body = JSON.stringify({ token: p.token, data: sealPush(Buffer.from(p.key, "base64"), { id: c.id, from: c.from, kind: c.kind, urls, until: Date.now() + this.ringMs }) });
      try {
        const r = await this.fetchImpl(PUSH_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal: AbortSignal.timeout(15_000) });
        if (r.ok) return null;
        if (r.status === 410) this.forget(device);   // the app was removed from that phone
        return (await r.json().catch(() => ({}))).error || `arcflare.net answered ${r.status}`;
      } catch (e) { return e.message; }
    }));
    if (!c.reached && sent.every(Boolean)) this._end(c, "failed", "the wake-up could not be sent: " + sent[0]);
  }

  end(id) {
    const c = this.calls.get(String(id));
    if (!c) throw err(404, "No such call");
    this._end(c, c.answeredBy ? "ended" : "missed", "the computer hung up");
    return this.view(c);
  }

  async wait(id, version, ms) {
    const c = this.calls.get(String(id));
    if (!c) return null;
    if (c.version <= version && ms > 0) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(t); c.waiters.delete(done); resolve(); };
        const t = setTimeout(done, ms);
        c.waiters.add(done);
      });
    }
    return this.view(c);
  }

  view(c) { return { id: c.id, from: c.from, kind: c.kind, status: c.status, done: ENDED.includes(c.status), why: c.why, version: c.version, turns: c.turns, note: NOTE }; }

  // ---- the phone's side ----

  /** An HTTP upgrade for /api/live/<id>. Anything else, and any call that is not under way, is dropped without a word. */
  upgrade(req, socket, head) {
    const m = /^\/api\/live\/([0-9a-f]{16})$/.exec(req.url || "");
    const c = this.call;
    if (!m || !c || m[1] !== c.id || !(c.dialed ? ["starting", "ringing", "talking"] : ["ringing", "talking"]).includes(c.status) || c.sockets.size + (c.strangers || 0) >= 8 ||
        String(req.headers.upgrade).toLowerCase() !== "websocket" || !req.headers["sec-websocket-key"]) { socket.on("error", () => {}); return socket.destroy(); }
    const hubRandom = crypto.randomBytes(16);
    let phoneRandom = null, me = null;
    c.strangers = (c.strangers || 0) + 1;
    const known = () => { clearTimeout(hello); c.strangers--; };
    const ws = new Socket(req, socket, head, (msg) => {
      if (ENDED.includes(c.status)) return ws.close();
      try {
        if (!phoneRandom) { if (msg.length !== 16) return ws.close(); phoneRandom = msg; return; }
        if (!me) {
          // Which phone is it? The one whose key opens this message.
          for (const [device, key] of c.phones) {
            const l = lanes(key, c.id, hubRandom, phoneRandom);
            let first;
            try { first = l.up.open(msg); } catch { continue; }
            me = { device, ws, by: req.headers["cf-ray"] ? "through the tunnel" : "directly", ...l };
            known();
            this._joined(c, me, first);
            return;
          }
          return ws.close();
        }
        this._fromPhone(c, me, me.up.open(msg));
      } catch { ws.close(); }
    }, () => { if (!me) known(); else this._left(c, me); });
    const hello = setTimeout(() => ws.close(), HELLO_MS);
    ws.send(hubRandom);
  }

  _joined(c, me, first) {
    if (c.answeredBy && c.answeredBy !== me.device) return this._elsewhere(me);
    const old = c.sockets.get(me.device);
    c.sockets.set(me.device, me);
    if (old) old.ws.close();
    c.reached = true;
    if (c.answeredBy) this._timer(c, c.started + MAX_CALL_MS - Date.now(), () => this._end(c, "ended", "the longest time for a call"));
    this._log(c, `the phone is on the line, ${me.by}`);
    this._json(me, { t: "ok", answered: c.answeredBy === me.device, video: !!c.video });
    if (c.dialed && c.status === "talking") this._json(me, { t: "up" });   // it was away when the talk began
    this._fromPhone(c, me, first);
  }

  _left(c, me) {
    if (c.sockets.get(me.device) !== me) return;
    c.sockets.delete(me.device);
    this._log(c, "the phone left the line");
    if (c.answeredBy === me.device && !ENDED.includes(c.status)) this._timer(c, this.lostMs, () => this._end(c, "ended", "the connection to the phone was lost"));
  }

  _fromPhone(c, me, { type, data }) {
    if (type === "a") {
      if (c.answeredBy !== me.device || data.length % 2) return;
      const now = Date.now();   // a piece comes every 20 ms
      if (c.heard && now - c.heard > 500) this._log(c, `nothing came from the phone for ${((now - c.heard) / 1000).toFixed(1)} s`);
      c.heard = now;
      return this._toWorker(c, "a", data);
    }
    // A picture of the phone's camera, or nothing when it was switched off. It goes to the model and is never kept.
    if (type === "v") { if (c.video && c.answeredBy === me.device) this._toWorker(c, "v", data); return; }
    if (type !== "j") return;
    const { t, got } = JSON.parse(data);
    if (t === "answer" && !c.answeredBy) {
      c.answeredBy = me.device;
      for (const [d, s] of [...c.sockets]) if (d !== me.device) { c.sockets.delete(d); this._elsewhere(s); }
      if (c.status === "ringing") this._talk(c);   // a phone that calls us can be faster than the model
    } else if (t === "answer" && c.answeredBy === me.device && Number.isInteger(got)) {   // it is back: what it missed of the voice
      for (const o of c.out) if (o.n > got) me.ws.send(me.down.seal(o.type, o.data));
    } else if (t === "decline" && !c.answeredBy) this._end(c, "declined", "the user declined");
    else if (t === "end" && c.answeredBy === me.device) this._end(c, "ended", "the user hung up");
  }

  _talk(c) {
    c.status = "talking";
    c.started = Date.now();
    this._timer(c, MAX_CALL_MS, () => this._end(c, "ended", "the longest time for a call"));
    this._log(c, "answered");
    this._toWorker(c, "g");
    this._changed(c);
    if (c.dialed) { const s = c.sockets.get(c.answeredBy); if (s) this._json(s, { t: "up" }); }
  }

  /** The voice ("a"), or that the phone drops what it has not played ("f"). Numbered and kept, for a phone that loses the line. */
  _toPhone(c, device, type, data) {
    if (type === "f") c.out = [];
    c.out.push({ n: ++c.outN, type, data });
    if (c.out.length > KEEP_OUT) c.out.shift();
    const s = c.sockets.get(device);
    if (s) s.ws.send(s.down.seal(type, data));
  }
  _json(s, obj) { s.ws.send(s.down.seal("j", Buffer.from(JSON.stringify(obj)))); }
  _elsewhere(s) { this._json(s, { t: "end", why: "answered on another phone" }); s.ws.close(); }

  // ---- inside ----

  /** When what happened, kept with the call, to find out why one sounded bad. */
  _log(c, what) { c.log.push(`${((Date.now() - c.rung) / 1000).toFixed(2)} ${what}`); }

  _timer(c, ms, fn) { clearTimeout(c.timer); c.timer = setTimeout(fn, Math.max(0, ms)); }

  _changed(c) { c.version++; for (const w of [...c.waiters]) w(); }

  _end(c, status, why) {
    if (ENDED.includes(c.status)) return;
    clearTimeout(c.timer);
    c.status = status;
    c.why = why;
    c.turns.push(...c.saying.map((text) => ({ who: "agent", text })));   // said since the last turn
    for (const s of c.sockets.values()) { this._json(s, { t: "end", why }); s.ws.close(); }
    if (c.worker) c.worker.kill();
    if (this.call === c) this.call = null;
    this._keep(c);
    this._changed(c);
  }

  /** Kept like the other calls, so it is in the list on the phone (lib/hub/calls.js history and its limit of 20). */
  _keep(c) {
    try {
      const d = path.join(this.dir, "calls", c.id);
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(d, "transcript.json"), JSON.stringify({ id: c.id, from: c.from, kind: c.kind, dialed: c.dialed, started: new Date(c.started).toISOString(),
        status: c.status === "failed" ? "missed" : c.status, why: c.why, turns: c.turns, log: c.log, recordings: [] }, null, 2) + "\n", { mode: 0o600 });
    } catch (e) { this.log("the call could not be kept: " + e.message); }
  }

  close() { if (this.call) this._end(this.call, this.call.answeredBy ? "ended" : "missed", "the hub stopped"); }
}

// ---- what it knows ----

/** What every call may say about today and ArcFlare. The newest versions are read from the releases when the call starts. */
async function facts({ fetchImpl = fetch, now = new Date(), zone } = {}) {
  const newest = async (repo) => {
    try {
      const r = await fetchImpl(`https://api.github.com/repos/Hakeperty/${repo}/releases/latest`, { headers: { Accept: "application/vnd.github+json", "User-Agent": "arcflare-cli" }, signal: AbortSignal.timeout(3000) });
      const j = await r.json();
      return r.ok ? `The newest version is ${String(j.tag_name).replace(/^v/, "")}, released ${new Date(j.published_at).toLocaleString("en-GB", { dateStyle: "long", timeStyle: "short" })}. Its notes begin: ${String(j.body || "").replace(/[#*`]|\]\([^)]*\)|\[/g, "").replace(/\s+/g, " ").slice(0, 700)}` : "You could not look up the newest version.";
    } catch { return "You could not look up the newest version."; }
  };
  const [code, desktop] = await Promise.all([newest("ArcFlare-Code"), newest("Arcflare-Desktop")]);
  return `It is now ${now.toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short", timeZone: zone })} where they are.
ArcFlare runs AI models on people's own computers. It is free and open source. arcflare.net is its website. You are a model on this computer, and ArcFlare makes this call.
Arcflare Code, the command line tool: ${code} This computer runs ${require("../../package.json").version}.
ArcFlare Desktop, the app for computers: ${desktop}
ArcFlare for Android is the app on the phone of this call. ArcLab is a free tool that checks electronic circuits, and ArcFlare Desktop can use it.`;
}

// ---- setting it up: arcflare phone call setup ----

const HOME = path.join(process.env.ARCFLARE_HOME || path.join(require("os").homedir(), ".arcflare"), "call");
const PIP = ["sherpa-onnx==2.0.4", "numpy"];
const RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download/";
// Parakeet TDT 0.6B v2 (NVIDIA, CC-BY-4.0), Pocket TTS (Kyutai, CC-BY-4.0), Silero VAD (MIT), as sherpa-onnx publishes them.
const MODELS = [
  { file: "asr-models/silero_vad.onnx", sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6" },
  { file: "asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2", sha256: "32138e576b4f074155bb3c51f3a7c242c741948b5fce2c6e670cfbf43ccd4775" },
  { file: "asr-models/sherpa-onnx-nemo-canary-180m-flash-en-es-de-fr-int8.tar.bz2", sha256: "7a38ed8b13f014ad632b09ff8d22e0c6f1359dd046af9235d281dfae841b9ab9" },
  { file: "tts-models/sherpa-onnx-pocket-tts-int8-2026-01-26.tar.bz2", sha256: "f4da7c7bd465f7b91e89191487fe90504396a51d6f0bcf94d0787633e2657293" },
];
const python = () => path.join(HOME, "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

/** How livecall.py is started here. Throws when setup has not finished. */
function worker() {
  if (!fs.existsSync(path.join(HOME, "ready"))) throw err(409, "Calls are not set up on this computer: run arcflare phone call setup");
  return { cmd: python(), args: [path.join(__dirname, "livecall.py")], config: { models: path.join(HOME, "models") } };
}

async function setup(log) {
  const run = (cmd, args) => new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
    p.on("error", reject);
    p.on("close", (code) => (code ? reject(new Error(`${path.basename(cmd)} stopped with ${code}`)) : resolve()));
  });
  const models = path.join(HOME, "models");
  fs.mkdirSync(models, { recursive: true });
  if (!fs.existsSync(python())) {
    const base = require("../gen").findBasePython();
    if (!base) throw new Error("Python 3.10 or newer is needed");
    await run(base.cmd, [...base.pre, "-m", "venv", path.join(HOME, "venv")]);
  }
  await run(python(), ["-m", "pip", "install", "-q", "--disable-pip-version-check", ...PIP]);
  for (const m of MODELS) {
    const name = path.basename(m.file), dest = path.join(models, name), packed = name.endsWith(".tar.bz2");
    if (fs.existsSync(packed ? path.join(models, name.slice(0, -8), ".done") : dest)) continue;
    log(`downloading ${name}`);
    await require("../download").download(RELEASES + m.file, dest, { sha256: m.sha256 });
    if (!packed) continue;
    await run(python(), ["-c", "import sys,tarfile; tarfile.open(sys.argv[1]).extractall(sys.argv[2], filter='data')", dest, models]);
    fs.writeFileSync(path.join(models, name.slice(0, -8), ".done"), "");
    fs.rmSync(dest);
  }
  fs.writeFileSync(path.join(HOME, "ready"), "");
}

module.exports = { facts, LiveCalls, Lane, lanes, hkdf, worker, setup, ID_RE };
