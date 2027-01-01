// `arcflare gen edit`: the user's own clips and a prompt in, one edited video out.
//
// The model only decides: it fills in a small plan (which shots, in what order, the style, the words on screen). Everything
// that has to be exact is done here: finding the shots, checking the plan, the arithmetic, and the ffmpeg commands.
// ffmpeg is the user's own copy from PATH. ArcFlare does not ship one: the common builds are under the GPL.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const MAX_SHOTS = 60;        // what a small model can still choose from
const PIECE = 8;             // a long take is offered in pieces of about this many seconds
const MIN = 0.8;             // the shortest a shot may be on screen
const FADE = 0.5;            // a dissolve
const VIDEO = /\.(mp4|m4v|mov|mkv|webm|avi|mts|m2ts|3gp)$/i;

/** Looks are ffmpeg filters for the finished picture; pace is how long a shot without speech stays, in seconds. */
const STYLES = {
  clean: { what: "natural colours, plain cuts", pace: 4, join: "cut", look: "" },
  cinematic: { what: "film colours, black bars, slow, dissolves", pace: 5, join: "dissolve", bars: true,
    look: "curves=r='0/0 0.25/0.21 0.75/0.79 1/1':b='0/0.05 0.25/0.28 0.75/0.70 1/0.94',eq=contrast=1.06:saturation=1.08,vignette=PI/6" },
  punchy: { what: "strong colours, fast cuts, large captions; for social media", pace: 1.8, join: "cut", big: true,
    look: "eq=contrast=1.12:saturation=1.3" },
  vintage: { what: "faded film colours and grain", pace: 3.5, join: "cut", look: "curves=preset=vintage,eq=saturation=0.85,noise=alls=9:allf=t,vignette=PI/5" },
  mono: { what: "black and white", pace: 4, join: "cut", look: "hue=s=0,eq=contrast=1.15" },
  calm: { what: "soft colours, long shots, dissolves", pace: 6, join: "dissolve", look: "eq=contrast=0.95:brightness=0.02:saturation=0.88" },
};
const SHAPES = { wide: [1920, 1080], tall: [1080, 1920], square: [1080, 1080] };

// --------------------------------------------------------------- ffmpeg ----

const INSTALL = { win32: "winget install Gyan.FFmpeg", darwin: "brew install ffmpeg" }[process.platform] || "sudo apt install ffmpeg (or your distribution's own command)";

/** Run ffmpeg or ffprobe; resolves with what it printed. Killed with the signal. */
function run(cmd, args, { cwd, signal, onErrLine } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, signal, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    let err = "", line = "";
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => {
      err = (err + d).slice(-4000);
      if (!onErrLine) return;
      const parts = (line + d).split(/\r?\n|\r/);
      line = parts.pop();
      parts.forEach(onErrLine);
    });
    p.on("error", (e) => reject(e.code === "ENOENT" ? new Error(`editing needs ffmpeg and ffprobe, and ${cmd} is not on your PATH. Install it with: ${INSTALL}`) : e));
    p.on("close", (code) => {
      if (code === 0) return resolve(Buffer.concat(out));
      const why = err.trim().split("\n").slice(-3).join(" ").slice(0, 400);
      reject(Object.assign(new Error(`${cmd} failed: ${why || `exit code ${code}`}`), { stderr: err }));
    });
  });
}

// Only local files: a playlist renamed to .mp4 must not make ffmpeg fetch addresses.
const input = (file) => ["-protocol_whitelist", "file,pipe", "-i", file];
const ffmpeg = (args, o) => run("ffmpeg", ["-hide_banner", "-nostdin", "-y", ...args], o);

/** What this ffmpeg can do. Builds differ: some have no drawtext, some no libx264. */
async function abilities() {
  const [enc, fil] = (await Promise.all([ffmpeg(["-encoders"]), ffmpeg(["-filters"])])).map(String);
  const has = (list, name) => new RegExp(`\\s${name}\\s`).test(list);
  const first = ["libx264", process.platform === "darwin" ? "h264_videotoolbox" : "h264_mf", "libopenh264"].find((e) => has(enc, e));
  return { encoder: first || "mpeg4", text: has(fil, "drawtext") };
}

