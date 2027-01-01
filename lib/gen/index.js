// Generative models that are not language models: image -> 3D mesh, speech, pictures and video.
//
// Everything else ArcFlare runs is a GGUF served by llama.cpp. Hunyuan3D and
// TripoSR are not: they are PyTorch pipelines with their own code repos, their
// own weight layouts and, for texturing, CUDA extensions that have to be
// compiled. There is no llama.cpp for them, so ArcFlare does here what it does
// for llama-server — find the pieces, check them honestly, run the thing as a
// child process and supervise it — with a Python worker in place of the engine.
//
// The worker speaks one JSON object per line on stdout. Everything a pipeline
// prints for itself goes to stderr, and only the tail of it is kept, because
// the useful part of a failed diffusion run is the last traceback, not the
// four hundred progress bars before it.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const IS_WIN = process.platform === "win32";
const HOME = process.env.ARCFLARE_HOME || path.join(os.homedir(), ".arcflare");
const GEN = path.join(HOME, "gen");
const REPOS = path.join(GEN, "repos");
const WEIGHTS = path.join(GEN, "models");       // HY3DGEN_MODELS: Hunyuan's own cache layout
const HF_CACHE = process.env.HF_HUB_CACHE || path.join(GEN, "hf");          // HF_HUB_CACHE: everything else
const OUT = path.join(GEN, "out");
const VENV = path.join(GEN, "venv");
const WORKER = path.join(__dirname, "worker.py");

// ------------------------------------------------------------------ models ----
//
// `vram` is what the shape stage needs on the device; `textureVram` adds the
// paint stage on top. Both are the figures the model authors publish, rounded
// up — a number that is wrong in the optimistic direction costs an
// out-of-memory error ten minutes in.

const REPO_HY2 = { url: "https://github.com/Tencent-Hunyuan/Hunyuan3D-2.git", dir: "Hunyuan3D-2" };
const REPO_HY21 = { url: "https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1.git", dir: "Hunyuan3D-2.1" };
const REPO_TRIPO = { url: "https://github.com/VAST-AI-Research/TripoSR.git", dir: "TripoSR" };

// Packages the video models import. opencv writes the .mp4 (its bundled FFmpeg is LGPL-2.1+); imageio-ffmpeg is
// left out on purpose, because its wheel bundles a GPL-3.0 build of ffmpeg.
const VIDEO_PIP = ["diffusers>=0.43", "transformers", "accelerate", "sentencepiece", "ftfy", "opencv-python-headless"];

