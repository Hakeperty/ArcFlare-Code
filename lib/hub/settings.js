"use strict";
// What the phone remembers about how models are run: for now, which Arc.
//
// Kept on the computer, in <hub>/settings.json, rather than in the phone's
// browser storage. A setting that changes what every chat and agent is told
// belongs with the hub that runs them: it survives clearing the app, it is the
// same on every phone and browser signed in, and the Android app's "Forget
// this computer" does not have to know about it.
//
// The Arc chosen here is added to chats and agents started through the hub. It
// is separate from `arc` in ~/.arcflare/config.json (what `arcflare arcs use`
// sets for the terminal), so choosing one on the phone does not change what
// someone at the keyboard gets.

const fs = require("fs");
const path = require("path");

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const PHONE_DEFAULTS = { muted: false, from: "07:00", until: "23:00" };

/** True when `date` falls in [from, until), on the clock of `zone` or of this computer; a window like 22:00-06:00 wraps past midnight. */
function inHours(date, from, until, zone) {
  const min = (t) => { const m = HHMM.exec(t); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const a = min(from), b = min(until), t = min(date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: zone }));
  if (a === null || b === null || a === b) return true;
  return a < b ? t >= a && t < b : t >= a || t < b;
}

function isZone(z) {
  try { return typeof z === "string" && !!new Intl.DateTimeFormat("en", { timeZone: z }); } catch { return false; }
}

class HubSettings {
  /**
   * @param {object} o
   * @param {string} o.dir    hub state folder
   * @param {object} [o.arcs] lib/arcs.js (tests inject a fake)
   */
  constructor(o = {}) {
    this.file = path.join(o.dir, "settings.json");
    this.arcs = o.arcs || require("../arcs");
    this.gen = o.gen || null; // lib/gen (tests inject a fake); loaded on first use
    this.data = this._read();
  }

  _read() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return j && typeof j === "object" && !Array.isArray(j) ? j : {};
    } catch { return {}; }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** The Arc in use for the hub's chats and agents, or null. An Arc that no longer exists counts as none. */
  arc() {
    const id = typeof this.data.arc === "string" ? this.data.arc : null;
    return id ? this.arcs.find(id) : null;
  }

  /** Choose an Arc by id, or pass null/"" for none. */
  setArc(id) {
    this.data = this._read();   // `arcflare phone mute` may have changed the file since: keep what it wrote
    if (id === null || id === undefined || id === "") {
      delete this.data.arc;
    } else {
      const a = typeof id === "string" ? this.arcs.find(id) : null;
      if (!a) throw Object.assign(new Error("No such Arc"), { status: 400 });
      this.data.arc = a.id;
    }
    this._save();
    return this.view();
  }

  /**
   * Calls and notification sounds from agents: { muted, from, until, zone, voice }. zone: the phone's time zone, once it is known. Read from disk each time, so
   * `arcflare phone mute` takes effect in a running hub. voice is { model, voice } (a local TTS model that
   * speaks the agent's lines on calls) or null (the phone's own voice).
   */
  phone() {
    const p = this._read().phone || {};
    const v = p.voice;
    return {
      muted: p.muted === true,
      from: HHMM.test(p.from) ? p.from : PHONE_DEFAULTS.from,
      until: HHMM.test(p.until) ? p.until : PHONE_DEFAULTS.until,
      ...(isZone(p.zone) && { zone: p.zone }),
      ...(p.search === "parallel" && { search: p.search }),
      voice: v && typeof v.model === "string" ? { model: v.model, voice: typeof v.voice === "string" ? v.voice : null, ...(typeof v.instruct === "string" && v.instruct && { instruct: v.instruct }), ...(typeof v.lang === "string" && v.lang && { lang: v.lang }) } : null,
    };
  }

  _gen() { return this.gen || (this.gen = require("../gen")); }

  /**
   * The installed speech models that can speak a call: those that need no reference clip or description.
   * [{ id, label, voices, defaultVoice }]
   */
  voiceChoices() {
    const g = this._gen();
    return g.MODELS.filter((m) => g.kindOf(m) === "tts" && !m.needsRefText && g.installed(m))
      .map((m) => ({ id: m.id, label: m.label, voices: (m.voices || []).slice(0, 40), instruct: !!m.instruct, ...(m.needsInstruct && { needsInstruct: true }), defaultVoice: m.defaultVoice || null }));
  }

  setPhone({ muted, from, until, voice, zone, search } = {}) {
    if (search !== undefined && search !== "parallel" && search !== "off") throw Object.assign(new Error("search is parallel or off"), { status: 400 });
    if (zone !== undefined && !isZone(zone)) throw Object.assign(new Error("zone is a time zone, such as Europe/Stockholm"), { status: 400 });
    if (voice !== undefined && voice !== null) {
      const m = voice && typeof voice.model === "string" ? this.voiceChoices().find((x) => x.id === voice.model) : null;
      if (!m) throw Object.assign(new Error("That speech model is not installed here (arcflare gen setup <model>)"), { status: 400 });
      if (voice.voice != null && (typeof voice.voice !== "string" || (m.voices.length && !m.voices.includes(voice.voice)))) {
        throw Object.assign(new Error(`${m.label} has no voice "${voice.voice}"`), { status: 400 });
      }
      if (m.needsInstruct && !(typeof voice.instruct === "string" && voice.instruct.trim())) {
        throw Object.assign(new Error(`${m.label} makes its voice from a description: give instruct`), { status: 400 });
      }
      if (voice.lang != null && (typeof voice.lang !== "string" || voice.lang.length > 30)) throw Object.assign(new Error("lang is a language name, such as English"), { status: 400 });
      if (voice.instruct != null && (typeof voice.instruct !== "string" || voice.instruct.length > 1000 || (voice.instruct && !m.instruct))) {
        throw Object.assign(new Error(`${m.label} takes no tone instruction (up to 1000 characters, on models that support it)`), { status: 400 });
      }
    }
    if (muted !== undefined && typeof muted !== "boolean") throw Object.assign(new Error("muted must be true or false"), { status: 400 });
    for (const t of [from, until]) {
      if (t !== undefined && !(typeof t === "string" && HHMM.test(t))) throw Object.assign(new Error("times are HH:MM, 00:00 to 23:59"), { status: 400 });
    }
    this.data = this._read();
    const next = { ...this.phone(), ...(muted !== undefined && { muted }), ...(from && { from }), ...(until && { until }), ...(zone && { zone }), ...(search && { search }),
      ...(voice !== undefined && { voice: voice && { model: voice.model, voice: voice.voice || null, ...(voice.instruct && { instruct: voice.instruct }), ...(voice.lang && { lang: voice.lang }) } }) };
    this.data.phone = next;
    this._save();
    return next;
  }

  /** May the phone ring or make a sound now? { ring, sound, why } */
  phoneAllows(now = new Date()) {
    const p = this.phone();
    if (p.muted) return { ring: false, sound: false, why: "the user muted calls and notification sounds" };
    if (!inHours(now, p.from, p.until, p.zone)) return { ring: false, sound: false, why: `outside the user's hours (${p.from} to ${p.until}${p.zone ? `, ${p.zone} time` : ""})` };
    return { ring: true, sound: true, why: null };
  }

  /** What a phone may see: the choice, and each Arc's name and purpose. Never an Arc's instructions. */
  view() {
    const cur = this.arc();
    return {
      arc: cur ? cur.id : null,
      arcs: this.arcs.all().map((a) => ({ id: a.id, name: a.name, focus: a.focus, side: a.side, group: a.group })),
    };
  }
}

module.exports = { HubSettings, inHours };