const quality = (encoder, crf) => (encoder === "libx264" ? ["-c:v", encoder, "-preset", "fast", "-crf", String(crf)]
  : ["-c:v", encoder, ...(encoder === "mpeg4" ? ["-q:v", "3"] : ["-b:v", "14M"])]);

// -------------------------------------------------------------- footage ----

async function probe(file) {
  const j = JSON.parse(await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_streams", "-show_format", "-of", "json", file]));
  const v = (j.streams || []).find((s) => s.codec_type === "video" && !(s.disposition && s.disposition.attached_pic));
  const duration = Number((v && v.duration) || (j.format && j.format.duration));
  if (!v || !(duration > 0)) throw new Error(`no video in ${path.basename(file)}`);
  const turn = Math.abs(Number(((v.side_data_list || []).find((s) => s.rotation != null) || {}).rotation || 0)) % 180 === 90;
  const [n, d] = String(v.avg_frame_rate).split("/").map(Number);
  return { file, duration, width: turn ? v.height : v.width, height: turn ? v.width : v.height, fps: n / d || 30,
    audio: (j.streams || []).some((s) => s.codec_type === "audio") };
}

/** Where the picture jumps, how much it moves, and where it is quiet: one pass over the file. */
async function analyse(clip, { signal } = {}) {
  const frames = [], quiet = [];
  let t = 0, from = null;
  await ffmpeg([...input(clip.file), ...(clip.audio ? ["-af", "silencedetect=n=-35dB:d=0.6"] : ["-an"]),
    "-vf", "scale=320:-2,select='gte(scene,0)',metadata=print", "-f", "null", "-"], {
    signal,
    onErrLine: (l) => {
      let m;
      if ((m = /pts_time:([\d.]+)/.exec(l))) t = Number(m[1]);
      else if ((m = /scene_score=([\d.]+)/.exec(l))) frames.push([t, Number(m[1])]);
      else if ((m = /silence_start: (-?[\d.]+)/.exec(l))) from = Math.max(0, Number(m[1]));
      else if ((m = /silence_end: ([\d.]+)/.exec(l)) && from != null) { quiet.push([from, Number(m[1])]); from = null; }
    },
  });
  if (from != null) quiet.push([from, clip.duration]);
  return { frames, quiet };
}

/** Cut one clip into shots: at every jump in the picture, and a long take again about every `piece` seconds, in a pause if there is one. */
function shotsOf(clip, { frames, quiet }, piece = PIECE) {
  const jumps = [];
  for (const [t, score] of frames) if (score > 0.3 && t - (jumps[jumps.length - 1] || 0) >= MIN) jumps.push(t);
  const shots = [];
  const ends = [...jumps, clip.duration];
  let start = 0;
  ends.forEach((end, i) => {
    // One frame short of a jump, so that rounding never shows a flash of the next scene.
    const stop = i < jumps.length ? end - 1 / clip.fps : end;
    const n = Math.max(1, Math.round((stop - start) / piece));
    let at = start;
    for (let k = 1; k <= n; k++) {
      let to = k === n ? stop : start + ((stop - start) * k) / n;
      if (k < n) {
        const pause = quiet.map(([a, b]) => (a + b) / 2).filter((p) => Math.abs(p - to) < piece / 3).sort((a, b) => Math.abs(a - to) - Math.abs(b - to))[0];
        if (pause) to = pause;
      }
      const inside = frames.filter(([t]) => t > at + 0.1 && t < to);
      const silent = quiet.reduce((s, [a, b]) => s + Math.max(0, Math.min(b, to) - Math.max(a, at)), 0);
      if (to - at >= 0.4) {
        shots.push({ clip, start: at, end: to, motion: inside.reduce((s, [, x]) => s + x, 0) / (inside.length || 1),
          sound: clip.audio && to - at - silent > 0.5, quiet: quiet.filter(([a, b]) => b > at && a < to) });
      }
      at = to;
    }
    start = end;
  });
  return shots;
}

/** A small picture from the middle of a shot, for a model that can see. */
const still = (shot, signal) => ffmpeg(["-ss", String((shot.start + shot.end) / 2), ...input(shot.clip.file), "-frames:v", "1", "-vf", "scale='min(512,iw)':-2",
  "-f", "image2pipe", "-c:v", "mjpeg", "-"], { signal });

// ----------------------------------------------------------------- plan ----

const length = (s) => s.end - s.start;

function planPrompt(shots, { prompt, style, length: want, shape, music }) {
  const list = shots.map((s) => `${s.id}. ${path.basename(s.clip.file)} at ${s.start.toFixed(1)} s, ${length(s).toFixed(1)} s long, ` +
    `${s.motion > 0.03 ? "lively" : s.motion > 0.008 ? "some movement" : "still"}, ${s.sound ? "has sound" : "silent"}${s.seen ? `. Shows: ${s.seen}` : ""}`);
  return [
    { role: "system", content: [
      "You are a video editor. You get a list of shots and a request. Answer with one JSON object: the plan of the edit.",
      "fits: first go through the whole list. true for every shot that could be part of this video, false for a shot that the request rules out.",
      "shots: the shots to use, in the order they should play. Use each shot at most once.",
      "  Take shots from every clip that fits, not only the first ones in the list. With a length, use about that many seconds divided by the style's seconds a shot.",
      "  shot: the number from the list. seconds: how long it stays on screen, or 0 to let the style decide. Keep shots where someone talks whole.",
      "  speed: 1 is normal, 0.5 is slow motion, 2 is fast. caption: words shown on screen, usually empty. Write captions only if the request wants text.",
      `style: ${Object.entries(STYLES).map(([k, v]) => `${k} (${v.what}; about ${v.pace} s a shot)`).join(", ")}.`,
      "join: cut or dissolve. shape: same as the clips, wide (16:9), tall (9:16, for phones) or square.",
      "length: how many seconds the whole video should be, or 0 if the request does not say.",
      "title: a short title shown at the start, or empty if the request does not ask for one.",
      "cut_pauses: false. Only true if the request asks to remove pauses or silence. clip_sound: true, or false to mute the clips.",
      "Write a title and captions in the language of the request. Never describe things that the list does not show.",
    ].join("\n") },
    { role: "user", content: `Shots:\n${list.join("\n")}\n\nRequest: ${prompt}` +
      (style ? `\nStyle: ${style}` : "") + (shape ? `\nShape: ${shape}` : "") + (want ? `\nLength: ${want} seconds` : "") +
      (music ? "\nMusic is added under the whole video." : "") },
  ];
}

const obj = (properties) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
// fits comes first, with a yes or no for every shot: small models forget a wish or a clip when they only have to write the choice.
const planSchema = (shots) => obj({
  fits: obj(Object.fromEntries(shots.map((s) => [s.id, { type: "boolean" }]))),
  style: { type: "string", enum: Object.keys(STYLES) },
  shape: { type: "string", enum: ["same", ...Object.keys(SHAPES)] },
  join: { type: "string", enum: ["cut", "dissolve"] },
  length: { type: "number" }, title: { type: "string" }, cut_pauses: { type: "boolean" }, clip_sound: { type: "boolean" },
  shots: { type: "array", minItems: 1, maxItems: shots.length,
    items: obj({ shot: { type: "integer" }, seconds: { type: "number" }, speed: { type: "number" }, caption: { type: "string" } }) },
});

const words = (s, max) => String(s == null ? "" : s).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/** The model's answer as a plan that can be made, or an error that says what was wrong. What the user set by flag wins. */
function readPlan(text, shots, set = {}) {
  const s = String(text).replace(/<think>[\s\S]*?<\/think>/g, "");
  let j;
  try { j = JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1)); } catch { throw new Error("the answer was not JSON"); }
  const style = set.style || (STYLES[j.style] ? j.style : "clean");
  const out = new Set(Object.entries(j.fits || {}).filter(([, yes]) => yes === false).map(([id]) => Number(id)));
  const seen = new Set();
  const named = (Array.isArray(j.shots) ? j.shots : []).flatMap((p) => {
    const shot = p && shots.find((x) => x.id === Number(p.shot));
    if (!shot || seen.has(shot.id)) return [];
    seen.add(shot.id);
    return [{ shot, seconds: Number(p.seconds) > 0 ? Number(p.seconds) : 0, speed: clamp(Number(p.speed) || 1, 0.5, 2), caption: words(p.caption, 120) }];
  });
  // Some answers rule out every shot they use. Then the list of shots to use is the one to believe.
  const fits = named.filter((x) => !out.has(x.shot.id)), picked = fits.length ? fits : named;
  if (!picked.length) throw new Error("it named no shot from the list");
  const goal = set.length || (Number(j.length) > 0 ? Number(j.length) : 0);
  // With a length to fill, every clip that fits gets a shot; timeline() then drops some from the clips with the most.
  // They go in before the last shot, which the request may have asked for as the ending.
  if (goal && j.fits) {
    const end = picked.length > 1 ? [picked.pop()] : [];
    for (const shot of shots) {
      if (j.fits[shot.id] === true && ![...picked, ...end].some((x) => x.shot.clip === shot.clip)) picked.push({ shot, seconds: STYLES[style].pace, speed: 1, caption: "" });
    }
    picked.push(...end);
  }
  return { style, shape: set.shape || (SHAPES[j.shape] ? j.shape : "same"), join: ["cut", "dissolve"].includes(j.join) ? j.join : STYLES[style].join,
    length: goal, title: words(j.title, 80),
    cutPauses: j.cut_pauses === true, clipSound: j.clip_sound !== false, shots: picked };
}

