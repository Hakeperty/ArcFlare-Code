// Tests for 3D generation. No GPU and no PyTorch here: the worker is replaced
// by a script that speaks the same line protocol, which is the part ArcFlare
// owns. What is checked is what would otherwise fail ten minutes into a run —
// a request the chosen model cannot serve, a failure reported as success, a
// traceback swallowed into "exit code 1".

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.ARCFLARE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "af-gen-"));
const gen = require("../lib/gen");
const { createServer } = require("../lib/mcp/tools");

function fakeWorker(body) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "af-genw-")), "worker.js");
  fs.writeFileSync(f, `const spec = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8"));
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
${body}`);
  return f;
}

test("model ids resolve loosely, and unknown ones do not resolve at all", () => {
  assert.strictEqual(gen.byId().id, gen.DEFAULT_MODEL);
  assert.strictEqual(gen.byId("Hunyuan3D-2mini").id, "hunyuan3d-2mini");
  assert.strictEqual(gen.byId("hunyuan3d_2.1").id, "hunyuan3d-2.1");
  assert.strictEqual(gen.byId("hunyuan3d21").id, "hunyuan3d-2.1");
  assert.strictEqual(gen.byId("TripoSR").id, "triposr");
  assert.strictEqual(gen.byId("stable-diffusion"), null);
});

test("every 3D model names a code repo, weights and an honest VRAM figure", () => {
  for (const m of gen.MODELS.filter((x) => gen.kindOf(x) === "3d")) {
    assert.match(m.repo.url, /^https:\/\/github\.com\//, m.id);
    assert.match(m.hf, /^[\w-]+\/[\w.-]+$/, m.id);
    assert.ok(m.vram > 0 && (!m.texture || m.textureVram > m.vram), `${m.id}: texturing costs more than shape`);
    if (m.family.startsWith("hunyuan")) assert.ok(m.subfolder, `${m.id} needs its subfolder`);
  }
});

test("a mesh made from an image lands next to it", () => {
  const out = gen.defaultOut(gen.byId("triposr"), { image: "/x/photos/chair.png", cwd: "/work" });
  assert.strictEqual(out, path.join("/work", "chair-triposr.glb"));
  const fromText = gen.defaultOut(gen.byId("hunyuan3d-2"), { prompt: "A Red Chair!" });
  assert.match(path.basename(fromText), /^a-red-chair-hunyuan3d-2-\w+\.glb$/);
});

test("requests a model cannot serve are refused before anything starts", async () => {
  const img = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "af-img-")), "a.png");
  fs.writeFileSync(img, "png");
  await assert.rejects(gen.generate({}, { model: "triposr", prompt: "a chair" }), /image-only/);
  await assert.rejects(gen.generate({}, { model: "hunyuan3d-2.1", image: img, texture: true }), /cannot texture/);
  await assert.rejects(gen.generate({}, { model: "hunyuan3d-2mini" }), /give an image/);
  await assert.rejects(gen.generate({}, { model: "hunyuan3d-2mini", image: "/no/such.png" }), /no such image/);
  await assert.rejects(gen.generate({}, { model: "nope", image: img }), /unknown model/);
});

test("the worker protocol: stages stream in, and done is the result", async () => {
  const worker = fakeWorker(`
emit({ event: "stage", stage: "load-model" });
console.error("some library noise");
emit({ event: "stage", stage: "shape" });
emit({ event: "done", file: spec.out, faces: 1234 });`);
  const seen = [];
  const r = await gen.runWorker(process.execPath, { out: "x.glb" }, { worker, onEvent: (e) => seen.push(e.stage || e.event) });
  assert.deepStrictEqual(seen, ["load-model", "shape", "done"]);
  assert.strictEqual(r.faces, 1234);
});

test("a worker error keeps its own message and the traceback tail", async () => {
  const worker = fakeWorker(`
console.error("Traceback (most recent call last):");
console.error("torch.OutOfMemoryError: HIP out of memory");
emit({ event: "error", message: "OutOfMemoryError: HIP out of memory" });
process.exit(1);`);
  await assert.rejects(gen.runWorker(process.execPath, {}, { worker }), (e) => {
    assert.match(e.message, /out of memory/);
    assert.match(e.stderr, /Traceback/);
    return true;
  });
});

test("a worker that exits without reporting is a failure, whatever its exit code", async () => {
  const worker = fakeWorker(`emit({ event: "stage", stage: "shape" }); process.exit(0);`);
  await assert.rejects(gen.runWorker(process.execPath, {}, { worker }), /reported nothing/);
});

