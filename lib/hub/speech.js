"use strict";
// The speech work of calls: the agent's lines spoken by a local model (Qwen3-TTS) and the recording heard again by
// Whisper. Both run on the same iGPU, and two ROCm processes at once crash each other ("HIP error: unspecified launch
// failure"), so every job goes through one queue, and Qwen's worker is stopped while Whisper runs.

const path = require("path");
const os = require("os");
const { execFile } = require("child_process");

/**
 * @param {object} o
 * @param {object}   o.cfg        ArcFlare's config (lib/serve loadConfig)
 * @param {function} o.getVoice   () => { model, voice?, instruct?, lang? } | null: the voice chosen on the phone, read each time
 * @param {function} [o.log]      where failures go (the hub's console)
 * @param {object}   [o.gen]      lib/gen (tests inject a fake)
 * @param {object}   [o.pool]     a ResidentPool (lib/gen/resident.js)
 * @param {number}   [o.settleMs] wait after stopping Qwen's worker so its GPU memory is free before Whisper starts
 * @param {number}   [o.warmMs]   a model that has not loaded by then is stopped, or it would hold up every later job. Long,
 *                                because the first start may still be downloading the voice the user chose
 */
function createSpeech({ cfg, getVoice, log = console.error, gen = require("../gen"), pool = new (require("../gen/resident").ResidentPool)(),
  settleMs = 2000, warmMs = 30 * 60_000 } = {}) {
  let tail = Promise.resolve();
  const onGpu = (fn) => { const r = tail.then(fn, fn); tail = r.then(() => {}, () => {}); return r; };
  const first = (e) => String(e && e.message).split("\n")[0];

  const speak = (v, text, out, signal) => gen.speak(cfg, { model: v.model, voice: v.voice || undefined, instruct: v.instruct || undefined,
    lang: v.lang || undefined, text, out, runner: pool.runner(), signal });

  /** async (text, file, signal) => true when the line was written, false when no speech model is chosen (the phone speaks it). */
  const synth = (text, out, signal) => onGpu(async () => {
    if (signal && signal.aborted) throw new Error("the call gave up on this line while it waited");
    const v = getVoice();
    if (!v) return false;
    // A crashed speech worker is not used again: the line is tried once more on a fresh one.
    for (let attempt = 0; ; attempt++) {
      try { await speak(v, text, out, signal); return true; } catch (e) {
        log(`  ! call voice (${v.model}) failed: ${first(e)}${e.stderr ? " | " + String(e.stderr).split("\n").slice(-3).join(" | ") : ""}`);
        pool.stopAll();
        if (attempt === 1 || (signal && signal.aborted)) throw e;
      }
    }
  });

  /** Loads the voice model now: a cold Qwen takes ~35 s and the phone only waits ~10 s for the first line of a call. */
  function warm() {
    const v = getVoice();
    if (!v) return Promise.resolve();
    return onGpu(() => speak(v, "Hello.", path.join(os.tmpdir(), "arcflare-warm.wav"), AbortSignal.timeout(warmMs))).catch((e) => log(`  ! speech model warm-up failed: ${first(e)}`));
  }

  /**
   * async (files) => { file: text }: Whisper on recordings, then Qwen is loaded again. Without Whisper on this computer
   * (`arcflare gen setup whisper-large-v3`) it answers {} at once; a call never starts a download.
   */
  const transcribe = async (files) => {
    const m = gen.WHISPER;
    const py = gen.findPython(cfg, m);
    if (!py || !gen.installed(m) || !gen.weightsPresent(m)) return {};
    return onGpu(() => whisper(m, py.path, files)).finally(() => { warm(); });
  };

  async function whisper(m, py, files) {
    pool.stopAll();
    await new Promise((r) => setTimeout(r, settleMs));
    return new Promise((resolve, reject) => {
      execFile(py, [path.join(__dirname, "..", "gen", "whisper.py"), m.hf, ...files], { maxBuffer: 8 << 20, timeout: 10 * 60_000,
        env: { ...gen.workerEnv(m), HF_HUB_OFFLINE: "1" } }, (e, out) => {
        const i = String(out).lastIndexOf("@@JSON@@");
        if (e || i < 0) { log(`  ! whisper failed: ${e ? first(e) : "no result"}`); return reject(e || new Error("whisper gave no result")); }
        resolve(JSON.parse(String(out).slice(i + 8)));
      });
    });
  }

  return { synth, transcribe, warm, pool };
}

module.exports = { createSpeech };