/** The part of a shot without its pauses, as [from, to] in the clip; a little of each pause stays. */
function withoutPauses({ start, end, quiet }) {
  const out = [];
  let at = start;
  for (const [a, b] of quiet) {
    const from = a + 0.15, to = b - 0.15;
    if (to <= at || from >= end || to - from < 0.3) continue;
    if (from - at > 0.25) out.push([at, from]);
    at = to;
  }
  if (end - at > 0.25) out.push([at, end]);
  return out;
}

/**
 * The timeline: one entry for each piece, with exact times. Models are bad at sums, so the length is made to fit here:
 * too much is taken from every shot alike, and shortened shots get their footage back when the video is too short.
 */
function timeline(plan) {
  const pace = STYLES[plan.style].pace;
  // A dissolve needs a longer shot than a cut: both its ends are mixed with another one.
  const least = plan.join === "dissolve" ? FADE * 2 + 0.2 : MIN;
  let items = plan.shots.map((p) => {
    const parts = plan.cutPauses && p.shot.sound ? withoutPauses(p.shot) : [[p.shot.start, p.shot.end]];
    const full = parts.reduce((s, [a, b]) => s + b - a, 0) / p.speed;
    return { ...p, parts, full, secs: Math.min(full, Math.max(least, p.seconds || (p.shot.sound && plan.clipSound ? full : pace))) };
  }).filter((x) => x.parts.length);
  // One take that goes on in the next shot: a dissolve there would play half a second of it twice, in the middle of a word.
  const goesOn = (a, b) => a.shot.clip === b.shot.clip && a.shot.end === b.shot.start && a.speed === b.speed && a.secs > a.full - 0.01 && (b.shot.sound || b.secs > b.full - 0.01);
  const total = () => items.reduce((s, x, i) => s + x.secs - (i && plan.join === "dissolve" && !goesOn(items[i - 1], x) ? FADE : 0), 0);
  const goal = plan.length;
  if (goal) {
    // Too many shots for the length would all flash by: drop some, each time from the clip that has the most.
    // A shot may stay 0.6 of the style's pace, still close enough to look like that style.
    const most = Math.max(1, Math.ceil(goal / (pace * 0.6)));
    while (items.length > most && total() > goal) {
      const count = (x) => items.filter((y) => y.shot.clip === x.shot.clip).length;
      const from = items.slice(0, -1).reduce((a, b) => (count(b) >= count(a) ? b : a));
      items = items.filter((x) => x !== from);
    }
    if (total() > goal) {
      // The longest shots give first, down to one common length, so that a shot that was short already is not squeezed to a flash.
      let left = goal + items.reduce((s, x) => s + x.secs, 0) - total(), n = items.length;
      for (const x of items.slice().sort((a, b) => a.secs - b.secs)) if (x.secs < left / n) { left -= x.secs; n--; }
      const most = Math.max(least, left / n);
      for (const x of items) x.secs = Math.min(x.secs, most);
    }
    while (items.length > 1 && total() > goal + 0.5) items.pop();
    const spare = items.reduce((s, x) => s + x.full - x.secs, 0), under = goal - total();
    if (under > 0 && spare > 0) for (const x of items) x.secs += (x.full - x.secs) * Math.min(1, under / spare);
  }
  return items.flatMap((x, n) => {
    const join = n && goesOn(items[n - 1], x) ? "cut" : plan.join;
    let left = x.secs * x.speed;
    // Speech starts at the start; a picture alone is best in the middle of its shot.
    const skip = x.shot.sound ? 0 : Math.max(0, x.full * x.speed - left) / 2;
    return x.parts.flatMap(([a, b]) => {
      const from = a + skip, dur = Math.min(b - from, left);
      if (dur < 0.1) return [];
      left -= dur;
      return [{ shot: x.shot, item: x, from, secs: dur / x.speed, speed: x.speed }];
    }).map((p, i) => ({ ...p, caption: x.caption, join: i ? "cut" : join }));
  });
}

