// Calls from agents to the phone (lib/hub/calls.js): the turns, who may do what when, the two recordings,
// and that mute and the user's hours stop the phone ringing at all.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { CallBox } = require("../lib/hub/calls");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "af-calls-"));
const b64 = (s) => Buffer.from(s).toString("base64");

test("a call: ring, answer, reply, the agent's next line, hang up, then both recordings saved with a transcript", async () => {
  const dir = tmp();
  const box = new CallBox({ dir });
  const events = [];
  box.on("event", (e) => events.push(e));
  const { id } = box.start({ say: "The build failed. Retry?", from: "Claude Code" });
  assert.deepStrictEqual(events[0], { type: "call", id, from: "Claude Code", say: "The build failed. Retry?", kind: "check", line: 0 });
  assert.throws(() => box.start({ say: "again" }), /already in a call/);
  assert.throws(() => box.reply(id, "yes"), /The call is ringing/);

  const v0 = box.current().version;
  const waiting = box.wait(id, v0 + 1, 2000);   // the agent waits past the answer, for the reply
  box.answer(id);
  box.reply(id, " Yes, retry it ");
  const c = await waiting;
  assert.deepStrictEqual([c.status, c.answer], ["waiting", "Yes, retry it"]);

  box.say(id, { say: "Retrying. Bye.", hangUp: true });
  assert.deepStrictEqual(events.at(-1), { type: "call_say", id, say: "Retrying. Bye.", hangUp: true, line: 2 });
  assert.throws(() => box.say(id, { say: "x" }), /The call is talking/);

  box.hangUp(id, ["conversation.wav", "answer-1.wav"]);
  assert.strictEqual(box.current(), null);
  assert.throws(() => box.audio(id, { name: "../x.wav", offset: 0, data: "" }), /Not a recording/);
  const before = (await box.wait(id, -1, 0)).version;
  box.audio(id, { name: "conversation.wav", offset: 0, data: b64("RIFF") });
  assert.ok((await box.wait(id, -1, 0)).version > before, "every piece shows the upload is still coming");
  box.audio(id, { name: "conversation.wav", offset: 0, data: b64("RIFF") });                 // a retried piece is not written twice
  assert.throws(() => box.audio(id, { name: "conversation.wav", offset: 99, data: b64("x") }), /Expected offset 4/);
  assert.strictEqual(box.audio(id, { name: "conversation.wav", offset: 4, data: b64("data"), last: true }).saved, false);
  assert.strictEqual(box.audio(id, { name: "answer-1.wav", offset: 0, data: b64("yes"), last: true }).saved, true);

  const done = await box.wait(id, -1, 0);
  assert.deepStrictEqual([done.status, done.why], ["ended", "the agent hung up"], "the phone hung up because the agent asked it to");
  assert.strictEqual(fs.readFileSync(path.join(dir, id, "conversation.wav"), "utf8"), "RIFFdata");
  assert.deepStrictEqual(done.recordings.map((f) => path.basename(f)), ["conversation.wav", "answer-1.wav"]);
  const t = JSON.parse(fs.readFileSync(path.join(dir, id, "transcript.json"), "utf8"));
  assert.deepStrictEqual(t.turns.map((x) => [x.who, x.text]), [["agent", "The build failed. Retry?"], ["user", "Yes, retry it"], ["agent", "Retrying. Bye."]]);
  if (process.platform !== "win32") assert.strictEqual(fs.statSync(path.join(dir, id, "answer-1.wav")).mode & 0o077, 0, "recordings are private");
});

test("a user who hangs up while the agent's last line still plays is the one who hung up", async () => {
  const box = new CallBox({ dir: tmp() });
  const { id } = box.start({ say: "Deploy now?" });
  box.answer(id);
  box.reply(id, "Yes", "text");
  box.say(id, { say: "Deploying. Bye.", hangUp: true });
  box.hangUp(id, [], true);   // the phone says the user tapped Hang up
  assert.strictEqual((await box.wait(id, -1, 0)).why, "the user hung up");
});

