"use strict";
// "Check on your computer" for ArcProof programs written on the phone (lib/hub/ui/phonearcs.js): the phone cannot prove
// anything itself, because the compiler exists for x86-64 computers only.
//
// The hub gets the program's text and nothing else. It runs `arcproof check`, never build or run, on that one file in a new
// empty folder that is deleted afterwards, with no environment, and with limits on time, memory, writing and output. A
// program that names other files is refused by the compiler itself (AP0130, AP0131), and in the empty folder there are none.
// One check at a time for the whole hub. Owner accounts only (server.js). Nothing is stored.
//
//   status()       -> { version }    the compiler's version, or null when programs cannot be checked here
//   check(source)  -> { proven, version, problems: [{ code, line, text }], text }   text: the compiler's words, for the model

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const MAX_SOURCE = 32 * 1024;
const MAX_OUTPUT = 256 * 1024;
const MAX_TEXT = 1500;         // of the compiler's words that go back: a phone's model has little room
const TIME_MS = 20000;
const MEMORY_KB = 2 * 1024 * 1024;

const fail = (status, message) => Object.assign(new Error(message), { status });
const line = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, n);

class ArcpCheck {
  constructor(o = {}) {
    this.find = o.find || (() => { const on = require("../arcproof").active(); return on && { compiler: on.compiler, version: require("../arcproof-install").status().version }; });
    this.timeMs = o.timeMs || TIME_MS;
    this.tmp = o.tmp || os.tmpdir();
    this.busy = false;
  }

  // The limits come from the shell's ulimit, so only Linux, where the compiler is today.
  status() {
    const c = process.platform === "linux" ? this.find() : null;
    return { version: c ? c.version || "unknown" : null };
  }

  async check(source) {
    if (typeof source !== "string" || !source.trim()) throw fail(400, "There is no program to check");
    if (Buffer.byteLength(source) > MAX_SOURCE) throw fail(413, "The program is too long to check from the phone");
    const c = process.platform === "linux" ? this.find() : null;
    if (!c) throw fail(409, "ArcProof is not installed on this computer");
    if (this.busy) throw fail(429, "Your computer is checking another program. Try again in a moment.");
    this.busy = true;
    let dir;
    try {
      dir = fs.mkdtempSync(path.join(this.tmp, "arcflare-check-"));
      fs.writeFileSync(path.join(dir, "program.arcp"), source, { mode: 0o600 });
      const r = await this._run(c.compiler, dir);
      return { proven: r.proven, version: c.version || "unknown", problems: r.problems, text: r.text };
    } finally {
      this.busy = false;
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  _run(compiler, dir) {
    return new Promise((resolve, reject) => {
      const limits = `ulimit -v ${MEMORY_KB} && ulimit -t ${Math.ceil(this.timeMs / 1000)} && ulimit -f 0 && ulimit -c 0 && exec "$0" check program.arcp --json`;
      const child = spawn("/bin/sh", ["-c", limits, compiler], { cwd: dir, env: {}, detached: true, stdio: ["ignore", "pipe", "ignore"] });
      let out = "", why = null;
      // The whole group, so nothing it may have started stays behind.
      const kill = (reason) => { why = why || reason; try { process.kill(-child.pid, "SIGKILL"); } catch { /* it has ended */ } };
      const timer = setTimeout(() => kill("The check took too long, so it was stopped. The program is not checked."), this.timeMs);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => { out += d; if (out.length > MAX_OUTPUT) kill("The check gave too much output, so it was stopped. The program is not checked."); });
      child.on("error", (e) => { clearTimeout(timer); reject(fail(502, "ArcProof did not start: " + e.message)); });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (why) return reject(fail(422, why));
        let j = null;
        try { j = JSON.parse(out); } catch { /* below */ }
        // "proven" only when the compiler said so both ways: in its answer, and by how it ended.
        if (!j || typeof j.proven !== "boolean" || (code !== 0 && j.proven)) return reject(fail(422, "ArcProof stopped before it had an answer. The program is not checked."));
        resolve({ proven: j.proven && code === 0, ...problems(j) });
      });
    });
  }
}

/** The compiler's problems, short: for the screen, and in one text for the model. */
function problems(j) {
  const list = (Array.isArray(j.problems) ? j.problems : []).slice(0, 5).map((p) => ({ code: line(p.code, 10), line: Number.isInteger(p.line) ? p.line : 0, text: line(p.text, 300), source: line(p.source, 200), hint: line([p.hint].concat(Array.isArray(p.add) ? p.add : []).filter((x) => typeof x === "string" && x).join("; "), 300), example: example(p.example) }));
  let text = "";
  for (const p of list) {
    const t = `Line ${p.line}: ${p.code} ${p.text}\n  ${p.source}\n${p.example ? `  for example with ${p.example}\n` : ""}${p.hint ? `  hint: ${p.hint}\n` : ""}`;
    if (text && text.length + t.length > MAX_TEXT) break;
    text += t;
  }
  return { problems: list.map((p) => ({ code: p.code, line: p.line, text: p.text })), text: text.trim() };
}
function example(e) {
  if (!e || typeof e !== "object") return "";
  return line(Object.entries(e).slice(0, 6).map(([k, v]) => `${k} = ${typeof v === "object" ? JSON.stringify(v) : v}`).join(", "), 200);
}

module.exports = { ArcpCheck, MAX_SOURCE };