/** Break a line of text so that it fits; drawtext does not wrap by itself. */
function wrap(text, width) {
  const lines = [""];
  for (const w of text.split(/\s+/)) {
    if (lines[lines.length - 1] && (lines[lines.length - 1] + " " + w).length > width) lines.push("");
    lines[lines.length - 1] += (lines[lines.length - 1] ? " " : "") + w;
  }
  return lines;
}

// --------------------------------------------------------------- render ----

function frameSize(plan, clip) {
  if (SHAPES[plan.shape]) return SHAPES[plan.shape];
  const k = Math.min(1, 1920 / Math.max(clip.width, clip.height));
  return [clip.width, clip.height].map((x) => Math.max(2, 2 * Math.round((x * k) / 2)));
}

/** Words on the picture. They reach ffmpeg in files, never in the filter text, so nothing in them can be read as a command. */
function textFilters(pieces, plan, { work, width, height }) {
  const style = STYLES[plan.style], out = [];
  const fonts = { win32: ["C:\\Windows\\Fonts\\arialbd.ttf"], darwin: ["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/Helvetica.ttc"] }[process.platform]
    // ffmpeg's own font option takes a family only, so the bold file is looked up where fontconfig has its tool.
    || [String(spawnSync("fc-match", ["-f", "%{file}", "sans:bold"]).stdout || "")];
  const font = fonts.find((f) => fs.existsSync(f));
  if (font) fs.copyFileSync(font, path.join(work, "font"));
  const put = (text, size, yOf, from, to) => wrap(text, Math.floor((width * 0.86) / (size * (text === text.toUpperCase() ? 0.76 : 0.66)))).forEach((l, i, all) => {
    const f = `t${out.length}.txt`;
    fs.writeFileSync(path.join(work, f), l);
    out.push(`drawtext=${font ? "fontfile=font" : "font=Sans"}:textfile=${f}:expansion=none:fontsize=${size}:fontcolor=white:borderw=${Math.ceil(size / 14)}:bordercolor=black@0.7:` +
      `x=(w-text_w)/2:y=${Math.round(yOf(all.length) + i * size * 1.25)}:enable='between(t,${from.toFixed(3)},${to.toFixed(3)})'`);
  });
  const base = Math.min(width, height), total = pieces[pieces.length - 1].at + pieces[pieces.length - 1].secs;
  const titled = plan.title ? Math.min(3, total) : 0;
  if (titled) put(plan.title, Math.round(base * 0.085), (n) => (height - n * base * 0.106) / 2, 0.2, titled);
  const size = Math.round(base * (style.big ? 0.075 : 0.05));
  const foot = style.bars && width > height ? (height - width / 2.39) / 2 : 0;
  pieces.forEach((p, i) => {
    if (!p.caption || (i && pieces[i - 1].item === p.item)) return;
    const last = pieces.filter((q) => q.item === p.item).pop(), to = last.at + last.secs - 0.02;
    // The title has the screen to itself; a caption with no time left after it would only flash by.
    if (titled && to - titled < 0.5) return;
    put(style.big ? p.caption.toUpperCase() : p.caption, size,
      (n) => (style.big ? height * 0.7 : height - foot - height * 0.07) - n * size * 1.25, Math.max(p.at, titled), to);
  });
  return out;
}

