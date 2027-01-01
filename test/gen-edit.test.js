// `arcflare gen edit`. The model is a function here; ffmpeg is the real one, and its tests are skipped where there is none.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

process.env.ARCFLARE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "af-edit-home-"));
const E = require("../lib/gen/edit");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-edit-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const touch = (name) => { const f = path.join(dir, name); fs.writeFileSync(f, "x"); return f; };

const clip = { file: "/v/talk.mp4", duration: 20, width: 1920, height: 1080, fps: 30, audio: true };
const shot = (id, start, end, more = {}) => ({ id, clip, start, end, motion: 0, sound: false, quiet: [], ...more });
const answer = (o) => JSON.stringify({ style: "clean", shape: "same", join: "cut", length: 0, title: "", cut_pauses: false, clip_sound: true, shots: [], ...o });
const use = (...ids) => ids.map((n) => ({ shot: n, seconds: 0, speed: 1, caption: "" }));

test("clips and the prompt are told apart, and a bad request is refused at once", () => {
  const a = touch("a.mp4"), b = touch("my holiday.MOV");
  const r = E.checkEdit({ words: ["make it fast", a, b, a] });
  assert.deepStrictEqual([r.prompt, r.clips], ["make it fast", [a, b]]);
  assert.strictEqual(E.checkEdit({ words: ["turn a.mp4 and b.mp4", "into one", a] }).prompt, "turn a.mp4 and b.mp4 into one");
  fs.mkdirSync(path.join(dir, "Jane Doe"));
  const c = touch(path.join("Jane Doe", "c.mov"));
  touch(path.join("Jane Doe", "xmov"));
  assert.deepStrictEqual(E.checkEdit({ words: ["x", path.join(dir, "*.mov"), path.join(dir, "Jane Doe", "*.mov")] }).clips, [b, c], "Windows shells leave * to the program");
  assert.throws(() => E.checkEdit({ words: ["x", path.join(dir, "*.webm")] }), /no such file/);
  assert.throws(() => E.checkEdit({ words: ["x", path.join(dir, "gone.mp4")] }), /no such file/);
  assert.throws(() => E.checkEdit({ words: ["x", a, touch("photo.jpg")] }), /photo\.jpg is not a video/);
  assert.throws(() => E.checkEdit({ words: ["make it fast"] }), /give the clips/);
  assert.throws(() => E.checkEdit({ words: [a] }), /say what you want/);
  for (const [bad, why] of [[{ style: "nice" }, /Styles: clean/], [{ shape: "round" }, /Shapes: wide/], [{ length: "soon" }, /--length/], [{ music: "no.mp3" }, /no such music/], [{ out: "x.avi" }, /\.mp4/]]) {
    assert.throws(() => E.checkEdit({ words: ["x", a], ...bad }), why);
  }
});

test("a clip is cut where the picture jumps, and a long take in its pauses", () => {
  const frames = Array.from({ length: 600 }, (_, i) => [i / 30, i === 90 ? 0.9 : 0.01]);
  const shots = E.shotsOf(clip, { frames, quiet: [[10.5, 11.5]] });
  assert.deepStrictEqual(shots.map((s) => [+s.start.toFixed(2), +s.end.toFixed(2)]), [[0, 2.97], [3, 11], [11, 20]]);
});