test("muted or outside the user's hours: the phone is not rung, and the agent is told why", () => {
  const box = new CallBox({ dir: tmp(), allows: () => ({ ring: false, why: "the user muted calls and notification sounds" }) });
  assert.throws(() => box.start({ say: "hi" }), (e) => e.status === 409 && /muted/.test(e.message));
  assert.strictEqual(box.current(), null);
});

test("declined, missed, and the agent hanging up all end the call and free the line", async () => {
  const box = new CallBox({ dir: tmp() });
  const events = [];
  box.on("event", (e) => events.push(e));
  let { id } = box.start({ say: "hi" });
  box.decline(id);
  assert.strictEqual((await box.wait(id, -1, 0)).status, "declined");
  ({ id } = box.start({ say: "hi" }));
  box.end(id);
  assert.strictEqual((await box.wait(id, -1, 0)).status, "missed");
  assert.strictEqual(events.at(-1).type, "call_end", "the phone stops ringing");
  ({ id } = box.start({ say: "hi" }));
  box.answer(id);
  box.end(id);
  assert.deepStrictEqual([(await box.wait(id, -1, 0)).status, events.at(-1).type], ["ended", "call_end"]);
  assert.throws(() => box.start({ say: "" }), /say is required/);
  assert.throws(() => box.start({ say: "x".repeat(1001) }), /too long/);
});

test("answering or declining with a message: the agent gets the text, marked as typed, and nothing is recorded for it", async () => {
  const box = new CallBox({ dir: tmp() });
  let { id } = box.start({ say: "Deploy now?" });
  assert.throws(() => box.decline(id, "x".repeat(501)), /up to 500/);
  box.decline(id, " In a meeting, text me ");
  let c = await box.wait(id, -1, 0);
  assert.strictEqual(c.why, 'the user declined, with the message "In a meeting, text me"');
  assert.deepStrictEqual(c.turns.at(-1), { who: "user", text: "In a meeting, text me", via: "text" });

  ({ id } = box.start({ say: "Deploy now?" }));
  box.answer(id);
  assert.throws(() => box.reply(id, "yes", "smoke"), /voice or text/);
  assert.throws(() => box.reply(id, "   ", "text"), /text required/);
  box.reply(id, "Yes, go", "text");
  c = await box.wait(id, -1, 0);
  assert.deepStrictEqual([c.status, c.answer, c.via], ["waiting", "Yes, go", "text"]);
  box.say(id, { say: "Deploying." });
  box.reply(id, "thanks");                      // spoken: the default, and it gets a recording name
  box.hangUp(id, []);
  c = await box.wait(id, -1, 0);
  assert.deepStrictEqual([c.why, c.turns.map((t) => t.via)], ["the user hung up", [undefined, "text", undefined, "voice"]]);
});

test("what call_phone tells the agent: typed and heard answers, a decline message, and why there is no recording", () => {
  const { callReport } = require("../lib/mcp/tools");
  const base = { id: "c1", folder: "/calls/c1", recordings: [], saved: true, why: "the user hung up" };
  const typed = callReport({ ...base, status: "waiting", answer: "Yes", via: "text", turns: [] });
  assert.match(typed, /The user typed: "Yes"/);
  assert.doesNotMatch(typed, /microphone/);
  assert.match(callReport({ ...base, status: "waiting", answer: "Yes", via: "voice", turns: [] }), /Heard on the phone: "Yes"[\s\S]*anyone near the phone/);
  const declined = callReport({ ...base, status: "declined", why: 'the user declined, with the message "Busy"', turns: [] });
  assert.deepStrictEqual([declined.isError, /"Busy"/.test(declined.text)], [true, true]);
  // Nobody answered: the agent is told its line stayed on the phone. Hanging up itself, it is not.
  assert.match(callReport({ ...base, status: "missed", why: "no answer", turns: [] }).text, /no answer\. Your line was left on the phone as a missed call/);
  assert.strictEqual(callReport({ ...base, status: "missed", why: "the agent hung up before the user answered", turns: [] }).text, "No call: the agent hung up before the user answered.");
  const ended = (turns) => callReport({ ...base, status: "ended", turns });
  assert.match(ended([{ who: "agent", text: "Hi" }, { who: "user", text: "ok", via: "text" }]), /Typed: ok[\s\S]*answered by message/);
  // No answers at all, or spoken ones that came with no recording: never blamed on a message, and no guess at why.
  assert.match(ended([{ who: "agent", text: "Hi" }]), /the phone sent no recording/);
  assert.match(ended([{ who: "agent", text: "Hi" }, { who: "user", text: "ok", via: "voice" }]), /Heard: ok[\s\S]*sent no recording/);
});