const MODELS = [
  {
    id: "hunyuan3d-2mini",
    label: "Hunyuan3D-2 mini",
    family: "hunyuan3d-2",
    repo: REPO_HY2,
    hf: "tencent/Hunyuan3D-2mini",
    subfolder: "hunyuan3d-dit-v2-mini",
    params: "0.6B",
    vram: 5,
    textureVram: 14,
    steps: 30,
    texture: true,
    text: true,
    note: "smallest Hunyuan shape model, the sensible default",
  },
  {
    id: "hunyuan3d-2mini-turbo",
    label: "Hunyuan3D-2 mini turbo",
    family: "hunyuan3d-2",
    repo: REPO_HY2,
    hf: "tencent/Hunyuan3D-2mini",
    subfolder: "hunyuan3d-dit-v2-mini-turbo",
    params: "0.6B",
    vram: 5,
    textureVram: 14,
    steps: 5,
    turbo: true,
    texture: true,
    text: true,
    note: "step-distilled with FlashVDM: seconds rather than a minute",
  },
  {
    // Guidance-distilled: one forward pass per step instead of two, so about
    // twice the speed of mini for nearly the same shape.
    id: "hunyuan3d-2mini-fast",
    label: "Hunyuan3D-2 mini fast",
    family: "hunyuan3d-2",
    repo: REPO_HY2,
    hf: "tencent/Hunyuan3D-2mini",
    subfolder: "hunyuan3d-dit-v2-mini-fast",
    params: "0.6B",
    vram: 5,
    textureVram: 14,
    steps: 30,
    texture: true,
    text: true,
    note: "guidance-distilled mini: about twice as fast, nearly the same shapes",
  },
  {
    id: "hunyuan3d-2",
    label: "Hunyuan3D-2",
    family: "hunyuan3d-2",
    repo: REPO_HY2,
    hf: "tencent/Hunyuan3D-2",
    subfolder: "hunyuan3d-dit-v2-0",
    params: "1.1B",
    vram: 6,
    textureVram: 16,
    steps: 30,
    texture: true,
    text: true,
    note: "full-size 2.0 shape model, with the paint model for textures",
  },
  {
    id: "hunyuan3d-2-turbo",
    label: "Hunyuan3D-2 turbo",
    family: "hunyuan3d-2",
    repo: REPO_HY2,
    hf: "tencent/Hunyuan3D-2",
    subfolder: "hunyuan3d-dit-v2-0-turbo",
    params: "1.1B",
    vram: 6,
    textureVram: 16,
    steps: 5,
    turbo: true,
    texture: true,
    text: true,
    note: "full-size 2.0, step-distilled with FlashVDM: 5 steps",
  },
  {
    id: "hunyuan3d-2.1",
    label: "Hunyuan3D-2.1",
    family: "hunyuan3d-2.1",
    repo: REPO_HY21,
    hf: "tencent/Hunyuan3D-2.1",
    subfolder: "hunyuan3d-dit-v2-1",
    params: "3.3B",
    vram: 10,
    textureVram: 29,
    steps: 30,
    texture: false,
    text: false,
    note: "highest-fidelity shapes; PBR texturing is not wired up here yet",
  },
  {
    id: "triposr",
    label: "TripoSR",
    family: "triposr",
    repo: REPO_TRIPO,
    hf: "stabilityai/TripoSR",
    params: "0.4B",
    vram: 6,
    steps: 1,
    texture: false,
    text: false,
    note: "feed-forward: under a second on a GPU, vertex colours, rougher shapes",
  },

  // ---------------------------------------------------------------- speech --
  //
  // Text-to-speech. Each lives in its own environment (`env`): their packages
  // pin different transformers and torch versions, and one shared venv would
  // let installing one silently break another — or break Hunyuan3D.
  // Licences, repos and package names checked against Hugging Face and the
  // model cards on 2026-10-07. `vram` is an estimate where a card gives none.

  {
    id: "qwen3-tts",
    kind: "tts",
    label: "Qwen3-TTS 1.7B",
    family: "qwen3-tts",
    hf: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
    pip: ["qwen-tts", "soundfile"],
    env: "qwen-tts",
    python: "3.12",
    params: "1.7B",
    vram: 6,
    cloning: false,
    instruct: true,
    langs: "10 languages",
    note: "Qwen's TTS: preset voices, 10 languages, --instruct for tone and emotion",
  },
  {
    id: "qwen3-tts-0.6b",
    kind: "tts",
    label: "Qwen3-TTS 0.6B",
    family: "qwen3-tts",
    hf: "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
    pip: ["qwen-tts", "soundfile"],
    env: "qwen-tts",
    python: "3.12",
    params: "0.6B",
    vram: 3,
    cloning: false,
    langs: "10 languages",
    note: "the small Qwen3-TTS: same preset voices, less memory",
  },
  {
    id: "qwen3-tts-clone",
    kind: "tts",
    label: "Qwen3-TTS 1.7B Base (clone)",
    family: "qwen3-tts",
    hf: "Qwen/Qwen3-TTS-12Hz-1.7B-Base",
    pip: ["qwen-tts", "soundfile"],
    env: "qwen-tts",
    python: "3.12",
    params: "1.7B",
    vram: 6,
    cloning: true,
    needsRefText: true,
    langs: "10 languages",
    note: "clones a voice from ~3 s of audio: --ref clip.wav --ref-text \"what it says\"",
  },
  {
    id: "qwen3-tts-design",
    kind: "tts",
    label: "Qwen3-TTS 1.7B VoiceDesign",
    family: "qwen3-tts",
    hf: "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign",
    pip: ["qwen-tts", "soundfile"],
    env: "qwen-tts",
    python: "3.12",
    params: "1.7B",
    vram: 6,
    cloning: false,
    instruct: true,
    needsInstruct: true,
    design: true,
    license: "Apache-2.0",
    langs: "10 languages",
    note: "describe a voice in words and get it: --instruct \"a calm, low male voice with a slight British accent\"; Apache-2.0",
  },
  {
    id: "omnivoice",
    kind: "tts",
    label: "OmniVoice",
    family: "omnivoice",
    hf: "k2-fsa/OmniVoice",
    pip: ["omnivoice", "soundfile"],
    env: "omnivoice",
    params: "0.6B",
    vram: 4,
    cloning: true,
    instruct: true,
    design: true,
    // The code is Apache-2.0; the trained weights are CC-BY-NC because of their training data.
    license: "CC-BY-NC-4.0 (weights), Apache-2.0 (code)",
    nonCommercial: true,
    langs: "600+ languages",
    note: "600+ languages; clones a voice with --ref (transcript optional), or designs one with --instruct \"female, low pitch, british accent\". NON-COMMERCIAL weights (CC-BY-NC)",
  },
  {
    id: "kitten-tts-2",
    kind: "tts",
    label: "Kitten TTS 2",
    family: "kitten",
    hf: "KittenML/kitten-tts-2",
    pip: ["kittenml", "soundfile"],
    env: "kitten",
    python: "3.12",
    params: "1.7B",
    vram: 4,
    cloning: true,
    instruct: true,
    emotions: ["angry", "contemplative", "excited", "joyful", "mundane", "nervous", "sad", "stern", "surprised", "tender"],
    defaultVoice: "Bruno",
    license: "Stellon Labs Community (free under USD 1M revenue, attribution)",
    langs: "16 languages, through voices named after them",
    note: "115 voices; clones from 5-30 s with --ref, no transcript; --instruct takes one emotion (joyful, sad, ...); free under USD 1M revenue",
  },
  {
    id: "kokoro",
    kind: "tts",
    label: "Kokoro 82M",
    family: "kokoro",
    hf: "hexgrad/Kokoro-82M",
    pip: ["kokoro>=0.9.2", "soundfile"],
    env: "kokoro",
    params: "82M",
    vram: 1,
    cloning: false,
    defaultVoice: "af_heart",
    langs: "English (+ more with espeak-ng)",
    needs: ["languages other than English need espeak-ng installed on the system"],
    note: "tiny and fast; runs on the CPU too. Voices like af_heart, am_michael, bf_emma",
  },
  {
    id: "chatterbox",
    kind: "tts",
    label: "Chatterbox",
    family: "chatterbox",
    hf: "ResembleAI/chatterbox",
    // resemble-perth (its watermarker) still imports pkg_resources, which setuptools 81 removed.
    pip: ["chatterbox-tts", "setuptools<81"],
    env: "chatterbox",
    params: "0.5B",
    vram: 4,
    cloning: true,
    langs: "23 languages via --lang",
    note: "clones a voice from a few seconds of audio with --ref; MIT",
  },
  {
    id: "voxcpm2",
    kind: "tts",
    label: "VoxCPM2",
    family: "voxcpm",
    hf: "openbmb/VoxCPM2",
    pip: ["voxcpm", "soundfile"],
    env: "voxcpm",
    params: "2B",
    vram: 8,
    cloning: false,
    langs: "30 languages",
    needs: ["its model card asks for CUDA 12+ and PyTorch 2.5+"],
    note: "the highest quality here: 48 kHz output, 30 languages",
  },
  {
    id: "outetts",
    kind: "tts",
    label: "OuteTTS 1.0 0.6B",
    family: "outetts",
    hf: "OuteAI/OuteTTS-1.0-0.6B",
    pip: ["outetts"],
    env: "outetts",
    params: "0.6B",
    vram: 2,
    cloning: true,
    defaultVoice: "EN-FEMALE-1-NEUTRAL",
    langs: "14 languages",
    note: "small, 14 languages, clones a voice with --ref",
  },

  // ----------------------------------------------------------------- video --
  //
  // Text-to-video and image-to-video through diffusers, in one shared
  // environment of their own ("diffusers"): its packages (transformers 5, a
  // recent diffusers) must not share a venv with Hunyuan3D. Licences and
  // figures were read from the Hugging Face cards and LICENSE files on
  // 2026-12-16. `vram` is only ever a figure a card states; where the card's
  // figure was measured with the authors' own script and CPU offload, `note`
  // says so. Nothing here was measured by ArcFlare.
  // Not added: Wan2.2-Animate (its preprocessing needs an AGPL-3.0 YOLOv10
  // detector), LTX-Video, HunyuanVideo (excludes the EU, UK and South Korea).

  {
    id: "wan2.2-ti2v-5b",
    kind: "video",
    label: "Wan2.2 TI2V 5B",
    family: "wan-ti2v",
    hf: "Wan-AI/Wan2.2-TI2V-5B-Diffusers",
    pip: VIDEO_PIP,
    env: "diffusers",
    python: "3.12",
    params: "5B",
    vram: 24,
    text: true,
    image: true,
    width: 1280, height: 704, sizeStep: 32,
    frames: 121, frameStep: 4, fps: 24,
    steps: 50, guidance: 5,
    license: "Apache-2.0",
    note: "text or image to video, 720p at 24 fps. The card says a 24 GB card such as an RTX 4090 (22.9 GB peak, 535 s, " +
      "with the authors' own script and CPU offload); Apache-2.0",
  },
  {
    id: "cogvideox-5b",
    kind: "video",
    label: "CogVideoX 5B",
    family: "cogvideox",
    hf: "zai-org/CogVideoX-5b",
    pip: VIDEO_PIP,
    env: "diffusers",
    python: "3.12",
    params: "5B",
    vram: 5,
    text: true,
    image: false,
    width: 720, height: 480, fixedSize: true,
    frames: 49, frameStep: 8, fps: 8,
    steps: 50, guidance: 6,
    license: "CogVideoX License",
    licenseWarning: "commercial use needs a free registration with the licensor and is capped at 1 million visits a month",
    note: "text to video, 6 s at 720x480, 8 fps. The card says from 5 GB with sequential CPU offload, which is slow; " +
      "commercial use needs registration (CogVideoX License)",
  },
  {
    id: "cogvideox-5b-i2v",
    kind: "video",
    label: "CogVideoX 5B image to video",
    family: "cogvideox",
    hf: "zai-org/CogVideoX-5b-I2V",
    pip: VIDEO_PIP,
    env: "diffusers",
    python: "3.12",
    params: "5B",
    vram: 5,
    text: false,
    image: true,
    imageOnly: true,
    width: 720, height: 480, fixedSize: true,
    frames: 49, frameStep: 8, fps: 8,
    steps: 50, guidance: 6,
    license: "CogVideoX License",
    licenseWarning: "commercial use needs a free registration with the licensor and is capped at 1 million visits a month",
    note: "animates a still image, 6 s at 720x480. The card says from 5 GB with sequential CPU offload, which is slow; " +
      "commercial use needs registration (CogVideoX License)",
  },

  // ----------------------------------------------------------------- image --
  //
  // Text-to-image through diffusers, in the video models' environment. The settings are the ones on the model card.
  {
    id: "flux.1-schnell",
    kind: "image",
    label: "FLUX.1 schnell",
    family: "flux",
    hf: "black-forest-labs/FLUX.1-schnell",
    pip: VIDEO_PIP,
    env: "diffusers",
    python: "3.12",
    params: "12B",
    vram: 24,
    width: 1024, height: 1024, sizeStep: 16,
    steps: 4, maxTokens: 256,
    license: "Apache-2.0",
    gated: "free, but its maker asks you to sign in to Hugging Face and share your contact details before the first download",
    note: "text to picture in 1 to 4 steps, a 34 GB download; needs a free Hugging Face login; Apache-2.0",
  },
];