test("a plan is checked: unknown and repeated shots go, numbers are kept in range, flags win", () => {
  const shots = [shot(1, 0, 4), shot(2, 4, 8)];
  const p = E.readPlan("Here you go: " + answer({ style: "disco", shots: [...use(2, 9, 2), { shot: 1, seconds: -3, speed: 50, caption: "a\n\u009bb" }] }), shots, { shape: "tall" });
  assert.deepStrictEqual(p.shots.map((s) => [s.shot.id, s.seconds, s.speed, s.caption]), [[2, 0, 1, ""], [1, 0, 2, "a b"]]);
  assert.deepStrictEqual([p.style, p.shape], ["clean", "tall"]);
  assert.deepStrictEqual(E.readPlan(answer({ fits: { 1: false, 2: true }, shots: use(1, 2) }), shots).shots.map((s) => s.shot.id), [2], "a shot that does not fit stays out");
  assert.deepStrictEqual(E.readPlan(answer({ fits: { 1: false, 2: false }, shots: use(2) }), shots).shots.map((s) => s.shot.id), [2], "ruling out everything is not an answer");
  const more = [...shots, shot(3, 0, 8, { clip: { ...clip, file: "/v/b.mp4" } })], forgot = { fits: { 1: true, 2: true, 3: true }, shots: use(1, 2) };
  assert.deepStrictEqual(E.readPlan(answer(forgot), more, { length: 10 }).shots.map((s) => s.shot.id), [1, 3, 2], "a clip that fits is not forgotten, and the ending stays");
  assert.deepStrictEqual(E.readPlan(answer(forgot), more).shots.map((s) => s.shot.id), [1, 2]);
  assert.throws(() => E.readPlan(answer({ shots: use(9) }), shots), /no shot from the list/);
  assert.throws(() => E.readPlan("I cannot do that", shots), /not JSON/);
});

test("the length is made to fit, whatever the model's sums were", () => {
  const shots = [1, 2, 3, 4].map((n) => shot(n, n * 10, n * 10 + 8));
  const secs = (o, set) => E.timeline(E.readPlan(answer({ shots: use(1, 2, 3, 4), ...o }), shots, set)).reduce((s, p) => s + p.secs, 0);
  assert.ok(Math.abs(secs({}, { length: 6 }) - 6) < 0.01, "shorter");
  assert.ok(Math.abs(secs({}, { length: 25 }) - 25) < 0.01, "longer, from footage that was left out");
  assert.ok(Math.abs(secs({}, { length: 90 }) - 32) < 0.01, "never more than the footage");
  const mixed = E.timeline(E.readPlan(answer({ shots: use(1, 2) }), [shots[0], shot(2, 20, 28, { sound: true })], { length: 6 }));
  assert.ok(mixed.every((p) => p.secs > 1.5), "a silent shot is not squeezed away by one with sound");
  const brief = E.timeline(E.readPlan(answer({ shots: [...use(1, 2, 3).map((x) => ({ ...x, seconds: 8 })), ...use(4).map((x) => ({ ...x, seconds: 2 }))] }), shots, { length: 10 }));
  assert.ok(brief[3].secs > 1.99, "the longest shots give first, and a short one keeps its time");
  assert.ok(secs({}, { length: 2 }) <= 2.5, "shots are dropped when there is no room for all");
});

test("too many shots for the length are thinned out, and every clip keeps one", () => {
  const other = { ...clip, file: "/v/b.mp4" };
  const shots = [1, 2, 3, 4, 5, 6, 7].map((n) => shot(n, n * 10, n * 10 + 8)).concat(shot(8, 0, 8, { clip: other }));
  const t = E.timeline(E.readPlan(answer({ style: "calm", length: 14, shots: use(1, 2, 3, 4, 5, 6, 7, 8) }), shots));
  assert.deepStrictEqual(t.map((p) => p.shot.id), [1, 2, 3, 8]);
  assert.ok(Math.abs(t.reduce((s, p) => s + p.secs, 0) - 14) < 0.01);
});

test("silent pauses are taken out of speech, and the rest stays in order", () => {
  const talk = shot(1, 0, 10, { sound: true, quiet: [[3, 5], [9.5, 10]] });
  const t = E.timeline(E.readPlan(answer({ cut_pauses: true, join: "dissolve", shots: use(1) }), [talk]));
  assert.deepStrictEqual(t.map((p) => [+p.from.toFixed(2), +p.secs.toFixed(2), p.join]), [[0, 3.15, "dissolve"], [4.85, 5.15, "cut"]]);
});

test("one long take is not dissolved into itself, and dissolves do not change the length", () => {
  const shots = [shot(1, 0, 8, { sound: true }), shot(2, 8, 16, { sound: true }), shot(3, 30, 38, { sound: true })];
  const made = (o) => E.timeline(E.readPlan(answer({ join: "dissolve", shots: use(1, 2, 3), ...o }), shots));
  assert.deepStrictEqual(made({}).map((p) => p.join), ["dissolve", "cut", "dissolve"]);
  const short = made({ length: 6, shots: [...use(1, 2), { ...use(3)[0], seconds: 0.5 }] });
  assert.ok(short.every((p) => p.join === "dissolve" && p.secs > 1.19));
  assert.ok(Math.abs(short.reduce((s, p) => s + p.secs, 0) - 1 - 6) < 0.01);
});

