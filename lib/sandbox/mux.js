// Many connections over one pipe.
//
// The sandbox has no network card. Its only way out is the stdin and stdout of
// one process, and this file is both ends of it: inside the container
// (relay.js) each connection becomes a stream of frames, and on the computer
// (index.js) every new one is checked before anything is dialled.
//
// A frame is: type (1 byte), stream id (4), length (4), payload.
// Whatever runs in the sandbox can write anything to this pipe, so a frame
// that breaks the rules ends the whole pipe, and a sender that ignores the
// window loses its stream instead of filling this computer's memory.

const { Duplex } = require("stream");

const OPEN = 1, DATA = 2, END = 3, RESET = 4, ACCEPT = 5, ACK = 6;
const MAX_FRAME = 64 * 1024;
const WINDOW = 1024 * 1024;   // bytes one stream may have on the way, unread
const MAX_STREAMS = 256;

class Stream extends Duplex {
  constructor(mux, id) {
    super();
    this.mux = mux;
    this.id = id;
    this.sent = 0;       // bytes the other side has not confirmed yet
    this.owed = 0;       // bytes received here and not confirmed yet
    this.waiting = null; // a write held back until there is room
  }

  _write(chunk, _enc, done) {
    for (let i = 0; i < chunk.length; i += MAX_FRAME) this.mux.frame(DATA, this.id, chunk.subarray(i, i + MAX_FRAME));
    this.sent += chunk.length;
    if (this.sent < WINDOW) done(); else this.waiting = done;
  }

  _final(done) { this.mux.frame(END, this.id); done(); }

  _read() {
    if (!this.owed) return;
    const n = Buffer.alloc(4);
    n.writeUInt32BE(this.owed);
    this.owed = 0;
    this.mux.frame(ACK, this.id, n);
  }

  _destroy(err, done) {
    if (this.mux.streams.delete(this.id)) this.mux.frame(RESET, this.id, Buffer.from(err ? String(err.message).slice(0, 300) : ""));
    done(err);
  }

  receive(data) {
    this.owed += data.length;
    // A write may pass the window by one chunk, so twice the window is a sender that does not keep to it.
    if (this.owed > 2 * WINDOW) return void this.destroy(new Error("too much unread data"));
    if (this.push(data)) this._read();
  }

  acked(n) {
    this.sent = Math.max(0, this.sent - n);
    if (this.waiting && this.sent < WINDOW) { const go = this.waiting; this.waiting = null; go(); }
  }
}

class Mux {
  /**
   * @param {object} o
   * @param {Readable} o.input
   * @param {Writable} o.output
   * @param {function} [o.onOpen]  (target, stream) for a stream the other side asks for; answer with stream.accept()
   *   or stream.destroy(error). Without it, every such request is refused.
   */
  constructor({ input, output, onOpen }) {
    this.output = output;
    this.onOpen = onOpen;
    this.streams = new Map();
    this.next = 1;
    this.closed = false;
    this.buf = Buffer.alloc(0);
    input.on("data", (d) => this.feed(d));
    for (const ev of ["end", "close", "error"]) input.on(ev, () => this.close());
    output.on("error", () => this.close());
  }

  frame(type, id, payload = Buffer.alloc(0)) {
    if (this.closed) return;
    const head = Buffer.alloc(9);
    head[0] = type;
    head.writeUInt32BE(id, 1);
    head.writeUInt32BE(payload.length, 5);
    this.output.write(Buffer.concat([head, payload]));
  }

  /** Ask the other side for a connection. Resolves with the stream once it is there, rejects with the reason. */
  open(target) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("the sandbox's way out is closed"));
      const s = new Stream(this, this.next++);
      this.streams.set(s.id, s);
      s.once("error", reject);
      s.accepted = () => { s.removeListener("error", reject); resolve(s); };
      this.frame(OPEN, s.id, Buffer.from(JSON.stringify(target)));
    });
  }

  feed(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (!this.closed && this.buf.length >= 9) {
      const len = this.buf.readUInt32BE(5);
      if (len > MAX_FRAME) return this.close();
      if (this.buf.length < 9 + len) return;
      const type = this.buf[0], id = this.buf.readUInt32BE(1), body = this.buf.subarray(9, 9 + len);
      this.buf = this.buf.subarray(9 + len);
      this.take(type, id, body);
    }
  }

  take(type, id, body) {
    const s = this.streams.get(id);
    if (type === OPEN) {
      if (s || !this.onOpen || this.streams.size >= MAX_STREAMS) return this.frame(RESET, id, Buffer.from("refused"));
      let target;
      try { target = JSON.parse(body.toString("utf8")); } catch { return this.frame(RESET, id, Buffer.from("bad request")); }
      const made = new Stream(this, id);
      made.on("error", () => { /* said to the other side by _destroy */ });
      made.accept = () => this.frame(ACCEPT, id);
      this.streams.set(id, made);
      return void this.onOpen(target || {}, made);
    }
    if (!s) return;   // frames for a stream that just ended
    if (type === DATA) s.receive(body);
    else if (type === END) s.push(null);
    else if (type === ACK && body.length === 4) s.acked(body.readUInt32BE(0));
    else if (type === ACCEPT && s.accepted) s.accepted();
    else if (type === RESET) { this.streams.delete(id); s.destroy(new Error(body.toString("utf8") || "connection closed")); }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const s of [...this.streams.values()]) s.destroy(new Error("the sandbox's way out closed"));
  }
}

module.exports = { Mux, WINDOW, MAX_FRAME };