async function render(pieces, plan, { work, can, music, signal, onStage }) {
  const [width, height] = frameSize(plan, pieces[0].shot.clip);
  const fps = [24, 25, 30, 50, 60].reduce((a, b) => (Math.abs(b - pieces[0].shot.clip.fps) < Math.abs(a - pieces[0].shot.clip.fps) ? b : a));
  const sound = plan.clipSound && pieces.some((p) => p.shot.clip.audio);

  // Every piece first becomes a file of exactly the same kind and a whole number of frames; that is what keeps sound and picture together.
  const groups = [];
  let at = 0;
  for (const [i, p] of pieces.entries()) {
    onStage(`cutting shot ${i + 1} of ${pieces.length}`);
    const frames = Math.max(2, Math.round(p.secs * fps));
    p.secs = frames / fps;
    const prev = pieces[i - 1];
    const soft = i > 0 && p.join === "dissolve" && Math.min(prev.secs, p.secs) > FADE * 2 + 0.1;
    at -= soft ? FADE : 0;
    p.at = at;
    at += p.secs;
    const len = p.secs.toFixed(6);
    await ffmpeg(["-ss", p.from.toFixed(3), ...input(p.shot.clip.file),
      "-filter_complex", `[0:v:0]setpts=(PTS-STARTPTS)/${p.speed},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,` +
        `fps=${fps},tpad=stop_mode=clone:stop_duration=2,trim=end_frame=${frames},format=yuv420p[v];` +
        (sound && p.shot.clip.audio ? `[0:a:0]asetpts=PTS-STARTPTS,atempo=${p.speed},aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:${len},` +
          `afade=t=in:d=0.01,afade=t=out:st=${(p.secs - 0.01).toFixed(6)}:d=0.01[a]` : `anullsrc=r=48000:cl=stereo,atrim=0:${len}[a]`),
      "-map", "[v]", "-map", "[a]", ...quality(can.encoder, 14), "-bf", "0", "-c:a", "pcm_s16le", "-ar", "48000", "-map_metadata", "-1", `s${i}.mov`], { cwd: work, signal });
    if (!i || soft) groups.push([]);
    groups[groups.length - 1].push({ file: `s${i}.mov`, secs: p.secs });
  }

  onStage("putting it together");
  groups.forEach((g, i) => fs.writeFileSync(path.join(work, `g${i}.txt`), g.map((x) => `file ${x.file}\n`).join("")));
  const f = [];
  let v = "0:v", a = "0:a", len = groups[0].reduce((s, x) => s + x.secs, 0);
  groups.slice(1).forEach((g, k) => {
    f.push(`[${v}]settb=AVTB[l${k}];[${k + 1}:v]settb=AVTB[r${k}];[l${k}][r${k}]xfade=duration=${FADE}:offset=${(len - FADE).toFixed(6)}[v${k}]`, ...(sound ? [`[${a}][${k + 1}:a]acrossfade=d=${FADE}[a${k}]`] : []));
    [v, a] = [`v${k}`, `a${k}`];
    len += g.reduce((s, x) => s + x.secs, 0) - FADE;
  });
  const style = STYLES[plan.style];
  const bar = Math.round((height - width / 2.39) / 2);
  f.push(`[${v}]${[style.look, style.bars && bar > 0 && `drawbox=y=0:h=${bar}:w=iw:color=black:t=fill,drawbox=y=ih-${bar}:h=${bar}:w=iw:color=black:t=fill`,
    ...(can.text ? textFilters(pieces, plan, { work, width, height }) : []), "format=yuv420p"].filter(Boolean).join(",")}[vout]`);
  if (music) {
    const end = `atrim=0:${len.toFixed(3)},afade=t=out:st=${Math.max(0, len - 1.5).toFixed(3)}:d=1.5`;
    f.push(`[${groups.length}:a:0]aresample=48000,aformat=channel_layouts=stereo,${end},volume=${sound ? 0.5 : 1}[m]`);
    // The music steps back while the clips are loud.
    if (sound) f.push(`[${a}]asplit[c1][c2]`, "[m][c1]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[low]", "[c2][low]amix=inputs=2:duration=first:normalize=0[mix]");
    a = sound ? "mix" : "m";
  }
  const heard = sound || music;
  if (heard) f.push(`[${a}]loudnorm=I=-14:TP=-1.5,aresample=48000[aout]`);
  // Long filter texts go in a file: a command line on Windows ends at 32,000 characters.
  fs.writeFileSync(path.join(work, "filters.txt"), f.join(";\n"));
  const args = (option) => [
    ...groups.flatMap((_, i) => ["-f", "concat", "-i", `g${i}.txt`]), ...(music ? ["-stream_loop", "-1", ...input(music)] : []),
    option, "filters.txt", "-map", "[vout]", ...(heard ? ["-map", "[aout]", "-c:a", "aac", "-b:a", "192k"] : []),
    ...quality(can.encoder, 19), "-r", String(fps), "-t", len.toFixed(3), "-map_metadata", "-1", "-movflags", "+faststart", "out.mp4"];
  // ffmpeg 7 renamed this option and later dropped the old name.
  await ffmpeg(args("-filter_complex_script"), { cwd: work, signal })
    .catch((e) => { if (/filter_complex_script/.test(e.stderr || "")) return ffmpeg(args("-/filter_complex"), { cwd: work, signal }); throw e; });
  return { width, height, fps, seconds: len, sound: Boolean(heard) };
}