// Hears the recordings of calls again (lib/hub/speech.js). Not in MODELS: nobody runs it by name, `arcflare gen setup
// whisper-large-v3` only puts it in place. It shares Qwen3-TTS's environment, which pins transformers 4.57.
// Licence and file sizes read from the Hugging Face card on 2026-12-21. `vram` is the size of the weights, rounded up.
const WHISPER = {
  id: "whisper-large-v3",
  kind: "stt",
  label: "Whisper large-v3",
  family: "whisper",
  hf: "openai/whisper-large-v3",
  files: ["*.json", "*.txt", "model.safetensors"],   // the other files are the same weights in other formats (20 GB)
  download: "3.1 GB",
  pip: ["transformers>=4.57,<5", "librosa", "soundfile"],
  env: "qwen-tts",
  python: "3.12",
  params: "1.5B",
  vram: 4,
  license: "Apache-2.0",
  note: "writes down what was said on a call after it ends. Needs a GPU; Apache-2.0",
};

const DEFAULT_MODEL = "hunyuan3d-2mini";
const TTS_DEFAULT_ID = "qwen3-tts";
const DEFAULT_TTS = TTS_DEFAULT_ID;
const DEFAULT_VIDEO = "wan2.2-ti2v-5b";
const DEFAULT_IMAGE = "flux.1-schnell";
const DEFAULTS = { "3d": DEFAULT_MODEL, tts: DEFAULT_TTS, video: DEFAULT_VIDEO, image: DEFAULT_IMAGE };

/** "3d", "tts", "video" or "image". Entries written before TTS existed have no kind and are 3D. */
function kindOf(m) { return m.kind || "3d"; }

/** The `arcflare gen` subcommand that runs a model of this kind. */
function commandFor(m) { return `arcflare gen ${kindOf(m)}`; }

function byId(id, kind) {
  if (!id) return MODELS.find((m) => m.id === DEFAULTS[kind || "3d"]);
  const q = String(id).toLowerCase().replace(/[\s_]/g, "-");
  return MODELS.find((m) => m.id === q) ||
    MODELS.find((m) => m.id.replace(/[-.]/g, "") === q.replace(/[-.]/g, "")) ||
    null;
}

// ------------------------------------------------------------------ python ----

function venvPython(dir = VENV) {
  return IS_WIN ? path.join(dir, "Scripts", "python.exe") : path.join(dir, "bin", "python");
}

/**
 * The interpreter to run workers with, and where the answer came from.
 *
 * A configured path wins, because the likeliest reason to configure one is a
 * Python that already has a working GPU torch — on AMD under Windows that is a
 * hand-built ROCm wheel, and no `pip install` we could run would reproduce it.
 */
function findPython(cfg = {}, m = null) {
  // A model with its own environment uses only that one: it exists because
  // its pins (qwen-tts wants an exact transformers) would break a shared one.
  if (m && m.env) {
    const p = venvPython(venvDir(m));
    return fs.existsSync(p) ? { path: p, source: `${m.env} env`, managed: true, dir: venvDir(m) } : null;
  }
  const tries = [
    [cfg.genPython, "config (arcflare gen python)"],
    [process.env.ARCFLARE_PYTHON, "ARCFLARE_PYTHON"],
    [venvPython(), "ArcFlare venv"],
  ];
  for (const [p, source] of tries) {
    if (p && fs.existsSync(p)) return { path: p, source, managed: p === venvPython(), dir: VENV };
  }
  return null;
}

/** Where a model's Python lives: the shared venv, or its own under gen/envs. */
function venvDir(m) {
  return m && m.env ? path.join(GEN, "envs", m.env) : VENV;
}

/** A system Python new enough to build a venv from (3.10+, what the repos ask for). */
function findBasePython(prefer) {
  const candidates = IS_WIN
    ? [["py", ["-3"]], ["python", []], ["python3", []]]
    : [["python3", []], ["python", []]];
  // A model can ask for a version its card recommends (qwen-tts: 3.12), or a list in order of preference.
  // Tried first; any 3.10+ is still accepted if none of them is installed.
  for (const v of [].concat(prefer || []).reverse()) candidates.unshift(IS_WIN ? ["py", [`-${v}`]] : [`python${v}`, []]);
  for (const [cmd, pre] of candidates) {
    const r = spawnSync(cmd, [...pre, "-c", "import sys,json;print(json.dumps([sys.executable,list(sys.version_info[:3])]))"],
      { encoding: "utf8", timeout: 15000, windowsHide: true });
    if (r.status !== 0 || !r.stdout) continue;
    try {
      const [exe, ver] = JSON.parse(r.stdout.trim());
      if (ver[0] === 3 && ver[1] >= 10) return { cmd, pre, exe, version: ver.join(".") };
    } catch { /* not this one */ }
  }
  return null;
}

/** Version and base interpreter of a Python, or null if it does not run. */
function pythonFacts(exe) {
  const r = spawnSync(exe, ["-c",
    "import sys,json;print(json.dumps([list(sys.version_info[:3]),getattr(sys,'_base_executable',sys.executable)]))"],
  { encoding: "utf8", timeout: 30000, windowsHide: true });
  if (r.status !== 0 || !r.stdout) return null;
  try {
    const [ver, base] = JSON.parse(r.stdout.trim().split("\n").pop());
    return { version: ver.join("."), minor: `${ver[0]}.${ver[1]}`, base };
  } catch { return null; }
}

// --------------------------------------------------------------- locations ----

function repoDir(m) { return m.repo ? path.join(REPOS, m.repo.dir) : null; }

// Models installed from pip have no checkout to look for, so setup leaves a
// marker once it has finished. A checkout alone is not proof either — a clone
// whose requirements failed to install is not a working model.
const MARKERS = path.join(GEN, "installed");
function markInstalled(m) {
  fs.mkdirSync(MARKERS, { recursive: true });
  fs.writeFileSync(path.join(MARKERS, m.id), new Date().toISOString() + "\n");
}

/** Whether `arcflare gen setup <model>` has put this model's code in place. */
/**
 * Which PyTorch to install, decided for the user (setup's --torch / --torch-from, picked automatically).
 *
 *   1. An ArcFlare environment that already has a GPU torch: borrow it. This is the only way that works
 *      for AMD on Windows (no official wheel), and it saves a multi-GB download everywhere else.
 *   2. NVIDIA (nvidia-smi answers): the CUDA wheel.
 *   3. Linux with an AMD GPU (/dev/kfd): the ROCm wheel. macOS: PyPI's own torch, which has Metal.
 *   4. Otherwise the CPU wheel, and say so: it works, slowly.
 *
 * Returns { torch } or { torchFrom } (or {} on macOS), plus `why` for the user.
 * `probe` and `has` are injectable for tests.
 */
function autoTorch(cfg = {}, { probe = probeTorch, has = hasCommand, platform = process.platform, exists = fs.existsSync } = {}) {
  const pythons = [];
  if (cfg.genPython) pythons.push(cfg.genPython);
  pythons.push(venvPython(VENV));
  try {
    for (const e of fs.readdirSync(path.join(GEN, "envs"))) pythons.push(venvPython(path.join(GEN, "envs", e)));
  } catch { /* no envs yet */ }
  for (const p of pythons) {
    if (!p || !exists(p)) continue;
    const t = probe(p);
    if (t && t.gpu) return { torchFrom: p, why: `borrowing the GPU torch ${t.version} already installed in ${p}` };
  }
  if (has("nvidia-smi")) return { torch: "cuda", why: "NVIDIA GPU found: installing the CUDA build of torch" };
  if (platform === "darwin") return { why: "macOS: the standard torch, which uses the Apple GPU" };
  if (platform === "linux" && exists("/dev/kfd")) return { torch: "rocm", why: "AMD GPU found: installing the ROCm build of torch" };
  return { torch: "cpu", why: "no supported GPU found: installing the CPU build of torch (it works, but slowly)" };
}

/**
 * The requirements of installed packages, as pip specs, for this Python: environment markers evaluated,
 * extras left out, and torch / torchaudio / torchvision unpinned (the torch constraint decides those).
 */