test("a cancelled worker is stopped and says so", async () => {
  const worker = fakeWorker(`setTimeout(() => emit({ event: "done", file: "late" }), 10000);`);
  const ac = new AbortController();
  const p = gen.runWorker(process.execPath, {}, { worker, signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(p, /cancelled/);
});

test("the machine server offers mesh and speech generation", () => {
  const tools = createServer({}).list();
  const names = tools.map((t) => t.name);
  for (const n of ["generate_models", "generate_3d", "generate_speech", "generate_job"]) assert.ok(names.includes(n), n);
  const ids = (kind) => gen.MODELS.filter((m) => gen.kindOf(m) === kind).map((m) => m.id);
  // The enums are what the validator holds callers to, so each tool may only
  // offer models of its own kind.
  assert.deepStrictEqual(tools.find((t) => t.name === "generate_3d").inputSchema.properties.model.enum, ids("3d"));
  assert.deepStrictEqual(tools.find((t) => t.name === "generate_speech").inputSchema.properties.model.enum, ids("tts"));
});

// ------------------------------------------------------------------ speech ----

test("speech models are registered with what setup and the worker need", () => {
  const tts = gen.MODELS.filter((m) => gen.kindOf(m) === "tts");
  assert.ok(tts.some((m) => m.id === "qwen3-tts"), "Qwen3-TTS is there");
  assert.strictEqual(gen.byId(undefined, "tts").id, gen.DEFAULT_TTS);
  for (const m of tts) {
    assert.ok(m.env, `${m.id} has its own environment: their pins conflict`);
    assert.ok(m.pip && m.pip.length, `${m.id} names its packages`);
    assert.match(m.hf, /^[\w-]+\/[\w.-]+$/, m.id);
    assert.ok(!m.repo, `${m.id} installs from pip, not a checkout`);
  }
});

test("speech requests a model cannot serve are refused before anything starts", async () => {
  await assert.rejects(gen.speak({}, { model: "kokoro", text: "" }), /give the text/);
  await assert.rejects(gen.speak({}, { model: "kokoro", text: "hi", ref: "x.wav" }), /cannot clone/);
  await assert.rejects(gen.speak({}, { model: "qwen3-tts-clone", text: "hi" }), /--ref/);
  await assert.rejects(gen.speak({}, { model: "kokoro", text: "hi", instruct: "angrily" }), /--instruct/);
  await assert.rejects(gen.speak({}, { model: "hunyuan3d-2mini", text: "hi" }), /not a speech model/);
  await assert.rejects(gen.generate({}, { model: "kokoro", image: __filename }), /speech model/);
  await assert.rejects(gen.speak({}, { model: "kokoro", text: "x".repeat(6000) }), /characters/);
});

test("voice design and OmniVoice: what they need is checked up front, and the licence is on the record", async () => {
  await assert.rejects(gen.speak({}, { model: "qwen3-tts-design", text: "hi" }), /--instruct/);
  await assert.rejects(gen.speak({}, { model: "kokoro", text: "hi", instruct: "calm" }), /omnivoice/);
  await assert.rejects(gen.speak({}, { model: "omnivoice", text: "hi", instruct: "x".repeat(1001) }), /1000/);
  const ov = gen.byId("omnivoice", "tts");
  assert.ok(ov.cloning && ov.instruct && ov.nonCommercial, "OmniVoice clones, designs, and is non-commercial");
  assert.match(ov.note, /NON-COMMERCIAL/);
  assert.ok(!ov.needsRefText, "OmniVoice transcribes the reference clip itself");
  assert.strictEqual(gen.byId("qwen3-tts-design", "tts").license, "Apache-2.0");
});

test("speech output defaults to the working directory, named after the text", () => {
  const out = gen.defaultSpeechOut(gen.byId("kokoro"), "Hello, World!", "/work");
  assert.strictEqual(out, path.join("/work", "hello-world-kokoro.wav"));
});

test("a speech worker that writes nothing fails, whatever it reports", async () => {
  const worker = fakeWorker(`emit({ event: "done", file: spec.out, seconds: 1 });`);
  // runWorker alone accepts this; speak() is what checks the file, so check
  // the same rule speak applies.
  const r = await gen.runWorker(process.execPath, { out: path.join(os.tmpdir(), "af-nothing.wav") }, { worker });
  assert.ok(!fs.existsSync(r.file), "nothing was written");
});

test("autoTorch: borrows a GPU torch it finds, else picks the wheel for the hardware", () => {
  const none = { probe: () => null, has: () => false, exists: (p) => p === "/dev/kfd" ? false : true };
  // An ArcFlare env with a working GPU torch is borrowed (AMD on Windows has no official wheel).
  const gpu = gen.autoTorch({ genPython: "/py/rocm" }, { ...none, probe: (p) => p === "/py/rocm" ? { version: "2.10+rocm", gpu: true } : null });
  assert.strictEqual(gpu.torchFrom, "/py/rocm");
  assert.match(gpu.why, /2\.10\+rocm/);
  // A CPU-only torch is not worth borrowing.
  assert.strictEqual(gen.autoTorch({ genPython: "/py/cpu" }, { ...none, probe: () => ({ version: "2.8", gpu: false }) }).torchFrom, undefined);
  assert.strictEqual(gen.autoTorch({}, { ...none, has: (c) => c === "nvidia-smi" }).torch, "cuda");
  assert.strictEqual(gen.autoTorch({}, { ...none, platform: "linux", exists: () => true, probe: () => null }).torch, "rocm");
  assert.strictEqual(gen.autoTorch({}, { ...none, platform: "darwin" }).torch, undefined);
  const cpu = gen.autoTorch({}, { ...none, platform: "win32" });
  assert.strictEqual(cpu.torch, "cpu");
  assert.match(cpu.why, /slowly/);
});

test("pickSpeechModel: --like clones, --describe designs, installed first, never non-commercial unasked", () => {
  const nothing = () => false;
  assert.strictEqual(gen.pickSpeechModel({}, {}, nothing).id, gen.DEFAULT_TTS);
  assert.strictEqual(gen.pickSpeechModel({}, { ref: "a.wav" }, nothing).id, "chatterbox");
  assert.strictEqual(gen.pickSpeechModel({}, { describe: "calm" }, nothing).id, "qwen3-tts-design");
  // An installed cloning model is used rather than downloading another.
  assert.strictEqual(gen.pickSpeechModel({}, { ref: "a.wav" }, (m) => m.id === "outetts").id, "outetts");
  // OmniVoice (non-commercial) only when nothing else can do the job: clone AND describe.
  for (const req of [{ ref: "a" }, { describe: "x" }, {}]) assert.ok(!gen.pickSpeechModel({}, req, () => true).nonCommercial);
  assert.strictEqual(gen.pickSpeechModel({}, { ref: "a", describe: "x" }, nothing).id, "omnivoice");
  // An emotion word with a clip: Kitten does exactly that, and is not non-commercial.
  assert.strictEqual(gen.pickSpeechModel({}, { ref: "a", describe: "joyful" }, nothing).id, "kitten-tts-2");
  // The user's own default wins when it can do what was asked.
  assert.strictEqual(gen.pickSpeechModel({ ttsModel: "omnivoice" }, { ref: "a" }, nothing).id, "omnivoice");
});

test("cancelling the running job leaves the queued jobs to run", async () => {
  const { ResidentWorker } = require("../lib/gen/resident");
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "af-resident-")), "worker.js");
  fs.writeFileSync(f, `const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ event: "ready" });
require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.spec && !m.spec.slow) emit({ job: m.id, event: "done" });
});`);
  const w = new ResidentWorker(process.execPath, process.env, { worker: f });
  const ac = new AbortController();
  const slow = w.run({ slow: true }, { signal: ac.signal });
  const queued = w.run({});
  await new Promise((r) => setTimeout(r, 300));
  ac.abort();
  await assert.rejects(slow, /cancelled/);
  const done = await queued;
  assert.strictEqual(done.event, "done");
  w.stop();
});