// ----------------------------------------------------------------- edit ----

/** Everything that can be refused before a model is loaded. `words` are the command's loose words: clips and the prompt, in any order. */
function checkEdit({ words: given = [], style, shape, length: want, music, out }) {
  const clips = [], prompt = [];
  // The shells on Windows pass *.mp4 on as it is.
  const named = given.flatMap((w) => {
    if (!path.basename(w).startsWith("*.") || !VIDEO.test(w) || !fs.existsSync(path.dirname(w))) return [w];
    const ext = path.extname(w).toLowerCase();
    const found = fs.readdirSync(path.dirname(w)).filter((f) => path.extname(f).toLowerCase() === ext).sort().map((f) => path.join(path.dirname(w), f));
    return found.length ? found : [w];
  });
  for (const w of named) {
    if (VIDEO.test(w) && (fs.existsSync(w) || !/\s/.test(w))) {
      if (!fs.existsSync(w)) throw new Error(`no such file: ${w}`);
      if (!clips.includes(path.resolve(w))) clips.push(path.resolve(w));
    } else if (w && !/\s/.test(w) && /\.\w+$/.test(w) && fs.existsSync(w)) throw new Error(`${w} is not a video clip this can edit`);
    else if (w) prompt.push(w);
  }
  const usage = 'arcflare gen edit "a fast travel video with a title" beach.mp4 city.mp4';
  if (!clips.length) throw new Error(`give the clips to edit: ${usage}`);
  if (!prompt.join(" ").trim()) throw new Error(`say what you want: ${usage}`);
  if (style != null && !STYLES[style]) throw new Error(`unknown style "${style}". Styles: ${Object.keys(STYLES).join(", ")}`);
  if (shape != null && !SHAPES[shape]) throw new Error(`unknown shape "${shape}". Shapes: ${Object.keys(SHAPES).join(", ")}`);
  if (want != null && !(Number(want) >= 1 && Number(want) <= 3600)) throw new Error("--length is a number of seconds, from 1 to 3600");
  if (music != null && !fs.existsSync(music)) throw new Error(`no such music file: ${music}`);
  if (out != null && !/\.mp4$/i.test(out)) throw new Error("the edited video is an .mp4: give -o a name that ends in .mp4");
  return { clips, prompt: prompt.join(" ").trim().slice(0, 2000), style, shape, length: want == null ? 0 : Number(want), music: music && path.resolve(music) };
}