test("captions wait until the title is gone", () => {
  const piece = (at, secs, caption) => ({ at, secs, caption, item: {} });
  const on = (title) => E.textFilters([piece(0, 2, "one"), piece(2, 2, "two"), piece(4, 2, "three")], { style: "punchy", title }, { work: dir, width: 1080, height: 1920 })
    .map((f) => /between\(t,([\d.]+),([\d.]+)/.exec(f).slice(1).map(Number));
  assert.deepStrictEqual(on("Hello"), [[0.2, 3], [3, 3.98], [4, 5.98]]);
  assert.deepStrictEqual(on(""), [[0, 1.98], [2, 3.98], [4, 5.98]]);
});

const none = spawnSync("ffmpeg", ["-version"]).status !== 0 && "no ffmpeg on this machine";
const ff = (...args) => assert.strictEqual(spawnSync("ffmpeg", ["-v", "error", "-y", ...args]).status, 0);
const seconds = (file, stream) => Number(spawnSync("ffprobe", ["-v", "error", "-select_streams", stream, "-show_entries", "stream=duration", "-of", "csv=p=0", file]).stdout);

test("a real edit: the right length, sound and picture together, and no file is replaced", { skip: none, timeout: 300000 }, async () => {
  const red = path.join(dir, "red.mp4"), two = path.join(dir, "it's two.mp4"), song = path.join(dir, "song.wav"), out = path.join(dir, "out.mp4");
  ff("-f", "lavfi", "-i", "color=red:s=320x240:r=25:d=4", "-f", "lavfi", "-i", "sine=d=4", "-pix_fmt", "yuv420p", red);
  ff("-f", "lavfi", "-i", "color=green:s=240x320:r=30:d=3", "-f", "lavfi", "-i", "testsrc=s=240x320:r=30:d=3", "-filter_complex", "concat=n=2", "-pix_fmt", "yuv420p", two);
  ff("-f", "lavfi", "-i", "sine=f=220:d=2", song);
  fs.writeFileSync(out, "mine");
  const before = [red, two].map((f) => fs.readFileSync(f));
  const asked = [];
  const r = await E.edit({ words: ["a short film", red, two], music: song, out, sees: true, ask: async (messages, o) => {
    asked.push(messages);
    if (!o.response_format) return "a plain colour";
    // The first plan is useless; the editor asks once more.
    if (asked.filter((m) => m[0].role === "system").length === 1) return "no";
    return answer({ style: "cinematic", join: "dissolve", title: "100% 'mine': %{pts}, [x];", shots: [{ shot: 2, seconds: 2, speed: 2, caption: "one\\two" }, ...use(1, 3)] });
  } });
  assert.strictEqual(r.shots, 3, "the jump in the second clip was found");
  assert.match(asked[3][1].content, /it's two\.mp4 at 3\.0 s.*Shows: a plain colour/);
  assert.strictEqual(r.file, path.join(dir, "out-2.mp4"));
  assert.strictEqual(fs.readFileSync(out, "utf8"), "mine");
  assert.deepStrictEqual([red, two].map((f) => fs.readFileSync(f)), before);
  for (const s of ["v:0", "a:0"]) assert.ok(Math.abs(seconds(r.file, s) - r.seconds) < 0.1, `${s} is ${seconds(r.file, s)} s, the plan ${r.seconds} s`);
  const mute = await E.edit({ words: ["x", red, two], out, ask: async () => answer({ join: "dissolve", clip_sound: false, shots: use(1, 2, 3) }) });
  assert.strictEqual(mute.sound, false);
  assert.ok(!(seconds(mute.file, "a:0") > 0), "no sound track when nothing is heard");
  assert.deepStrictEqual(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("arcflare-edit-")), []);
});