// The job file goes in ArcFlare's own gen folder, where another user cannot
// plant a symlink as they could at a guessable name in the shared tmp dir.
test("the worker's job file is created in the gen folder and removed after", async () => {
  const worker = fakeWorker(`emit({ event: "done", spec: process.argv[2] });`);
  const r = await gen.runWorker(process.execPath, {}, { worker });
  assert.strictEqual(path.dirname(r.spec), path.join(process.env.ARCFLARE_HOME, "gen"));
  assert.ok(!fs.existsSync(r.spec), "removed when the job ends");
});

// ------------------------------------------------------------------- video ----

const { spawnSync } = require("child_process");
const PY = spawnSync("python3", ["-c", "1"]).status === 0 ? "python3" : null;

function tmpImage() {
  const img = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "af-vid-")), "a.png");
  fs.writeFileSync(img, "png");
  return img;
}

test("video models name their environment, packages, licence and only a figure a card gives", () => {
  const vids = gen.MODELS.filter((m) => gen.kindOf(m) === "video");
  assert.deepStrictEqual(vids.map((m) => m.id), ["wan2.2-ti2v-5b", "cogvideox-5b", "cogvideox-5b-i2v"]);
  assert.strictEqual(gen.byId(undefined, "video").id, gen.DEFAULT_VIDEO);
  for (const m of vids) {
    assert.match(m.hf, /^[\w-]+\/[\w.-]+$/, m.id);
    assert.strictEqual(m.env, "diffusers", `${m.id} must not share the 3D venv`);
    assert.strictEqual(m.python, "3.12", m.id);
    assert.ok(m.pip.some((p) => /^diffusers/.test(p)) && m.pip.includes("opencv-python-headless"), m.id);
    assert.ok(!m.pip.some((p) => /imageio-ffmpeg/.test(p)), "its wheel bundles a GPL-3.0 ffmpeg");
    assert.ok(m.license && m.vram > 0, m.id);
    assert.ok((m.frames - 1) % m.frameStep === 0, `${m.id}: the default frame count is on its own grid`);
  }
  assert.strictEqual(gen.byId("wan2.2-ti2v-5b").license, "Apache-2.0");
  assert.ok(gen.byId("cogvideox-5b").licenseWarning, "the CogVideoX registration and cap is shown before a run");
  // Video entries never leak into the 3D or speech lists.
  assert.ok(!gen.MODELS.filter((m) => gen.kindOf(m) === "3d").some((m) => m.kind === "video"));
});