const REQS_PY = `
import json, sys
from importlib.metadata import requires
try:
    from packaging.requirements import Requirement
except ImportError:
    from pip._vendor.packaging.requirements import Requirement
out = set()
for name in sys.argv[1:]:
    for line in requires(name) or []:
        q = Requirement(line)
        if q.marker and not q.marker.evaluate({"extra": ""}):
            continue
        q.marker = None
        out.add(q.name if q.name.lower() in ("torch", "torchaudio", "torchvision") else str(q))
print(json.dumps(sorted(out)))
`;
function requirementsOf(py, pkgs) {
  const names = pkgs.map((p) => (/^[A-Za-z0-9._-]+/.exec(p) || [""])[0]).filter(Boolean);
  const r = spawnSync(py, ["-c", REQS_PY, ...names], { encoding: "utf8", timeout: 120000, windowsHide: true });
  if (r.status !== 0) return [];
  try { return JSON.parse(r.stdout.trim().split("\n").pop()); } catch { return []; }
}

function probeTorch(py) {
  const r = spawnSync(py, ["-c", "import json,torch;print(json.dumps([torch.__version__, bool(torch.cuda.is_available())]))"],
    { encoding: "utf8", timeout: 120000, windowsHide: true });
  if (r.status !== 0) return null;
  try { const [version, gpu] = JSON.parse(r.stdout.trim().split("\n").pop()); return { version, gpu }; } catch { return null; }
}

function hasCommand(cmd) {
  const r = spawnSync(IS_WIN ? "where" : "which", [cmd], { windowsHide: true, timeout: 5000 });
  return r.status === 0;
}

/**
 * The speech model for what the user asked, when they did not name one:
 * --describe (a voice from words) needs a model that designs voices, --like (a clip to copy) one that
 * clones. Installed models win, so a request never triggers a download it can avoid; otherwise the
 * pick is commercial-safe (Apache-2.0 / MIT), never the non-commercial OmniVoice unless asked for by name.
 */
function pickSpeechModel(cfg = {}, { ref, describe } = {}, isInstalled = installed) {
  const tts = MODELS.filter((m) => kindOf(m) === "tts");
  const preferred = byId(cfg.ttsModel || DEFAULT_TTS, "tts");
  // A model whose --instruct is a fixed list of emotions (Kitten) fits only when the request is one of them.
  const says = (m) => !m.emotions || m.emotions.includes(String(describe).trim().toLowerCase());
  const ok = (m) => (!ref || m.cloning) && (!describe || ((ref ? m.instruct : m.design || m.emotions) && says(m)));
  if (preferred && ok(preferred)) return preferred;
  const fits = tts.filter(ok);
  const open = fits.filter((m) => !m.nonCommercial);
  return open.find(isInstalled) || fits.find((m) => isInstalled(m) && !m.nonCommercial) ||
    (ref && !describe ? byId("chatterbox", "tts") : null) || (describe && !ref ? byId("qwen3-tts-design", "tts") : null) ||
    open[0] || fits[0] || preferred;
}

function installed(m) {
  if (m.repo) return fs.existsSync(repoDir(m));
  return fs.existsSync(path.join(MARKERS, m.id));
}

/** What goes on PYTHONPATH so the worker can import the model's package. */
function importPaths(m) {
  if (!m.repo) return [];
  const root = repoDir(m);
  if (m.family === "hunyuan3d-2.1") return [path.join(root, "hy3dshape"), path.join(root, "hy3dpaint"), root];
  return [root];
}

function hfCacheName(repo) { return "models--" + repo.replace("/", "--"); }

/**
 * Whether the weights are on disk, without loading anything.
 *
 * Hunyuan's loader keeps its own layout under HY3DGEN_MODELS (repo/subfolder)
 * rather than the Hugging Face cache, so the two families are looked for in
 * different places. Absent is not an error — the first run downloads them —
 * but it is worth saying before a run that is about to fetch several GB.
 */
function weightsPresent(m) {
  if (m.family.startsWith("hunyuan")) {
    const dir = path.join(WEIGHTS, m.hf, m.subfolder);
    return fs.existsSync(dir) && fs.readdirSync(dir).some((f) => /\.(safetensors|ckpt|bin)$/.test(f));
  }
  const snap = path.join(HF_CACHE, hfCacheName(m.hf), "snapshots");
  if (!fs.existsSync(snap)) return false;
  // A diffusers repo keeps its weights in subfolders; the transformer is the part that takes longest to arrive.
  if (["video", "image"].includes(kindOf(m))) {
    return fs.readdirSync(snap).some((rev) => {
      try { return fs.readdirSync(path.join(snap, rev, "transformer")).some((f) => /\.safetensors$/.test(f)); } catch { return false; }
    });
  }
  // TripoSR names its one checkpoint; anything else counts once a snapshot
  // holds real weight files.
  const want = m.family === "triposr" ? (f) => f === "model.ckpt" : (f) => /\.(safetensors|pth|pt|bin|ckpt|onnx)$/.test(f);
  return fs.readdirSync(snap).some((rev) => {
    try { return fs.readdirSync(path.join(snap, rev)).some(want); } catch { return false; }
  });
}

function workerEnv(m, extra = {}) {
  const sep = IS_WIN ? ";" : ":";
  const paths = importPaths(m);
  if (process.env.PYTHONPATH) paths.push(process.env.PYTHONPATH);
  return {
    ...process.env,
    PYTHONPATH: paths.join(sep),
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
    HY3DGEN_MODELS: process.env.HY3DGEN_MODELS || WEIGHTS,
    HF_HUB_CACHE: process.env.HF_HUB_CACHE || HF_CACHE,
    // Progress bars are written with carriage returns and would otherwise fill
    // the stderr tail with one line per step.
    TQDM_DISABLE: "1",
    ...extra,
  };
}

// ------------------------------------------------------------------ worker ----

/**
 * Run the worker once and collect its JSON lines.
 *
 * `onEvent` sees each `{event: ...}` object as it arrives. Resolves with the
 * final `done` event or rejects with the worker's own error message and the
 * stderr tail — a traceback is more use than "exit code 1".
 */
