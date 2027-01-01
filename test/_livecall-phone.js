"use strict";
// The phone's side of a real call (lib/hub/livecall.js), as the app does it: opens the wake-up, connects, proves its key.
const crypto = require("crypto");
const { hkdf, lanes } = require("../lib/hub/livecall");

/** A push service and one phone. phone.push resolves with the opened wake-up. */
function fakePhone() {
  const key = crypto.randomBytes(32);
  const p = { key, token: "token-" + crypto.randomBytes(20).toString("hex"), pushes: [], waiting: [] };
  p.fetchImpl = async (url, init) => {
    const { token, data } = JSON.parse(init.body);
    if (token !== p.token) return { ok: false, status: 410, json: async () => ({ error: "gone" }) };
    const b = Buffer.from(data, "base64");
    const d = crypto.createDecipheriv("aes-256-gcm", hkdf(key, Buffer.alloc(0), "arcflare push"), b.subarray(0, 12));
    d.setAuthTag(b.subarray(-16));
    p.pushes.push(JSON.parse(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString()));
    for (const w of p.waiting.splice(0)) w(p.pushes.at(-1));
    return { ok: true, status: 200 };
  };
  p.nextPush = () => new Promise((r) => p.waiting.push(r));
  return p;
}

/** Connects to a call. on(type, data) gets every opened message. */
function connect(url, key, on = () => {}) {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const mine = crypto.randomBytes(16), id = url.split("/").pop();
  let l = null;
  const c = { ws, got: [], closed: new Promise((r) => ws.addEventListener("close", r)) };
  c.send = (type, data) => ws.send(l.up.seal(type, Buffer.from(data)));
  c.say = (t) => c.send("j", JSON.stringify({ t }));
  c.open = new Promise((resolve) => {
    ws.addEventListener("message", (e) => {
      const m = Buffer.from(e.data);
      if (!l) { l = lanes(key, id, m, mine); ws.send(mine); return resolve(); }
      const { type, data } = l.down.open(m);
      if (type === "j") c.got.push(JSON.parse(data));
      on(type, data);
    });
  });
  ws.addEventListener("error", () => {});
  return c;
}

module.exports = { fakePhone, connect };