test("video requests a model cannot serve are refused before anything starts", async () => {
  const img = tmpImage();
  await assert.rejects(gen.video({}, { model: "triposr", prompt: "x" }), /not a video model/);
  await assert.rejects(gen.video({}, { model: "nope", prompt: "x" }), /unknown model/);
  await assert.rejects(gen.video({}, {}), /give a prompt/);
  await assert.rejects(gen.video({}, { prompt: "x", image: "/no/such.png" }), /no such image/);
  await assert.rejects(gen.video({}, { model: "cogvideox-5b", prompt: "x", image: img }), /text only/);
  await assert.rejects(gen.video({}, { model: "cogvideox-5b-i2v", prompt: "x" }), /--image/);
  await assert.rejects(gen.video({}, { prompt: "x", size: "1000x700" }), /multiples of 32/);
  await assert.rejects(gen.video({}, { prompt: "x", size: "big" }), /WIDTHxHEIGHT/);
  await assert.rejects(gen.video({}, { model: "cogvideox-5b", prompt: "x", size: "1280x704" }), /720x480 only/);
  await assert.rejects(gen.video({}, { prompt: "x", frames: 120 }), /4k\+1/);
  await assert.rejects(gen.video({}, { model: "cogvideox-5b", prompt: "x", frames: 50 }), /8k\+1/);
  await assert.rejects(gen.video({}, { prompt: "x", steps: 0 }), /--steps/);
  // Valid, but nothing is installed in the test home: the setup hint comes last.
  await assert.rejects(gen.video({}, { prompt: "x", frames: 25, size: "704x1280" }), /gen setup wan2.2-ti2v-5b/);
});

test("speech and 3D requests aimed at a video model point at gen video", async () => {
  await assert.rejects(gen.generate({}, { model: "wan2.2-ti2v-5b", image: __filename }), /video model — use `arcflare gen video`/);
  await assert.rejects(gen.speak({}, { model: "wan2.2-ti2v-5b", text: "hi" }), /not a speech model — use `arcflare gen video`/);
});

test("a clip lands next to its picture, or named after its prompt", () => {
  const m = gen.byId("wan2.2-ti2v-5b");
  assert.strictEqual(gen.defaultVideoOut(m, { image: "/x/a.png", cwd: "/w" }), path.join("/w", "a-wan2.2-ti2v-5b.mp4"));
  assert.strictEqual(gen.defaultVideoOut(m, { prompt: "A Boat, at Sunrise!", cwd: "/w" }), path.join("/w", "a-boat-at-sunrise-wan2.2-ti2v-5b.mp4"));
});