function runWorker(python, spec, { env, onEvent, signal, timeoutMs = 3600000, worker = WORKER } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error("cancelled"));
    fs.mkdirSync(GEN, { recursive: true });
    // In our own folder, not the shared tmp dir, where another user could plant a symlink at a guessable name.
    const specFile = path.join(GEN, `spec-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(specFile, JSON.stringify(spec), { flag: "wx" });

    const child = spawn(python, [worker, specFile], {
      env: env || process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let errTail = [];
    let done = null;
    let failure = null;

    const timer = setTimeout(() => {
      failure = `timed out after ${Math.round(timeoutMs / 1000)}s`;
      kill();
    }, timeoutMs);
    function kill() { try { child.kill(); } catch { /* already gone */ } }
    if (signal) signal.addEventListener("abort", () => { failure = "cancelled"; kill(); }, { once: true });

    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
      let i;
      while ((i = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, i).trim();
        out = out.slice(i + 1);
        if (!line.startsWith("{")) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.event === "done") done = ev;
        if (ev.event === "error") failure = ev.message;
        if (onEvent) onEvent(ev);
      }
    });
    child.stderr.on("data", (d) => {
      const lines = d.toString("utf8").split(/\r?\n|\r/).filter((l) => l.trim());
      errTail = errTail.concat(lines).slice(-40);
    });
    child.on("error", (e) => { failure = failure || e.message; });
    child.on("close", (code) => {
      clearTimeout(timer);
      try { fs.unlinkSync(specFile); } catch { /* fine */ }
      if (done && !failure) return resolve(done);
      const err = new Error(failure || `worker exited with code ${code} and reported nothing`);
      err.stderr = errTail.join("\n");
      reject(err);
    });
  });
}

/** What the interpreter can actually do: torch, the device, the model's package. */
async function check(cfg, m) {
  const py = findPython(cfg, m);
  if (!py) return { ok: false, python: null, problems: ["no Python configured — run `arcflare gen setup`"] };
  try {
    const r = await runWorker(py.path, { action: "check", family: m ? m.family : null },
      { env: m ? workerEnv(m) : process.env, timeoutMs: 120000 });
    return { ok: !(r.problems || []).length, python: py, ...r };
  } catch (e) {
    return { ok: false, python: py, problems: [e.message], stderr: e.stderr };
  }
}

/** Everything `arcflare gen` prints in its table, without spawning Python. */
function status(cfg = {}) {
  return MODELS.map((m) => ({
    ...m,
    kind: kindOf(m),
    repoPresent: installed(m),
    weights: weightsPresent(m),
    python: findPython(cfg, m),
  }));
}

// ------------------------------------------------------------------- setup ----

const TORCH_INDEX = {
  cuda: "https://download.pytorch.org/whl/cu128",
  cpu: "https://download.pytorch.org/whl/cpu",
  rocm: "https://download.pytorch.org/whl/rocm6.4",
};

function sh(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: opts.quiet ? "ignore" : "inherit", windowsHide: true, ...opts });
    child.on("error", (e) => resolve({ code: -1, error: e.message }));
    child.on("close", (code) => resolve({ code }));
  });
}

/**
 * Install what a model needs: a venv, the code repo, its requirements, and —
 * only when asked — torch.
 *
 * Torch is the one thing not installed by default, deliberately. The right
 * wheel depends on the GPU vendor, the driver and the OS, a wrong guess is a
 * multi-GB download of something that then runs on the CPU, and on Windows with
 * an AMD card there is no official wheel at all. So setup says what it found and
 * which flag would install it, rather than picking.
 */
/**
 * Tencent's Hunyuan 3D Community licence does not apply in the EU, the UK or South Korea (and limits
 * distribution to its territory). Setup refuses until the user says they are outside those places.
 */
const TERRITORY_NOTICE = "Hunyuan3D's licence (Tencent Hunyuan 3D Community) does NOT apply in the EU, the UK or " +
  "South Korea. If you live or use it there, you have no licence to use it: use TripoSR (MIT) instead " +
  "(arcflare gen setup triposr). If you are elsewhere, run setup again with --licensed-territory.";
function territoryRestricted(m) { return /^hunyuan3d/.test(String(m.family || m.id)); }

async function setup(cfg, m, { torch, torchFrom, texture, licensedTerritory = false, log = console.log } = {}) {
  if (territoryRestricted(m) && !licensedTerritory) {
    const e = new Error(TERRITORY_NOTICE);
    e.code = "TERRITORY";
    throw e;
  }
  const steps = [];
  fs.mkdirSync(REPOS, { recursive: true });

  // 1. an interpreter
  let py = findPython(cfg, m);
  // Borrowed torch is compiled for one Python minor version, so the venv has to
  // be built from the donor's own base interpreter — 3.13 cannot load a 3.12
  // torch, and fails at import rather than here.
  const donor = torchFrom ? pythonFacts(torchFrom) : null;
  if (torchFrom && !donor) throw new Error(`cannot run ${torchFrom}`);
  if (donor && py && py.managed) {
    const mine = pythonFacts(py.path);
    if (mine && mine.minor !== donor.minor) {
      throw new Error(`ArcFlare's venv is Python ${mine.version} but ${torchFrom} is ${donor.version}. ` +
        `Delete ${venvDir(m)} and run setup again to rebuild it to match.`);
    }
  }
  if (!py && donor) {
    log(`  creating venv with Python ${donor.version} (to match ${torchFrom}) → ${venvDir(m)}`);
    const r = await sh(donor.base, ["-m", "venv", venvDir(m)]);
    if (r.code !== 0) throw new Error("could not create the venv");
    py = findPython(cfg, m);
    steps.push("venv");
  }
  if (!py) {
    // Speech packages trail Python releases (kokoro needs < 3.13), so without a version of their own they
    // take the newest of 3.12, 3.11, 3.10 that is installed, not simply the newest Python.
    const base = findBasePython(m.python || (kindOf(m) === "tts" ? ["3.12", "3.11", "3.10"] : null));
    if (!base) throw new Error("no Python 3.10+ found. Install one, or point ArcFlare at an existing environment: arcflare gen python <path>");
    log(`  creating venv with Python ${base.version} → ${venvDir(m)}`);
    const r = await sh(base.cmd, [...base.pre, "-m", "venv", venvDir(m)]);
    if (r.code !== 0) throw new Error("could not create the venv");
    py = findPython(cfg, m);
    steps.push("venv");
  }
  const pip = (args) => sh(py.path, ["-m", "pip", ...args]);
  if (py.managed) await pip(["install", "--upgrade", "pip", "wheel", "setuptools", "-q"]);

  // 2. the code: a checkout, for models that ship as a repo
  const dir = repoDir(m);
  if (dir && !fs.existsSync(dir)) {
    log(`  cloning ${m.repo.url}`);
    const r = await sh("git", ["clone", "--depth", "1", m.repo.url, dir]);
    if (r.code !== 0) throw new Error("git clone failed — is git installed and on PATH?");
    steps.push("repo");
  }

  // 3. torch, only on request. `torchFrom` borrows it from another environment
  // that already has a working GPU build — on AMD under Windows there is no
  // official wheel, and the one that works was usually hand-installed for some
  // other tool. A .pth file makes that environment's packages importable from
  // ours, read-only and *after* our own site-packages, so everything setup
  // installs here wins and nothing is ever written into theirs.
  if (torchFrom) {
    if (!py.managed) throw new Error("--torch-from needs ArcFlare's own venv; unset `arcflare gen python` first");
    // Borrow from where torch really lives. The donor may itself be borrowing (a .pth of its own), and
    // Python does not follow a .pth found in a folder another .pth added: pointing at the donor's own
    // site-packages would give us a torch-less path, plus whatever mismatched torchvision sits there.
    const probe = spawnSync(torchFrom, ["-c",
      "import os,json,torch;print(json.dumps([os.path.dirname(os.path.dirname(os.path.abspath(torch.__file__))),torch.__version__]))"],
      { encoding: "utf8", timeout: 120000, windowsHide: true });
    if (probe.status !== 0) throw new Error(`${torchFrom} cannot import torch: ${(probe.stderr || "").trim().split("\n").pop()}`);
    const [home, ver] = JSON.parse(probe.stdout.trim().split("\n").pop());
    const site = spawnSync(py.path, ["-c", "import sysconfig;print(sysconfig.get_paths()['purelib'])"],
      { encoding: "utf8", windowsHide: true }).stdout.trim();
    fs.writeFileSync(path.join(site, "arcflare-torch-from.pth"), home + "\n");
    // A torch of our own (left by an earlier install) would sit in front of the borrowed one.
    await pip(["uninstall", "-y", "torch", "torchaudio", "torchvision"]);
    log(`  borrowing torch ${ver} from ${torchFrom}`);
    // torchvision has to be built against the same torch; the PyPI wheel next to
    // a ROCm or custom torch fails at import ("operator torchvision::nms does
    // not exist"). So it is borrowed too, or named as missing — never installed.
    if (m.family.startsWith("hunyuan") &&
        spawnSync(torchFrom, ["-c", "import torchvision"], { windowsHide: true, timeout: 120000 }).status !== 0) {
      log(`  ! ${torchFrom} has no torchvision, and Hunyuan3D imports it. Install the torchvision ` +
        `built for torch ${ver} into that environment (from the same place its torch came from).`);
    }
    steps.push("torch-from");
  } else if (torch) {
    const index = TORCH_INDEX[torch];
    if (!index) throw new Error(`--torch must be one of ${Object.keys(TORCH_INDEX).join(", ")}`);
    if (torch === "rocm" && IS_WIN) {
      throw new Error("there is no official ROCm torch wheel for Windows. Borrow one from an environment " +
        "that already has it: arcflare gen setup <model> --torch-from <path-to-python>");
    }
    log(`  installing torch (${torch})`);
    const r = await pip(["install", "torch", "torchvision", "--index-url", index]);
    if (r.code !== 0) throw new Error("torch install failed");
    steps.push("torch");
  }

  // Whatever torch this environment has now (its own or borrowed) is held fixed for every install below.
  // Without this, a dependency that wants a newer torch (qwen-tts needs torchaudio, and the newest
  // torchaudio wants the newest torch) makes pip put a CPU-only torch into the venv, where it hides the
  // borrowed GPU build. Pinned, pip picks the torchaudio/torchvision that matches instead.
  const haveTorch = probeTorch(py.path);
  let pin = [];
  if (haveTorch) {
    const cf = path.join(GEN, `constraints-${m.env || "shared"}.txt`);
    fs.writeFileSync(cf, `torch==${haveTorch.version}
`);
    pin = ["-c", cf];
    log(`  keeping torch ${haveTorch.version}${haveTorch.gpu ? " (GPU)" : ""}`);
  }

  // 4. the repo's own requirements, minus torch: a requirements file that pins
  // torch would replace a working GPU build with whatever PyPI resolves to.
  const reqFile = dir && [path.join(dir, "requirements.txt"), path.join(dir, "hy3dshape", "requirements.txt")]
    .find((f) => fs.existsSync(f));
  if (reqFile) {
    const kept = fs.readFileSync(reqFile, "utf8").split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith("#"))
      .filter((l) => !/^(torch|torchvision|torchaudio)\b/i.test(l.trim()))
      // Linux-only wheels that break a Windows install outright.
      .filter((l) => !(IS_WIN && /^(bpy|deepspeed|open3d|pymeshlab)\b/i.test(l.trim())));
    const filtered = path.join(GEN, `requirements-${m.repo.dir}.txt`);
    fs.writeFileSync(filtered, kept.join("\n") + "\n");
    log(`  installing ${kept.length} requirements from ${path.relative(REPOS, reqFile)}`);
    const r = await pip(["install", ...pin, "-r", filtered]);
    if (r.code !== 0) throw new Error("installing requirements failed — the pip output above says which package");
    steps.push("requirements");
  }
  if (m.family.startsWith("hunyuan")) {
    // Background removal for un-matted photos; Hunyuan imports it lazily.
    await pip(["install", ...pin, "rembg", "onnxruntime", "-q"]);
  }
  // Models that ship as pip packages (most TTS). Torch is filtered out here
  // for the same reason as above: never let a dependency replace a working
  // GPU build.
  if (m.pip && m.pip.length) {
    const pkgs = m.pip.filter((p) => !/^(torch|torchvision|torchaudio)\b/i.test(p));
    log(`  installing ${pkgs.join(" ")}`);
    let r = await pip(["install", ...pin, ...pkgs]);
    if (r.code !== 0 && haveTorch) {
      // Usually a package pinning one exact torch (chatterbox-tts wants torch==2.6.0) against the GPU build
      // we keep. Install it without its dependencies, then its own requirements with the torch family left
      // loose, so pip picks the torchaudio/torchvision that match the torch already here.
      log(`  ${pkgs.join(", ")} asks for a different torch than the ${haveTorch.version} kept here; installing around that pin`);
      r = await pip(["install", "--no-deps", ...pkgs]);
      if (r.code === 0) {
        const reqs = requirementsOf(py.path, pkgs);
        if (reqs.length) r = await pip(["install", ...pin, ...reqs]);
      }
    }
    if (r.code !== 0) throw new Error(`installing ${pkgs.join(", ")} failed — the pip output above says why`);
    steps.push("packages");
  }
  if (m.needs && m.needs.length) {
    for (const n of m.needs) log(`  note: ${n}`);
  }

  // 5. texture extensions, only on request: CUDA source that has to compile.
  if (texture) {
    if (!m.texture) throw new Error(`${m.label} has no texture stage wired up`);
    for (const sub of ["hy3dgen/texgen/custom_rasterizer", "hy3dgen/texgen/differentiable_renderer"]) {
      const at = path.join(dir, sub);
      if (!fs.existsSync(at)) continue;
      log(`  building ${sub} (needs the CUDA toolkit and a C++ compiler)`);
      const r = await sh(py.path, ["-m", "pip", "install", "--no-build-isolation", "."], { cwd: at });
      if (r.code !== 0) throw new Error(`building ${sub} failed — texturing needs an NVIDIA card with the CUDA toolkit`);
    }
    steps.push("texture");
  }

  const ch = await check(cfg, m);
  // Whisper runs by itself after a call, so unlike the others its weights are fetched here and never on first use.
  if (m === WHISPER) {
    if (!ch.ok) return { python: py, steps, check: ch };
    log(`  downloading ${m.hf} (${m.download})`);
    const env = workerEnv(m);
    delete env.TQDM_DISABLE;   // a download this size shows its progress
    const r = await sh(py.path, ["-c", "import sys;from huggingface_hub import snapshot_download;snapshot_download(sys.argv[1],allow_patterns=sys.argv[2:])", m.hf, ...m.files], { env });
    if (r.code !== 0) throw new Error(`downloading ${m.hf} failed; run the same command again to go on where it stopped`);
    steps.push("weights");
  }
  if (ch.ok || (ch.imports && Object.values(ch.imports).every((v) => v === "ok"))) markInstalled(m);
  return { python: py, steps, check: ch };
}