test("the agent gets Whisper's text next to the phone's own once it is written", async () => {
  const { callReport } = require("../lib/mcp/tools");
  const dir = tmp();
  let heard;
  const box = new CallBox({ dir, transcribe: (files) => new Promise((resolve) => { heard = () => resolve(Object.fromEntries(files.map((f) => [f, /answer-1/.test(f) ? "Ship it on Friday." : "Deploy now? Ship it on Friday."]))); }) });
  const { id } = box.start({ say: "Deploy now?" });
  box.answer(id);
  box.reply(id, "ship it on fire day");
  box.hangUp(id, ["conversation.wav", "answer-1.wav"], true);
  for (const name of ["conversation.wav", "answer-1.wav"]) box.audio(id, { name, offset: 0, data: b64("RIFF"), last: true });
  await new Promise((r) => setImmediate(r));
  const before = await box.wait(id, -1, 0);
  assert.strictEqual(before.whispering, true);
  assert.match(callReport(before), /Whisper is still writing down the recording: .*transcript\.json/);
  heard();
  const after = await box.wait(id, before.version, 1000);
  assert.ok(!after.whispering);
  assert.match(callReport(after), /Heard: ship it on fire day\n  \(Whisper heard: Ship it on Friday\.\)\nWhisper's text of the whole recording .*: Deploy now\? Ship it on Friday\./);
});

test("the computer speaks the agent's lines: the phone fetches each in parts, or speaks it itself when there is none", async () => {
  const said = [];
  let fail = false;
  const box = new CallBox({
    dir: tmp(),
    synth: async (text, file) => {
      said.push(text);
      if (fail) throw new Error("model crashed");
      if (text === "phone") return false;          // no model chosen
      fs.writeFileSync(file, Buffer.alloc(400 * 1024, 7));
      return true;
    },
  });
  const events = [];
  box.on("event", (e) => events.push(e));
  const { id } = box.start({ say: "Hello there" });
  assert.strictEqual(events.length, 0, "the phone rings once line 0 is made");
  const p0 = await box.line(id, 0, 0, 1000);
  assert.strictEqual(events[0].line, 0);
  assert.deepStrictEqual([p0.part, p0.parts, Buffer.from(p0.data, "base64").length], [0, 2, 384 * 1024]);
  assert.strictEqual(Buffer.from((await box.line(id, 0, 1, 1000)).data, "base64").length, 16 * 1024);
  await assert.rejects(box.line(id, 0, 2, 1000), /No such part/);
  assert.strictEqual(await box.line(id, 5, 0, 10), null, "no such line");
  box.answer(id);
  box.reply(id, "hi");
  box.say(id, { say: "phone" });
  assert.strictEqual(events.at(-1).line, 2);
  assert.strictEqual(await box.line(id, 2, 0, 1000), null, "no model: the phone speaks it");
  box.reply(id, "ok");
  fail = true;
  box.say(id, { say: "Bye" });
  assert.strictEqual(await box.line(id, 4, 0, 1000), null, "a failed model also falls back to the phone");
  assert.deepStrictEqual(said, ["Hello there", "phone", "Bye"]);
  // Slow speech: the phone is told to ask again rather than kept waiting forever.
  const slow = new CallBox({ dir: tmp(), synth: () => new Promise(() => {}) });
  const s2 = slow.start({ say: "x" });
  assert.deepStrictEqual(await slow.line(s2.id, 0, 0, 20), { pending: true });
});

test("a speech model that hangs is cancelled, and the rest of the call uses the phone's own voice at once", async () => {
  const signals = [];
  let calls = 0;
  const box = new CallBox({ dir: tmp(), speakMs: 30, synth: (text, file, signal) => { calls++; signals.push(signal); return new Promise(() => {}); } });
  const { id } = box.start({ say: "Hello" });
  assert.strictEqual(await box.line(id, 0, 0, 1000), null, "given up after speakMs");
  assert.strictEqual(signals[0].aborted, true, "the stuck job is cancelled");
  box.answer(id);
  box.reply(id, "hi");
  box.say(id, { say: "Next" });
  assert.strictEqual(await box.line(id, 2, 0, 1000), null);
  assert.strictEqual(calls, 1, "the hung model is not asked again in this call");
});

test("past calls: newest first, with what was said and the audio that can be played back in parts; no path tricks", async () => {
  const dir = tmp();
  let t = Date.parse("2026-01-01T10:00:00Z");
  const box = new CallBox({ dir, now: () => t, synth: async (text, file) => { fs.writeFileSync(file, "RIFF" + text); return true; } });
  assert.deepStrictEqual(box.history(), []);

  const missed = box.start({ say: "The build is done.", from: "Codex" }).id;
  await box.line(missed, 0, 0, 1000);            // the computer finished speaking the line
  assert.deepStrictEqual(box.history(), [], "a call that is still ringing is not history yet");
  box.end(missed);

  t += 60_000;
  const id = box.start({ say: "Deploy now?", from: "Claude Code" }).id;
  await box.line(id, 0, 0, 1000);                // it rings once its line is made
  box.answer(id);
  box.reply(id, "Yes");
  box.say(id, { say: "Deploying. Bye.", hangUp: true });
  box.hangUp(id, ["conversation.wav", "answer-1.wav"]);
  box.audio(id, { name: "conversation.wav", offset: 0, data: b64("RIFFwhole"), last: true });
  await box.line(id, 0, 0, 1000);
  await box.line(id, 2, 0, 1000);

  const h = box.history();
  assert.deepStrictEqual(h.map((c) => [c.id, c.from, c.status, c.started]), [
    [id, "Claude Code", "ended", "2026-01-01T10:01:00.000Z"],
    [missed, "Codex", "missed", "2026-01-01T10:00:00.000Z"],
  ]);
  assert.deepStrictEqual(h[0].turns, [
    { who: "agent", text: "Deploy now?" }, { who: "user", text: "Yes", via: "voice", audio: "answer-1.wav" }, { who: "agent", text: "Deploying. Bye." },
  ]);
  assert.deepStrictEqual(h[0].audio.sort(), ["agent-0.wav", "agent-2.wav", "conversation.wav"]);
  assert.deepStrictEqual([h[1].why, h[1].turns, h[1].audio], ["the agent hung up before the user answered", [{ who: "agent", text: "The build is done." }], ["agent-0.wav"]]);

  const part = box.kept(id, "conversation.wav", 0);
  assert.deepStrictEqual([Buffer.from(part.data, "base64").toString(), part.part, part.parts], ["RIFFwhole", 0, 1]);
  assert.strictEqual(Buffer.from(box.kept(missed, "agent-0.wav", 0).data, "base64").toString(), "RIFFThe build is done.");
  assert.throws(() => box.kept(id, "conversation.wav", 1), /No such part/);
  for (const [i, n] of [[id, "transcript.json"], [id, "../" + id + "/conversation.wav"], ["../" + id, "conversation.wav"], [id, "answer-2.wav"], ["0".repeat(16), "conversation.wav"]]) {
    assert.throws(() => box.kept(i, n, 0), (e) => e.status === 404, `${i} ${n}`);
  }
});

test("a scheduled call: when it may ring, listed until then, taken back, and kept across a restart", async () => {
  const dir = tmp();
  const now = new Date(2026, 0, 5, 10, 0).getTime();   // 10:00 on this computer's clock
  const box = new CallBox({ dir, now: () => now });
  const iso = (...a) => new Date(...a).toISOString();
  assert.strictEqual(box.schedule({ say: "Later today.", at: "10:30" }).at, iso(2026, 0, 5, 10, 30));
  const morning = box.schedule({ say: " Good morning. The nightly run passed. ", from: "Codex", at: "9:30" });
  assert.deepStrictEqual([morning.at, morning.folder], [iso(2026, 0, 6, 9, 30), path.join(dir, morning.id)], "a time already past today is tomorrow");
  for (const at of ["25:00", "soon", "", undefined, 930, iso(2026, 0, 5, 9, 0), iso(2026, 0, 7, 10, 0)]) {
    assert.throws(() => box.schedule({ say: "x", at }), /at is a time as HH:MM/, String(at));
  }
  assert.throws(() => box.schedule({ at: "11:00" }), /say is required/);
  assert.strictEqual(box.current(), null, "nothing rings yet");

  const listed = box.history()[0];
  assert.deepStrictEqual([listed.id, listed.from, listed.status, listed.started, listed.turns], [morning.id, "Codex", "scheduled", morning.at, [{ who: "agent", text: "Good morning. The nightly run passed." }]]);
  assert.deepStrictEqual(box.cancel(morning.id), { id: morning.id, status: "cancelled" });
  assert.throws(() => box.cancel(morning.id), /No such scheduled call/);
  assert.deepStrictEqual(box.history().map((c) => c.turns[0].text), ["Later today."]);

  for (let i = 0; i < 9; i++) box.schedule({ say: "x", at: "11:00" });
  assert.throws(() => box.schedule({ say: "x", at: "11:00" }), /At most 10/);
  for (const t of box.timers.values()) clearTimeout(t);   // the hub stops

  // After a restart every call still waiting is armed again. One whose time has come rings at once.
  let later = now;
  const again = new CallBox({ dir, now: () => later });
  assert.strictEqual(again.timers.size, 10);
  for (const t of again.timers.values()) clearTimeout(t);
  later = new Date(2026, 0, 5, 12, 0).getTime();
  const events = [];
  const third = new CallBox({ dir, now: () => later });
  third.on("event", (e) => events.push(e));
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(third.current().status, "ringing", "the first one due rings");
  assert.strictEqual(third.timers.size, 0);
  assert.strictEqual(events.filter((e) => e.type === "call").length, 1);
  assert.strictEqual(events.filter((e) => e.type === "call_end" && /already in a call/.test(e.why)).length, 9, "the phone takes one call at a time: the rest are left as missed calls");
});

test("a scheduled call waiting to ring is not pruned with old calls, so it still rings after a restart", () => {
  const dir = tmp();
  const box = new CallBox({ dir });
  const { id } = box.schedule({ say: "Stand-up in five minutes.", at: new Date(Date.now() + 3600_000).toISOString() });
  fs.utimesSync(path.join(dir, id), new Date(0), new Date(0));   // older than every call that follows
  for (let i = 0; i < 25; i++) box.end(box.start({ say: "hi" }).id);
  for (const t of box.timers.values()) clearTimeout(t);
  assert.ok(fs.existsSync(path.join(dir, id, "transcript.json")));
  const again = new CallBox({ dir });
  assert.ok(again.timers.has(id), "armed again after the restart");
  for (const t of again.timers.values()) clearTimeout(t);
});

test("a scheduled call rings one-way: the phone is told to hang up after the line, and a typed answer ends it and is kept", async () => {
  const dir = tmp();
  const box = new CallBox({ dir });
  const events = [];
  box.on("event", (e) => events.push(e));
  const s = box.schedule({ say: "The nightly run passed.", from: "Codex", at: new Date(Date.now() + 30).toISOString() });
  await new Promise((r) => setTimeout(r, 120));
  const cur = box.current();
  assert.deepStrictEqual([cur.status, cur.from, cur.oneWay, cur.turns], ["ringing", "Codex", true, [{ who: "agent", text: "The nightly run passed." }]]);
  assert.notStrictEqual(cur.id, s.id);
  assert.ok(!fs.existsSync(s.folder), "the scheduled entry became the call");
  assert.deepStrictEqual(events[0], { type: "call", id: cur.id, from: "Codex", say: "The nightly run passed.", kind: "check", line: 0, hangUp: true });

  box.answer(cur.id);
  const done = box.reply(cur.id, "Thanks.", "text");
  assert.deepStrictEqual([done.status, done.why], ["ended", "a scheduled call: no agent was waiting, the answer is kept with the call"]);
  assert.deepStrictEqual(events.at(-1), { type: "call_end", id: cur.id, why: done.why });
  assert.deepStrictEqual(box.history()[0].turns.map((t) => t.text), ["The nightly run passed.", "Thanks."]);

  // Spoken instead: the phone says the line and hangs up by itself.
  const s2 = box.schedule({ say: "Second.", at: new Date(Date.now() + 30).toISOString() });
  await new Promise((r) => setTimeout(r, 120));
  const id2 = box.current().id;
  box.answer(id2);
  assert.strictEqual(box.hangUp(id2, []).why, "a scheduled call: the phone said its line");
  assert.ok(s2.id);
});

test("a scheduled call that may not ring then (muted, outside the user's hours) is left as a missed call", async () => {
  const dir = tmp();
  let ring = true;
  const box = new CallBox({ dir, allows: () => (ring ? { ring: true } : { ring: false, why: "the user muted calls and notification sounds" }) });
  const events = [];
  box.on("event", (e) => events.push(e));
  const s = box.schedule({ say: "The nightly run passed.", from: "Codex", at: new Date(Date.now() + 30).toISOString() });
  ring = false;   // scheduling is allowed at any time; the rule is asked when it rings
  await new Promise((r) => setTimeout(r, 120));
  assert.strictEqual(box.current(), null);
  const why = "a scheduled call: The phone was not rung: the user muted calls and notification sounds";
  assert.deepStrictEqual(events, [{ type: "call_end", id: s.id, why }]);
  const h = box.history();
  assert.deepStrictEqual([h.length, h[0].id, h[0].status, h[0].why, h[0].turns[0].text], [1, s.id, "missed", why, "The nightly run passed."]);
});

test("an emergency call rings through mute and hours with its own kind; a check call does not; any other kind is refused", () => {
  const box = new CallBox({ dir: tmp(), allows: () => ({ ring: false, why: "calls are muted" }) });
  assert.throws(() => box.start({ say: "routine" }), /muted/);
  const { id } = box.start({ say: "The database is down.", kind: "emergency" });
  assert.strictEqual(box.current().kind, "emergency");
  box.end(id);
  assert.throws(() => box.start({ say: "x", kind: "urgent" }), /check or emergency/);
});

test("a scheduled emergency call is still one after a restart, so it rings while calls are muted", async () => {
  const dir = tmp();
  const before = new CallBox({ dir });
  before.schedule({ say: "The backup disk is full.", kind: "emergency", at: new Date(Date.now() + 150).toISOString() });
  for (const t of before.timers.values()) clearTimeout(t);   // the hub stops before it rings
  const after = new CallBox({ dir, allows: () => ({ ring: false, why: "calls are muted" }) });
  await new Promise((r) => setTimeout(r, 300));
  const cur = after.current();
  assert.deepStrictEqual([cur && cur.status, cur && cur.kind], ["ringing", "emergency"]);
  after.end(cur.id);
});