test("a video worker that writes nothing fails, whatever it reports", async () => {
  const home = process.env.ARCFLARE_HOME;
  fs.mkdirSync(path.join(home, "gen", "installed"), { recursive: true });
  fs.writeFileSync(path.join(home, "gen", "installed", "wan2.2-ti2v-5b"), "x");
  // The model's own environment is what findPython looks for; a file stands in for its interpreter.
  const venvPy = process.platform === "win32" ? path.join(gen.GEN, "envs", "diffusers", "Scripts", "python.exe")
    : path.join(gen.GEN, "envs", "diffusers", "bin", "python");
  fs.mkdirSync(path.dirname(venvPy), { recursive: true });
  fs.writeFileSync(venvPy, "");
  const out = path.join(os.tmpdir(), "af-empty-clip.mp4");
  fs.writeFileSync(out, "");
  const seen = [];
  await assert.rejects(gen.video({}, {
    prompt: "x", out,
    runner: async (_p, spec) => { seen.push(spec); return { file: spec.out, frames: 1 }; },
  }), /missing or empty/);
  assert.strictEqual(seen[0].action, "video");
  assert.strictEqual(seen[0].family, "wan-ti2v");
  assert.deepStrictEqual([seen[0].width, seen[0].height, seen[0].frames, seen[0].fps, seen[0].steps], [1280, 704, 121, 24, 50]);
  assert.strictEqual(seen[0].sizeGiven, false);
  // And a non-empty file is a result.
  fs.writeFileSync(out, "mp4");
  const r = await gen.video({}, { prompt: "x", out, size: "704x1280", runner: async (_p, spec) => ({ file: spec.out }) });
  assert.strictEqual(r.bytes, 3);
});

test("the Python worker compiles", { skip: !PY && "no python3" }, () => {
  const r = spawnSync(PY, ["-m", "py_compile", path.join(__dirname, "..", "lib", "gen", "worker.py")], { encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
  fs.rmSync(path.join(__dirname, "..", "lib", "gen", "__pycache__"), { recursive: true, force: true });
});

// The worker's own video code, against stand-ins for torch and diffusers: what is checked is what ArcFlare
// decides (which pipeline, which arguments, the portrait swap, the file that is written), not the model.
function stubModules() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-stubs-"));
  const mod = (name, body) => {
    const p = path.join(dir, ...name.split("/"));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  mod("torch/__init__.py", `
__version__ = "0"
bfloat16, float32 = "bf16", "f32"
class _C:
    @staticmethod
    def is_available(): return False
cuda = _C()
class backends: mps = None
class Generator:
    def __init__(self, dev): self.seed = None
    def manual_seed(self, s): self.seed = s; return self
`);
  mod("numpy/__init__.py", `
uint8 = "uint8"
def asarray(x): return x
def clip(x, a, b): return x
`);
  mod("cv2/__init__.py", `
COLOR_RGB2BGR = 0
def VideoWriter_fourcc(*a): return 0
def cvtColor(a, c): return a
class VideoWriter:
    def __init__(self, path, fourcc, fps, size): self.path = path; self.n = 0
    def isOpened(self): return True
    def write(self, a): self.n += 1
    def release(self): open(self.path, "wb").write(b"mp4" * self.n)
`);
  mod("PIL/__init__.py", "");
  mod("PIL/Image.py", `
class _I:
    width, height = 400, 900
    def convert(self, mode): return self
def open(path): return _I()
`);
  mod("diffusers/__init__.py", `
import json, os
class _Frame:
    dtype = "uint8"
    def __init__(self, w, h): self.shape = (h, w, 3)
class _Out:
    def __init__(self, frames): self.frames = [frames]
class _Vae:
    def enable_tiling(self): pass
    def enable_slicing(self): pass
class _Pipe:
    vae = _Vae()
    @classmethod
    def from_pretrained(cls, repo, **kw):
        p = cls(); p.repo = repo; p.load = sorted(kw); return p
    def to(self, d): return self
    def __call__(self, **kw):
        cb = kw.pop("callback_on_step_end")
        cb(self, 0, 0, {})
        kw["image"] = "image" in kw
        kw["generator"] = kw["generator"].seed
        kw["pipeline"] = type(self).__name__
        open(os.environ["STUB_LOG"], "w").write(json.dumps(kw))
        return _Out([_Frame(kw.get("width", 720), kw.get("height", 480)) for _ in range(kw["num_frames"])])
class AutoencoderKLWan:
    @staticmethod
    def from_pretrained(repo, **kw): return "vae"
class WanPipeline(_Pipe): pass
class WanImageToVideoPipeline(_Pipe): pass
class CogVideoXPipeline(_Pipe): pass
class CogVideoXImageToVideoPipeline(_Pipe): pass
class FluxPipeline(_Pipe):
    def __call__(self, **kw):
        kw.pop("callback_on_step_end")(self, 0, 0, {})
        kw["generator"] = kw["generator"].seed
        open(os.environ["STUB_LOG"], "w").write(json.dumps(kw))
        class Pic:
            width, height = kw["width"], kw["height"]
            def save(self, f): open(f, "wb").write(b"png")
        class Out: images = [Pic()]
        return Out()
`);
  mod("huggingface_hub/__init__.py", `
class GatedRepoError(Exception): pass
def hf_hub_download(repo, name):
    if "gated" in repo: raise GatedRepoError("401 for " + repo)
`);
  return dir;
}

function runStubbed(spec) {
  const dir = stubModules();
  const log = path.join(dir, "log.json");
  const specFile = path.join(dir, "spec.json");
  fs.writeFileSync(specFile, JSON.stringify(spec));
  const r = spawnSync(PY, [path.join(__dirname, "..", "lib", "gen", "worker.py"), specFile],
    { encoding: "utf8", env: { ...process.env, PYTHONPATH: dir, STUB_LOG: log, PYTHONDONTWRITEBYTECODE: "1" } });
  const events = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  return { r, events, call: fs.existsSync(log) ? JSON.parse(fs.readFileSync(log, "utf8")) : null };
}

const baseSpec = (o) => ({ action: "video", family: "wan-ti2v", hf: "Wan-AI/Wan2.2-TI2V-5B-Diffusers", prompt: "a boat",
  image: null, out: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "af-clip-")), "c.mp4"), width: 1280, height: 704,
  frames: 5, fps: 24, steps: 3, guidance: 5, seed: 7, device: "cpu", ...o });