// --------------------------------------------------------------------- run ----

/** `a.mp4` -> `a-2.mp4`, `a-3.mp4`... the first name not taken, so a default name never overwrites a file. */
function nextFree(file) {
  if (!fs.existsSync(file)) return file;
  const { dir, name, ext } = path.parse(file);
  for (let n = 2; ; n++) {
    const f = path.join(dir, `${name}-${n}${ext}`);
    if (!fs.existsSync(f)) return f;
  }
}

function defaultOut(m, { image, prompt, cwd = process.cwd() }) {
  if (image) {
    const base = path.basename(image).replace(/\.[^.]+$/, "");
    return nextFree(path.join(cwd, `${base}-${m.id}.glb`));
  }
  fs.mkdirSync(OUT, { recursive: true });
  const slug = String(prompt || "mesh").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-|-$/g, "");
  return path.join(OUT, `${slug || "mesh"}-${m.id}-${Date.now().toString(36)}.glb`);
}

/** Everything generate() can refuse without touching the machine; `arcflare gen 3d` runs it before anything else. */
function checkGenerate(opts) {
  const m = byId(opts.model);
  if (!m) throw new Error(`unknown model "${opts.model}". Known: ${MODELS.map((x) => x.id).join(", ")}`);
  // The kind first: every other message below assumes a mesh model.
  if (kindOf(m) !== "3d") throw new Error(`${m.label} is ${{ tts: "a speech", image: "an image" }[kindOf(m)] || "a video"} model — use \`${commandFor(m)}\``);
  if (!opts.image && !opts.prompt) throw new Error("give an image, or --prompt for text-to-3D");
  if (opts.image && !fs.existsSync(opts.image)) throw new Error(`no such image: ${opts.image}`);
  if (opts.prompt && !m.text) throw new Error(`${m.label} is image-only; use a hunyuan3d-2 model for --prompt`);
  if (opts.texture && !m.texture) throw new Error(`${m.label} cannot texture here; drop --texture or use a hunyuan3d-2 model`);

  seedOf(opts.seed, 1234);
  return m;
}

/**
 * Generate one mesh. Exactly one of `image` or `prompt`.
 *
 * A prompt is turned into an image first (HunyuanDiT, inside the worker), then
 * meshed like any other image — which is also why a prompt is the worse input:
 * the mesh reproduces whatever that image got wrong. A picture you chose is
 * better than one generated for you.
 */
