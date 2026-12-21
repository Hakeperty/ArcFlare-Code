// `arcflare abliterate <model>`: removes the refusals from a chat model and saves the result as a GGUF of your own.
//
// lib/abliterate.py finds the refusal direction and takes it out of the original weights (a GGUF cannot be edited).
// llama.cpp's own scripts then make the GGUF. Nothing is uploaded, and ArcFlare hosts no weights.

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const gen = require("./gen");
const hub = require("./hub");

const EXE = process.platform === "win32" ? ".exe" : "";
const HOME = process.env.ARCFLARE_HOME || path.join(require("os").homedir(), ".arcflare");
const WORKER = path.join(__dirname, "abliterate.py");
// llama.cpp (MIT): the converter is not part of its downloads. Pinned to the version it was tried with.
const LLAMA = { url: "https://github.com/ggml-org/llama.cpp", tag: "b13584" };

// Set up like the speech and video models, in a Python environment of its own.
const ENV = {
  id: "abliterate", kind: "abliterate", label: "Abliteration", family: "abliterate", env: "abliterate",
  pip: ["transformers>=5.2,<6", "sentencepiece", "protobuf"], python: ["3.12", "3.11", "3.10"],
};

/** The chat models of the hub that can be chosen: original weights on Hugging Face, and refusals still in place. */
function choices(models) {
  return models.filter((m) => /^arcflare pull /.test(String(m.run || "")) && repoOf(m) &&
    !hub.uncensoredRef(m.slug) && !hub.uncensoredRef(repoOf(m)) && !/gguf/i.test(repoOf(m)) && !/embed/i.test(m.slug));
}

function repoOf(m) {
  const r = /^https:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)\/?$/.exec(String(m.homepage || ""));
  return r ? r[1] : null;
}

/** { repo, license } for a hub name or a Hugging Face repo. Throws with the reason when it cannot be done. */
function resolve(query, models) {
  const q = String(query || "").replace(/^https:\/\/huggingface\.co\//, "").replace(/\/$/, "");
  const m = q.includes("/") ? null : hub.bySlug(models, q);
  const repo = m ? repoOf(m) : q;
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo || "")) {
    throw new Error(`no model called "${query}". Use a name from \`arcflare hub ls\`, or <user>/<repo> from Hugging Face`);
  }
  if (hub.uncensoredRef(repo)) throw new Error(`${repo} already has its refusals removed`);
  if (/gguf/i.test(repo)) throw new Error(`${repo} is a GGUF, which cannot be edited. Give the original model's repo`);
  if (m && !choices([m]).length) throw new Error(`${m.name} is not a chat model with refusals to remove`);
  return { repo, license: m ? m.license : null };
}

/** The sizes offered: llama-quantize's usual ones. Also keeps a path out of the file name. */
const QUANTS = ["Q2_K", "Q3_K_S", "Q3_K_M", "Q3_K_L", "Q4_0", "Q4_K_S", "Q4_K_M", "Q5_K_S", "Q5_K_M", "Q6_K", "Q8_0", "F16"];

/** What will be made: { type, out }. Throws before anything is installed or downloaded. */
function plan(repo, { quant = "Q4_K_M", quantizer } = {}) {
  if (!QUANTS.includes(quant.toUpperCase())) throw new Error(`--quant must be one of ${QUANTS.join(", ")}`);
  const type = quantizer ? quant.toUpperCase() : "Q8_0";
  const out = outputFor(repo, type);
  if (fs.existsSync(out)) throw new Error(`${out} is already there. Delete it to make it again`);
  return { type, out };
}

/** Where the finished model goes. `arcflare ls` finds it there, and its name says what it is. */
function outputFor(repo, quant) {
  const name = `${repo.split("/")[1]}-abliterated`;
  return path.join(HOME, "models", name, `${name}-${quant}.gguf`);
}

function run(cmd, args, { signal } = {}) {
  return new Promise((ok, fail) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, signal });
    let tail = "";
    child.stderr.on("data", (d) => { tail = (tail + d).slice(-2000); });
    child.on("error", fail);
    child.on("close", (code) => code === 0 ? ok()
      : fail(new Error(`${path.basename(cmd)} failed: ${tail.trim().split("\n").slice(-3).join(" ")}`)));
  });
}

async function converter({ signal } = {}) {
  const dir = path.join(gen.GEN, "repos", `llama.cpp-${LLAMA.tag}`);
  if (fs.existsSync(path.join(dir, "conversion"))) return path.join(dir, "convert_hf_to_gguf.py");
  fs.rmSync(dir, { recursive: true, force: true });
  await run("git", ["clone", "-q", "--depth", "1", "--branch", LLAMA.tag, "--filter=blob:none", "--sparse", LLAMA.url, dir], { signal });
  await run("git", ["-C", dir, "sparse-checkout", "set", "gguf-py", "conversion"], { signal });
  return path.join(dir, "convert_hf_to_gguf.py");
}

/**
 * Do the whole job. `quantizer` is llama-quantize, or null when the engine has none: the converter then makes a Q8_0.
 * The changed weights are only needed until the GGUF exists, so they are deleted whatever happens.
 */
async function abliterate(cfg, { repo, quant, quantizer, onStage = () => {}, signal, worker = WORKER, convert = converter, python }) {
  const { type, out } = plan(repo, { quant, quantizer });
  const py = python || gen.findPython(cfg, ENV).path;
  const work = path.join(path.dirname(out), "work");
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  try {
    const result = await gen.runWorker(py, { repo, out: work }, {
      worker, env: gen.workerEnv(ENV), signal, timeoutMs: 24 * 3600 * 1000,
      onEvent: (ev) => { if (ev.event === "stage") onStage(ev.stage); },
    });
    onStage("making the GGUF");
    const direct = !quantizer || type === "Q8_0" || type === "F16";
    const full = path.join(work, "model.gguf");
    await run(py, [await convert({ signal }), work, "--outtype", direct ? type.toLowerCase() : "f16", "--outfile", full], { signal });
    if (!direct) {
      onStage(`quantizing to ${type}`);
      await run(quantizer, [full, `${full}.${type}`, type], { signal });
    }
    fs.renameSync(direct ? full : `${full}.${type}`, out);
    return { ...result, file: out, quant: type };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    try { fs.rmdirSync(path.dirname(out)); } catch { /* the finished model is in it */ }
  }
}

/** llama-quantize next to the llama-server in use, or null. */
function findQuantizer(server) {
  const f = server && path.join(path.dirname(server), "llama-quantize" + EXE);
  return f && fs.existsSync(f) ? f : null;
}

module.exports = { ENV, choices, resolve, plan, outputFor, abliterate, findQuantizer };