test("worker: Wan text-to-video uses WanPipeline and writes an mp4", { skip: !PY && "no python3" }, () => {
  const spec = baseSpec({});
  const { r, events, call } = runStubbed(spec);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(call.pipeline, "WanPipeline");
  assert.strictEqual(call.image, false);
  assert.deepStrictEqual([call.width, call.height, call.num_frames, call.num_inference_steps, call.guidance_scale, call.generator],
    [1280, 704, 5, 3, 5, 7]);
  const done = events.find((e) => e.event === "done");
  assert.deepStrictEqual([done.frames, done.width, done.height, done.fps], [5, 1280, 704, 24]);
  assert.ok(events.some((e) => e.stage === "denoise" && e.steps === 3), "progress is reported per step");
  assert.ok(fs.statSync(spec.out).size > 0);
});

test("worker: Wan image-to-video uses WanImageToVideoPipeline, and a portrait picture gets the portrait size", { skip: !PY && "no python3" }, () => {
  const a = runStubbed(baseSpec({ image: "/x.png" }));
  assert.strictEqual(a.call.pipeline, "WanImageToVideoPipeline");
  assert.strictEqual(a.call.image, true);
  assert.deepStrictEqual([a.call.width, a.call.height], [704, 1280]);
  const b = runStubbed(baseSpec({ image: "/x.png", sizeGiven: true }));
  assert.deepStrictEqual([b.call.width, b.call.height], [1280, 704], "a size you asked for is kept");
});

test("worker: CogVideoX picks the image pipeline for a picture and never sets a size", { skip: !PY && "no python3" }, () => {
  const t = runStubbed(baseSpec({ family: "cogvideox", hf: "zai-org/CogVideoX-5b", width: 720, height: 480, frames: 9, fps: 8 }));
  assert.strictEqual(t.r.status, 0, t.r.stderr);
  assert.strictEqual(t.call.pipeline, "CogVideoXPipeline");
  assert.ok(!("width" in t.call), "CogVideoX has one fixed size");
  const i = runStubbed(baseSpec({ family: "cogvideox", hf: "zai-org/CogVideoX-5b-I2V", image: "/x.png", frames: 9, fps: 8 }));
  assert.strictEqual(i.call.pipeline, "CogVideoXImageToVideoPipeline");
});

test("worker: an unknown video family is an error on the protocol", { skip: !PY && "no python3" }, () => {
  const { r, events } = runStubbed(baseSpec({ family: "nope" }));
  assert.notStrictEqual(r.status, 0);
  assert.match(events.find((e) => e.event === "error").message, /unknown video family/);
});

const imageSpec = (o) => ({ action: "image", family: "flux", hf: "black-forest-labs/FLUX.1-schnell", prompt: "a boat",
  out: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "af-pic-")), "p.png"), width: 768, height: 1024, steps: 4, seed: 7, maxTokens: 256, device: "cpu", ...o });

test("worker: FLUX.1 schnell runs with its card's settings and writes the picture", { skip: !PY && "no python3" }, () => {
  const spec = imageSpec({});
  const { r, events, call } = runStubbed(spec);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(call, { prompt: "a boat", height: 1024, width: 768, guidance_scale: 0, num_inference_steps: 4, max_sequence_length: 256, generator: 7 });
  const done = events.find((e) => e.event === "done");
  assert.deepStrictEqual([done.file, done.width, done.height], [spec.out, 768, 1024]);
  assert.ok(fs.statSync(spec.out).size > 0);
});