async function generate(cfg, opts) {
  const m = checkGenerate(opts);

  const py = findPython(cfg, m);
  if (!py) throw new Error("no Python environment yet — run `arcflare gen setup " + m.id + "`");
  if (!installed(m)) throw new Error(`${m.label} is not installed — run \`arcflare gen setup ${m.id}\``);

  const out = path.resolve(opts.out || defaultOut(m, opts));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const spec = {
    action: "generate",
    family: m.family,
    hf: m.hf,
    subfolder: m.subfolder || null,
    turbo: !!m.turbo,
    image: opts.image ? path.resolve(opts.image) : null,
    prompt: opts.prompt || null,
    out,
    steps: Number(opts.steps) || m.steps,
    seed: seedOf(opts.seed, 1234),
    octree: Number(opts.octree) || 256,
    faces: opts.faces == null ? 40000 : Number(opts.faces),
    texture: !!opts.texture,
    removeBackground: opts.removeBackground !== false,
    device: opts.device || null,
  };
  const started = Date.now();
  const done = await (opts.runner || runWorker)(py.path, spec, {
    env: workerEnv(m), onEvent: opts.onEvent, signal: opts.signal, timeoutMs: opts.timeoutMs,
  });
  let bytes = 0;
  try { bytes = fs.statSync(done.file).size; } catch { /* reported below */ }
  if (!bytes) throw new Error(`the worker reported success but ${done.file} is missing or empty`);
  return { ...done, model: m.id, bytes, ms: Date.now() - started };
}

// --------------------------------------------------------------------- tts ----

/** `hello-there-kokoro.wav` in the working directory: speech is wanted nearby. */
function defaultSpeechOut(m, text, cwd = process.cwd()) {
  const slug = String(text || "speech").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32).replace(/^-|-$/g, "");
  return nextFree(path.join(cwd, `${slug || "speech"}-${m.id}.wav`));
}

/**
 * Speak some text into a .wav.
 *
 * `voice` picks one of a model's built-in voices; `ref` is a reference clip for
 * the models that clone a voice from audio. Both are checked here against what
 * the model declares, so a wrong flag fails in a second rather than after a
 * model load.
 */
function checkSpeak(opts) {
  const m = byId(opts.model, "tts");
  if (!m) throw new Error(`unknown model "${opts.model}". Speech models: ${MODELS.filter((x) => kindOf(x) === "tts").map((x) => x.id).join(", ")}`);
  if (kindOf(m) !== "tts") throw new Error(`${m.label} is not a speech model — use \`${commandFor(m)}\``);
  const text = String(opts.text || "").trim();
  if (!text) throw new Error('give the text to speak: arcflare gen tts "hello there"');
  if (text.length > (m.maxChars || 5000)) throw new Error(`${m.label} takes up to ${m.maxChars || 5000} characters at a time; this is ${text.length}`);
  if (opts.ref && !m.cloning) throw new Error(`${m.label} has fixed voices and cannot clone one from --ref; pick another model or drop --ref`);
  if (opts.ref && !fs.existsSync(opts.ref)) throw new Error(`no such reference clip: ${opts.ref}`);
  if (m.needsRefText && !opts.ref) throw new Error(`${m.label} clones a voice: give --ref clip.wav and --ref-text "what the clip says"`);
  if (m.needsRefText && !opts.refText) throw new Error(`${m.label} needs the transcript of the reference clip: --ref-text "…"`);
  if (opts.instruct && !m.instruct) {
    const takes = MODELS.filter((x) => kindOf(x) === "tts" && x.instruct).map((x) => x.id).join(", ");
    throw new Error(`${m.label} does not take --instruct; these do: ${takes}`);
  }
  if (m.needsInstruct && !String(opts.instruct || "").trim()) {
    throw new Error(`${m.label} designs a voice from a description: add --instruct "a warm, slow female voice, middle-aged"`);
  }
  if (opts.instruct && String(opts.instruct).length > 1000) throw new Error("--instruct is limited to 1000 characters");
  if (opts.instruct && m.emotions && !m.emotions.includes(String(opts.instruct).trim().toLowerCase())) {
    throw new Error(`${m.label} takes one emotion: ${m.emotions.join(", ")}`);
  }
  if (opts.voice && m.voices && m.voices.length && !m.voices.includes(opts.voice)) {
    throw new Error(`${m.label} has no voice "${opts.voice}". Try: ${m.voices.slice(0, 12).join(", ")}${m.voices.length > 12 ? ", …" : ""}`);
  }

  seedOf(opts.seed, null);
  return { m, text };
}

async function speak(cfg, opts) {
  const { m, text } = checkSpeak(opts);

  const py = findPython(cfg, m);
  if (!py) throw new Error("no Python environment yet — run `arcflare gen setup " + m.id + "`");
  if (!installed(m)) throw new Error(`${m.label} is not installed — run \`arcflare gen setup ${m.id}\``);

  const out = path.resolve(opts.out || defaultSpeechOut(m, text));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const spec = {
    action: "tts",
    family: m.family,
    hf: m.hf,
    text,
    out,
    voice: opts.voice || m.defaultVoice || null,
    ref: opts.ref ? path.resolve(opts.ref) : null,
    refText: opts.refText || null,
    instruct: opts.instruct || null,
    lang: opts.lang || m.defaultLang || null,
    speed: opts.speed == null ? 1 : Number(opts.speed),
    seed: seedOf(opts.seed, null),
    device: opts.device || null,
  };
  const started = Date.now();
  const done = await (opts.runner || runWorker)(py.path, spec, {
    env: workerEnv(m), onEvent: opts.onEvent, signal: opts.signal, timeoutMs: opts.timeoutMs,
  });
  let bytes = 0;
  try { bytes = fs.statSync(done.file).size; } catch { /* reported below */ }
  // A WAV header alone is 44 bytes; anything that small is silence at best.
  if (bytes <= 44) throw new Error(`the worker reported success but ${done.file} is missing or empty`);
  return { ...done, model: m.id, bytes, ms: Date.now() - started };
}

// ------------------------------------------------------------------- video ----

function defaultVideoOut(m, { prompt, image, cwd = process.cwd() }) {
  const src = image ? path.basename(image).replace(/\.[^.]+$/, "") : String(prompt || kindOf(m)).toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32).replace(/^-|-$/g, "");
  return nextFree(path.join(cwd, `${src || kindOf(m)}-${m.id}.${kindOf(m) === "image" ? "png" : "mp4"}`));
}

/** A --seed: a whole number from 0 up, or `dflt` when none is given. Anything else would reach Python as null or a float. */
function seedOf(v, dflt) {
  if (v == null) return dflt;
  const n = Number(v);
  if (String(v).trim() === "" || !Number.isSafeInteger(n) || n < 0) throw new Error("--seed is a whole number, 0 or more");
  return n;
}

/** "1280x704" -> [1280, 704], or null. */
function parseSize(s) {
  const r = /^(\d{2,5})\s*[x*]\s*(\d{2,5})$/i.exec(String(s || "").trim());
  return r ? [Number(r[1]), Number(r[2])] : null;
}

/**
 * Make a video clip (.mp4) from a prompt, a still image, or both.
 *
 * Everything a model cannot take is refused here, before a model load: a size
 * that is not a multiple of what its VAE needs, a frame count off its grid, an
 * image for a text-only model. Frames must be 4k+1 for Wan and 8k+1 for CogVideoX.
 */