/**
 * Edit the clips. `ask(messages, options)` sends a chat to the model and resolves with its answer; `sees` says that it
 * takes pictures. Nothing is written before the edit is finished, and never over a file that exists.
 */
async function edit(opts) {
  const o = checkEdit(opts);
  const { ask, sees, signal, onStage = () => {} } = opts;
  const can = await abilities();
  const clips = [];
  for (const [i, file] of o.clips.entries()) {
    onStage(`reading clip ${i + 1} of ${o.clips.length}`);
    const clip = await probe(file);
    clips.push([clip, await analyse(clip, { signal })]);
  }
  if (o.music && !/"audio"/.test(await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_entries", "stream=codec_type", "-of", "json", o.music]))) throw new Error(`no sound in ${path.basename(o.music)}`);

  const footage = clips.reduce((s, [c]) => s + c.duration, 0);
  let shots = clips.flatMap(([c, a]) => shotsOf(c, a, Math.max(PIECE, (footage / MAX_SHOTS) * 1.3)));
  const found = shots.length;
  if (found > MAX_SHOTS) {
    const keep = new Set(shots.slice().sort((a, b) => length(b) - length(a)).slice(0, MAX_SHOTS));
    shots = shots.filter((s) => keep.has(s));
  }
  if (!shots.length) throw new Error("the clips are too short to edit");
  shots.forEach((s, i) => { s.id = i + 1; });

  if (sees) {
    for (const s of shots) {
      onStage(`looking at shot ${s.id} of ${shots.length}`);
      const jpg = await still(s, signal);
      s.seen = words(await ask([{ role: "user", content: [
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpg.toString("base64")}` } },
        { type: "text", text: "Say in one short sentence what this video frame shows." }] }], { max_tokens: 80, temperature: 0.2 }), 200);
    }
  }

  onStage("planning the edit");
  const messages = planPrompt(shots, o);
  const options = { temperature: 0.3, max_tokens: 400 + shots.length * 60, response_format: { type: "json_schema", json_schema: { name: "edit", strict: true, schema: planSchema(shots) } } };
  let plan;
  for (let left = 1; !plan; left--) {
    const answer = await ask(messages, options);
    if (signal && signal.aborted) throw new Error("stopped");
    try { plan = readPlan(answer, shots, o); } catch (e) {
      if (!left) throw new Error(`the model made no plan that works (${e.message}). Try again, or use a larger model with -m`);
      messages.push({ role: "assistant", content: answer }, { role: "user", content: `That does not work: ${e.message}. Answer again, with only the JSON object.` });
    }
  }

  const pieces = timeline(plan);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "arcflare-edit-"));
  try {
    const made = await render(pieces, plan, { work, can, music: o.music, signal, onStage });
    const { nextFree } = require("./index");
    const base = path.resolve(opts.out || path.join(process.cwd(), `${path.parse(o.clips[0]).name}-edit.mp4`));
    fs.mkdirSync(path.dirname(base), { recursive: true });
    const file = nextFree(base);
    fs.copyFileSync(path.join(work, "out.mp4"), file, fs.constants.COPYFILE_EXCL);
    return { ...made, file, bytes: fs.statSync(file).size, plan, pieces, shots: shots.length, found, noText: !can.text && Boolean(plan.title || plan.shots.some((p) => p.caption)) };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

module.exports = { STYLES, SHAPES, MAX_SHOTS, abilities, checkEdit, edit, probe, analyse, shotsOf, planPrompt, planSchema, readPlan, withoutPauses, timeline, wrap, textFilters };