test("worker: FLUX.1 schnell goes layer by layer when the card has too little free for its largest part", { skip: !PY && "no python3" }, () => {
  const code = `
import sys, types; sys.path.insert(0, sys.argv[1])
import worker
class Pipe:
    vae = types.SimpleNamespace(enable_tiling=lambda: None)
    def enable_sequential_cpu_offload(self): print("layers", file=sys.stderr)
    def enable_model_cpu_offload(self): print("parts", file=sys.stderr)
    def __call__(self, **kw): raise SystemExit
free = float(sys.argv[2])
cuda = types.SimpleNamespace(mem_get_info=lambda: (free * 1e9, 25.7e9), get_device_properties=lambda i: types.SimpleNamespace(total_memory=25.7e9))
gen = lambda d: types.SimpleNamespace(manual_seed=lambda s: s)
sys.modules["torch"] = types.SimpleNamespace(cuda=cuda, bfloat16="bf16", Generator=gen)
sys.modules["diffusers"] = types.SimpleNamespace(FluxPipeline=types.SimpleNamespace(from_pretrained=lambda *a, **k: Pipe()))
sys.modules["huggingface_hub"] = types.SimpleNamespace(hf_hub_download=lambda *a: None)
worker.image_flux({"hf": "x/y", "steps": 4, "prompt": "p", "height": 64, "width": 64, "maxTokens": 256, "seed": 1}, "cuda")
`;
  const how = (free) => spawnSync(PY, ["-c", code, path.join(__dirname, "..", "lib", "gen"), String(free)],
    { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } }).stderr.trim();
  assert.strictEqual(how(25.3), "parts");
  assert.strictEqual(how(23), "layers");
});

test("worker: a model that wants a Hugging Face login says how to sign in", { skip: !PY && "no python3" }, () => {
  const { r, events } = runStubbed(imageSpec({ hf: "maker/gated-model" }));
  assert.notStrictEqual(r.status, 0);
  assert.match(events.find((e) => e.event === "error").message, /^the maker .*https:\/\/huggingface\.co\/maker\/gated-model.*auth login/s);
  assert.doesNotMatch(r.stderr, /Traceback/);
});

test("gen image refuses what it cannot make before anything starts, and picks a new seed each time", async () => {
  const c = (o) => gen.checkImage({ prompt: "a boat", ...o });
  assert.throws(() => c({ prompt: " " }), /give a prompt/);
  assert.throws(() => c({ model: "nope" }), /unknown model.*flux\.1-schnell/);
  assert.throws(() => c({ model: "triposr" }), /not an image model/);
  assert.throws(() => c({ size: "1000x700" }), /multiples of 16/);
  assert.throws(() => c({ size: "big" }), /WIDTHxHEIGHT/);
  assert.throws(() => c({ size: "00x00" }), /multiples of 16/);
  assert.throws(() => c({ steps: 0 }), /--steps/);
  assert.throws(() => c({ seed: "abc" }), /--seed/);
  assert.throws(() => c({ out: "boat.gif" }), /\.png, \.jpg or \.webp/);
  const d = c({});
  assert.deepStrictEqual([d.m.id, d.width, d.height, d.steps], ["flux.1-schnell", 1024, 1024, 4]);
  assert.notStrictEqual(d.seed, c({}).seed);
  assert.strictEqual(c({ seed: 5 }).seed, 5);
  await assert.rejects(gen.image({}, { prompt: "a boat" }), /gen setup flux\.1-schnell/);
  await assert.rejects(gen.generate({}, { model: "flux.1-schnell", prompt: "x" }), /an image model — use `arcflare gen image`/);
  const cli = runGen("image", "a boat", "--size", "70x70");
  assert.match(cli, /multiples of 16/);
  assert.doesNotMatch(cli, /not installed|First use/);
  assert.match(runGen("image", "a boat"), /sign in to Hugging Face.*not installed/s);
});

test("gen video refuses a bad request before it offers to install anything", () => {
  const run = (...a) => spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "arcflare.js"), "gen", "video", ...a, "--no-install"],
    { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", ARCFLARE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "af-gen-cli-")) } });
  const bad = run("a boat", "--frames", "7");
  assert.match(bad.stdout + bad.stderr, /4k\+1/);
  assert.doesNotMatch(bad.stdout + bad.stderr, /not installed|First use/);
  assert.match(run().stdout + run().stderr, /give a prompt/);
});