function checkVideo(opts) {
  const m = byId(opts.model, "video");
  if (!m) throw new Error(`unknown model "${opts.model}". Video models: ${MODELS.filter((x) => kindOf(x) === "video").map((x) => x.id).join(", ")}`);
  if (kindOf(m) !== "video") throw new Error(`${m.label} is not a video model — use \`${commandFor(m)}\``);
  const prompt = String(opts.prompt || "").trim();
  if (!prompt && !opts.image) throw new Error('give a prompt, or --image for image-to-video: arcflare gen video "a boat at sunrise"');
  if (opts.image && !fs.existsSync(opts.image)) throw new Error(`no such image: ${opts.image}`);
  if (opts.image && !m.image) throw new Error(`${m.label} makes video from text only; drop --image or use ${MODELS.filter((x) => x.image).map((x) => x.id).join(", ")}`);
  if (m.imageOnly && !opts.image) throw new Error(`${m.label} animates a picture: give --image photo.png`);
  if (prompt.length > 2000) throw new Error("the prompt is limited to 2000 characters");

  let [width, height] = [m.width, m.height];
  if (opts.size != null) {
    const sz = parseSize(opts.size);
    if (!sz) throw new Error(`--size is WIDTHxHEIGHT, like ${m.width}x${m.height}`);
    [width, height] = sz;
    if (m.fixedSize && (width !== m.width || height !== m.height)) throw new Error(`${m.label} makes ${m.width}x${m.height} only`);
    if (m.sizeStep && (width % m.sizeStep || height % m.sizeStep)) throw new Error(`${m.label} needs a width and height that are multiples of ${m.sizeStep}`);
  }
  const frames = opts.frames == null ? m.frames : Number(opts.frames);
  if (!Number.isInteger(frames) || frames < 1 || (frames - 1) % m.frameStep) {
    throw new Error(`${m.label} makes ${m.frameStep}k+1 frames (${m.frames} by default, about ${Math.round(m.frames / m.fps)} s at ${m.fps} fps)`);
  }
  const steps = opts.steps == null ? m.steps : Number(opts.steps);
  if (!Number.isInteger(steps) || steps < 1 || steps > 200) throw new Error("--steps is a whole number from 1 to 200");

  seedOf(opts.seed, null);
  if (opts.fps != null && !(Number.isInteger(Number(opts.fps)) && Number(opts.fps) >= 1 && Number(opts.fps) <= 120)) throw new Error("--fps is a whole number from 1 to 120");
  if (opts.guidance != null && !(Number(opts.guidance) >= 0)) throw new Error("--guidance is a number, 0 or more");
  return { m, prompt, width, height, frames, steps };
}

async function video(cfg, opts) {
  const { m, prompt, width, height, frames, steps } = checkVideo(opts);

  const py = findPython(cfg, m);
  if (!py) throw new Error("no Python environment yet — run `arcflare gen setup " + m.id + "`");
  if (!installed(m)) throw new Error(`${m.label} is not installed — run \`arcflare gen setup ${m.id}\``);

  const out = path.resolve(opts.out || defaultVideoOut(m, { prompt, image: opts.image }));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const spec = {
    action: "video",
    family: m.family,
    hf: m.hf,
    prompt: prompt || null,
    image: opts.image ? path.resolve(opts.image) : null,
    out, width, height, frames,
    sizeGiven: opts.size != null,
    fps: opts.fps == null ? m.fps : Number(opts.fps),
    steps,
    guidance: opts.guidance == null ? m.guidance : Number(opts.guidance),
    seed: seedOf(opts.seed, 1234),
    device: opts.device || null,
  };
  const started = Date.now();
  // A clip on a card that has to offload takes far longer than the one-hour default for meshes and speech.
  const done = await (opts.runner || runWorker)(py.path, spec, {
    env: workerEnv(m), onEvent: opts.onEvent, signal: opts.signal, timeoutMs: opts.timeoutMs || 6 * 3600000,
  });
  let bytes = 0;
  try { bytes = fs.statSync(done.file).size; } catch { /* reported below */ }
  if (!bytes) throw new Error(`the worker reported success but ${done.file} is missing or empty`);
  return { ...done, model: m.id, bytes, ms: Date.now() - started };
}

// ------------------------------------------------------------------- image ----

/** Everything image() can refuse without touching the machine; `arcflare gen image` runs it before anything else. */
function checkImage(opts) {
  const m = byId(opts.model, "image");
  if (!m) throw new Error(`unknown model "${opts.model}". Image models: ${MODELS.filter((x) => kindOf(x) === "image").map((x) => x.id).join(", ")}`);
  if (kindOf(m) !== "image") throw new Error(`${m.label} is not an image model — use \`${commandFor(m)}\``);
  const prompt = String(opts.prompt || "").trim();
  if (!prompt) throw new Error('give a prompt: arcflare gen image "a boat at sunrise"');
  if (prompt.length > 2000) throw new Error("the prompt is limited to 2000 characters");
  const size = opts.size == null ? [m.width, m.height] : parseSize(opts.size);
  if (!size) throw new Error(`--size is WIDTHxHEIGHT, like ${m.width}x${m.height}`);
  const [width, height] = size;
  if (!width || !height || width % m.sizeStep || height % m.sizeStep) throw new Error(`${m.label} needs a width and height that are multiples of ${m.sizeStep}`);
  const steps = opts.steps == null ? m.steps : Number(opts.steps);
  if (!Number.isInteger(steps) || steps < 1 || steps > 50) throw new Error("--steps is a whole number from 1 to 50");
  if (opts.out && !/\.(png|jpe?g|webp)$/i.test(opts.out)) throw new Error("-o must end in .png, .jpg or .webp");
  // A new picture each time; the seed is shown, so that one can be made again.
  const seed = seedOf(opts.seed, require("crypto").randomInt(2 ** 32));
  return { m, prompt, width, height, steps, seed };
}

/** Make a picture from a prompt. */
async function image(cfg, opts) {
  const { m, prompt, width, height, steps, seed } = checkImage(opts);
  const py = findPython(cfg, m);
  if (!py || !installed(m)) throw new Error(`${m.label} is not installed — run \`arcflare gen setup ${m.id}\``);
  const out = path.resolve(opts.out || defaultVideoOut(m, { prompt }));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const started = Date.now();
  const done = await (opts.runner || runWorker)(py.path,
    { action: "image", family: m.family, hf: m.hf, prompt, out, width, height, steps, seed, maxTokens: m.maxTokens, device: opts.device || null },
    { env: workerEnv(m), onEvent: opts.onEvent, signal: opts.signal, timeoutMs: opts.timeoutMs || 6 * 3600000 });
  let bytes = 0;
  try { bytes = fs.statSync(done.file).size; } catch { /* reported below */ }
  if (!bytes) throw new Error(`the worker reported success but ${done.file} is missing or empty`);
  return { ...done, model: m.id, seed, bytes, ms: Date.now() - started };
}

// -------------------------------------------------------------------- jobs ----
//
// For the MCP tool. A mesh takes seconds on a fast GPU and many minutes on a
// CPU or on a first run that downloads weights, and an MCP call has a ceiling.
// So a call waits as long as it reasonably can and otherwise hands back a job
// id — the work keeps going either way.

const jobs = new Map();
let jobSeq = 0;

function startJob(cfg, opts) {
  const id = `g${++jobSeq}`;
  const ac = new AbortController();
  const job = { id, model: opts.model || (opts.kind === "tts" ? DEFAULT_TTS : DEFAULT_MODEL), state: "running", stage: "starting",
    started: Date.now(), result: null, error: null, abort: () => ac.abort() };
  const run = opts.kind === "tts" ? speak : generate;
  job.promise = run(cfg, {
    ...opts,
    signal: ac.signal,
    onEvent: (ev) => { if (ev.event === "stage") job.stage = ev.stage; },
  }).then((r) => { job.state = "done"; job.result = r; return job; },
    (e) => { job.state = "failed"; job.error = e.message; job.stderr = e.stderr; return job; });
  jobs.set(id, job);
  return job;
}

async function waitJob(job, ms) {
  await Promise.race([job.promise, new Promise((r) => setTimeout(r, ms))]);
  return job;
}

module.exports = {
  autoTorch, pickSpeechModel, territoryRestricted, TERRITORY_NOTICE,
  MODELS, WHISPER, DEFAULT_MODEL, DEFAULT_TTS, DEFAULT_VIDEO, DEFAULT_IMAGE, byId, video, checkVideo, image, checkImage, checkGenerate, checkSpeak, parseSize, defaultVideoOut, kindOf, installed, findPython, findBasePython, status,
  check, setup, generate, speak, defaultSpeechOut,
  nextFree, weightsPresent, repoDir, workerEnv, runWorker, defaultOut, startJob, waitJob, jobs,
  GEN, VENV, WEIGHTS, HF_CACHE, TORCH_INDEX,
};