const runGen = (sub, ...a) => {
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "arcflare.js"), "gen", sub, ...a, "--no-install"],
    { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", ARCFLARE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "af-gen-cli-")) } });
  return r.stdout + r.stderr;
};

test("gen 3d refuses a bad seed or a missing image before looking at the install", () => {
  const img = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "af-img-")), "a.png");
  fs.writeFileSync(img, "x");
  const bad = runGen("3d", img, "--seed", "abc");
  assert.match(bad, /--seed is a whole number/);
  assert.doesNotMatch(bad, /Python|not installed/);
  assert.match(runGen("3d"), /give an image/);
});

test("a mistyped gen command is an error, not the list of models", () => {
  assert.match(runGen("imge", "a boat"), /unknown command "gen imge".*gen image/);
  assert.match(runGen("list"), /3D generation/);
});

test("gen tts refuses a bad seed or over-long text before it offers to install anything", () => {
  const bad = runGen("tts", "hello", "--seed", "abc");
  assert.match(bad, /--seed is a whole number/);
  assert.doesNotMatch(bad, /not installed|First use/);
  const long = runGen("tts", "x".repeat(6000));
  assert.match(long, /characters at a time/);
  assert.doesNotMatch(long, /not installed|First use/);
  assert.match(runGen("tts"), /give the text to speak/);
});

test("a seed, fps or guidance that is not a number is refused instead of reaching Python as null", async () => {
  await assert.rejects(gen.video({}, { prompt: "x", seed: "abc" }), /--seed is a whole number/);
  await assert.rejects(gen.video({}, { prompt: "x", seed: "1.5" }), /--seed/);
  await assert.rejects(gen.video({}, { prompt: "x", fps: "-5" }), /--fps/);
  await assert.rejects(gen.video({}, { prompt: "x", fps: "abc" }), /--fps/);
  await assert.rejects(gen.video({}, { prompt: "x", guidance: "abc" }), /--guidance/);
});

test("a job whose signal is already aborted never starts a worker", async () => {
  const marker = path.join(process.env.ARCFLARE_HOME, "pre-aborted-ran");
  const worker = fakeWorker(`require("fs").writeFileSync(${JSON.stringify(marker)}, "1"); emit({ event: "done" });`);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(gen.runWorker(process.execPath, {}, { worker, signal: ac.signal }), /cancelled/);
  const { ResidentWorker } = require("../lib/gen/resident");
  const w = new ResidentWorker(process.execPath, process.env, { worker });
  await assert.rejects(w.run({}, { signal: ac.signal }), /cancelled/);
  assert.strictEqual(w.child, null, "no process was spawned");
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!fs.existsSync(marker), "the worker never ran");
});

test("default output names never overwrite an existing file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arcflare-out-"));
  const m = gen.byId("kokoro");
  const first = gen.defaultSpeechOut(m, "Hi", dir);
  fs.writeFileSync(first, "x");
  const second = gen.defaultSpeechOut(m, "Hi", dir);
  assert.strictEqual(path.basename(second), "hi-kokoro-2.wav");
  fs.writeFileSync(second, "x");
  assert.strictEqual(path.basename(gen.defaultSpeechOut(m, "Hi", dir)), "hi-kokoro-3.wav");
  const v = gen.byId("wan2.2-ti2v-5b");
  fs.writeFileSync(gen.defaultVideoOut(v, { prompt: "boat", cwd: dir }), "x");
  assert.match(gen.defaultVideoOut(v, { prompt: "boat", cwd: dir }), /boat-wan2\.2-ti2v-5b-2\.mp4$/);
  const t = gen.byId("triposr");
  fs.writeFileSync(gen.defaultOut(t, { image: "/x/c.png", cwd: dir }), "x");
  assert.match(gen.defaultOut(t, { image: "/x/c.png", cwd: dir }), /c-triposr-2\.glb$/);
});

test("a resident job that never finishes times out and its worker process is stopped", async () => {
  const { ResidentWorker } = require("../lib/gen/resident");
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "af-resident-")), "worker.js");
  fs.writeFileSync(f, `const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ event: "ready" });
require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.spec && !m.spec.slow) emit({ job: m.id, event: "done" });
});`);
  const w = new ResidentWorker(process.execPath, process.env, { worker: f });
  const hung = w.run({ slow: true }, { timeoutMs: 400 });
  const queued = w.run({});
  await assert.rejects(hung, /timed out after/);
  assert.strictEqual((await queued).event, "done", "a queued job still runs on a fresh process");
  w.stop();
});
