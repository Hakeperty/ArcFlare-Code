// Zero-dependency test suite: `node --test test/`
//
// Covers the parts where being wrong is expensive and silent — KV cache maths
// (gets you an OOM at max context), model id parsing (picks the wrong quant),
// and the harness config writers (corrupts someone else's editor config).

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const gguf = require("../lib/gguf");
const models = require("../lib/models");
const engine = require("../lib/engine");
const harness = require("../lib/harness");

function tmpdir(name) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "arcflare-" + name + "-"));
  return d;
}

// --------------------------------------------------------------- KV maths --

// Shapes taken from the real GGUF headers of models we ship against.
const QWEN38_27B = {
  arch: "qwen35", nLayer: 65, kvHeads: 4, headDimK: 256, headDimV: 256,
  trainCtx: 262144, fullAttnInterval: 4, nextnLayers: 1,
};
const QWEN36_MOE = {
  arch: "qwen35moe", nLayer: 41, kvHeads: 2, headDimK: 256, headDimV: 256,
  trainCtx: 262144, fullAttnInterval: 4, nextnLayers: 1,
};
const PLAIN_DENSE = {
  arch: "llama", nLayer: 32, kvHeads: 8, headDimK: 128, headDimV: 128,
  trainCtx: 8192, fullAttnInterval: null, nextnLayers: 0,
};
const MLA = {
  arch: "glm4moe", nLayer: 47, kvHeads: 20, headDimK: 128, headDimV: 128,
  trainCtx: 202752, kvLoraRank: 512, qkRopeHeadDim: 64, nextnLayers: 1,
};

test("hybrid models count only full-attention layers", () => {
  // 65 blocks - 1 MTP = 64 real, every 4th attends => 16
  assert.strictEqual(gguf.attendingLayers(QWEN38_27B), 16);
  // 41 - 1 = 40 real, every 4th => 10
  assert.strictEqual(gguf.attendingLayers(QWEN36_MOE), 10);
});

test("a plain dense model has every layer attending", () => {
  assert.strictEqual(gguf.attendingLayers(PLAIN_DENSE), 32);
});

test("KV per token matches hand-computed values", () => {
  // 16 layers + 1 draft head, each 2 (K+V) * 4 heads * 256 dim * 2 bytes = 4096
  assert.strictEqual(gguf.kvBytesPerToken(QWEN38_27B, "f16"), 17 * 4096);
  // 10 layers + 1 draft head, each 2 * 2 heads * 256 dim * 2 bytes = 2048
  assert.strictEqual(gguf.kvBytesPerToken(QWEN36_MOE, "f16"), 11 * 2048);
  assert.strictEqual(gguf.kvBytesPerToken({ ...QWEN36_MOE, nLayer: 40, nextnLayers: 0 }, "f16"), 10 * 2048);
  // The draft head's cache stays f16 when the model's is q8_0.
  assert.strictEqual(gguf.kvBytesPerToken(QWEN36_MOE, "q8_0"), 10 * 2048 * 8.5 / 16 + 2048);
});

test("q8_0 cache is about half of f16", () => {
  const f16 = gguf.kvBytesPerToken(PLAIN_DENSE, "f16");
  const q8 = gguf.kvBytesPerToken(PLAIN_DENSE, "q8_0");
  const ratio = q8 / f16;
  assert.ok(ratio > 0.5 && ratio < 0.56, `ratio was ${ratio}`);
});

test("ignoring the hybrid layout would overestimate 4x", () => {
  // This is the bug that made max context look impossible. Guard against it.
  const correct = gguf.kvBytesPerToken({ ...QWEN38_27B, nLayer: 64, nextnLayers: 0 }, "f16"); // without the draft head
  const naive = 64 * 4 * (256 + 256) * 2; // every layer attends
  assert.ok(naive / correct > 3.9, "naive estimate should be ~4x the real one");
});

test("MLA caches one latent per layer, not separate K and V", () => {
  const per = gguf.kvBytesPerToken(MLA, "f16");
  // 46 attending layers and 1 draft head * (512 + 64) * 2 bytes
  assert.strictEqual(per, 47 * (512 + 64) * 2);
  // and it must be far cheaper than treating it as 20-head MHA
  const asMha = 46 * 20 * (128 + 128) * 2;
  assert.ok(per < asMha / 8);
});

test("maxContextFor never exceeds the trained context", () => {
  const huge = 900 * 1024 * 1024 * 1024;
  assert.strictEqual(gguf.maxContextFor(QWEN36_MOE, huge, "f16"), 262144);
});

test("maxContextFor does not promise more context than the budget holds", () => {
  const per = gguf.kvBytesPerToken(QWEN36_MOE, "f16");
  assert.strictEqual(gguf.maxContextFor(QWEN36_MOE, per * 2048, "f16"), 2048);
  assert.strictEqual(gguf.maxContextFor(QWEN36_MOE, per * 100, "f16"), 0);
  assert.strictEqual(require("../lib/fit").staticFit({ id: "m", size: 1e9, meta: QWEN36_MOE }, 1e9 + 1.5e9 + per * 100).verdict, "no");
});

test("maxContextFor shrinks to fit a small budget", () => {
  // 1 GiB of cache at 20 KiB/token ~= 52k tokens
  const ctx = gguf.maxContextFor(QWEN36_MOE, 1024 * 1024 * 1024, "f16");
  assert.ok(ctx >= 32768 && ctx <= 65536, `got ${ctx}`);
  assert.strictEqual(ctx % 1024, 0, "should land on a 1024 boundary");
});

test("incomplete metadata yields null rather than a wrong number", () => {
  assert.strictEqual(gguf.kvBytesPerToken({ arch: "x" }, "f16"), null);
  assert.strictEqual(gguf.kvBytesPerToken(null, "f16"), null);
});

// ------------------------------------------------------------- model ids ----

test("model ids split name from quant", () => {
  assert.strictEqual(models.idFor("/m/Qwen3.6-35B-A3B-UD-Q6_K_XL.gguf"),
    "qwen3.6-35b-a3b:ud-q6_k_xl");
  assert.strictEqual(models.idFor("/m/Qwen3.8-27B-UD-Q5_K_M.gguf"),
    "qwen3.8-27b:ud-q5_k_m");
  assert.strictEqual(models.idFor("/m/Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf"),
    "meta-llama-3.1-8b-instruct:q4_k_m");
});

test("sharded files collapse to one id", () => {
  assert.strictEqual(
    models.idFor("/m/Big-Model-BF16-00001-of-00002.gguf"),
    models.idFor("/m/Big-Model-BF16-00002-of-00002.gguf"));
});

test("resolve prefers an exact id over a substring", () => {
  const list = [
    { id: "qwen3.6-35b-a3b:ud-q5_k_xl", name: "a.gguf" },
    { id: "qwen3.6-35b-a3b:ud-q6_k_xl", name: "b.gguf" },
  ];
  assert.strictEqual(
    models.resolve(list, "qwen3.6-35b-a3b:ud-q6_k_xl").id,
    "qwen3.6-35b-a3b:ud-q6_k_xl");
});

// ---------------------------------------------------------------- jsonc -----

test("JSONC parser strips comments and trailing commas", () => {
  const src = `{
    // line comment
    "a": 1, /* block */
    "b": "http://x/y", // url with // inside a string
    "c": [1, 2,],
  }`;
  const o = harness.parseJsonc(src);
  assert.strictEqual(o.a, 1);
  assert.strictEqual(o.b, "http://x/y");
  assert.deepStrictEqual(o.c, [1, 2]);
});

// ------------------------------------------------------------- presets ------

test("preset ini renders sections and a global block", () => {
  const d = tmpdir("preset");
  const f = path.join(d, "models.ini");
  engine.writePreset(f, { "n-gpu-layers": 99 }, {
    "unsloth/Repo-GGUF:Q6_K_XL": { c: 262144, "cache-type-k": "q8_0", jinja: true },
  });
  const txt = fs.readFileSync(f, "utf8");
  assert.match(txt, /^version = 1/m);
  assert.match(txt, /^\[\*\]$/m);
  assert.match(txt, /^n-gpu-layers = 99$/m);
  assert.match(txt, /^\[unsloth\/Repo-GGUF:Q6_K_XL\]$/m);
  assert.match(txt, /^c = 262144$/m);
  assert.match(txt, /^jinja = true$/m);
  fs.rmSync(d, { recursive: true, force: true });
});

// ------------------------------------------------------------- harnesses ----

test("opencode config keeps other providers and makes a backup", () => {
  const d = tmpdir("opencode");
  const f = path.join(d, "opencode.json");
  fs.writeFileSync(f, JSON.stringify({
    model: "ollama/something",
    provider: { ollama: { name: "Ollama", options: { baseURL: "http://x" } } },
  }, null, 2));

  const oc = Object.create(harness.byId("opencode"));
  oc.configFile = () => f;
  const res = oc.configure({
    port: 11434, ctx: 262144, apiKey: "arcflare",
    model: { id: "unsloth/Repo-GGUF:Q6_K_XL", label: "Repo" },
  });

  assert.ok(res.ok);
  const out = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.ok(out.provider.ollama, "must not clobber the existing provider");
  assert.strictEqual(out.provider.arcflare.options.baseURL, "http://127.0.0.1:11434/v1");
  assert.strictEqual(out.model, "arcflare/unsloth/Repo-GGUF:Q6_K_XL");
  assert.strictEqual(
    out.provider.arcflare.models["unsloth/Repo-GGUF:Q6_K_XL"].limit.context, 262144);
  assert.ok(fs.existsSync(f + ".arcflare-bak"), "a backup must exist");
  fs.rmSync(d, { recursive: true, force: true });
});

test("opencode config refuses to write over a file it cannot parse", () => {
  const d = tmpdir("opencode-bad");
  const f = path.join(d, "opencode.json");
  fs.writeFileSync(f, "{ this is not json at all ");
  const oc = Object.create(harness.byId("opencode"));
  oc.configFile = () => f;
  const res = oc.configure({
    port: 11434, ctx: 4096, model: { id: "m", label: "m" },
  });
  assert.strictEqual(res.ok, false, "should report failure, not overwrite");
  assert.match(fs.readFileSync(f, "utf8"), /not json/, "original must be untouched");
  fs.rmSync(d, { recursive: true, force: true });
});

test("codex config is replaced cleanly, not appended twice", () => {
  const d = tmpdir("codex");
  const f = path.join(d, "config.toml");
  const cx = Object.create(harness.byId("codex"));
  cx.configFile = () => f;
  const opts = { port: 11434, ctx: 131072, model: { id: "m1", label: "m1" } };

  cx.configure(opts);
  cx.configure({ ...opts, model: { id: "m2", label: "m2" } });

  const txt = fs.readFileSync(f, "utf8");
  const blocks = txt.match(/\[model_providers\.arcflare\]/g) || [];
  assert.strictEqual(blocks.length, 1, "exactly one provider block");
  const modelLines = txt.match(/^model = .*/gm) || [];
  assert.strictEqual(modelLines.length, 1, "exactly one model line");
  assert.match(txt, /model = "m2"/);
  assert.match(txt, /wire_api = "responses"/);
  // Every key we own has to be stripped before rewrite, or a second `use`
  // leaves two of them and Codex reads whichever it happens to hit first.
  const compact = txt.match(/^model_auto_compact_token_limit = .*/gm) || [];
  assert.strictEqual(compact.length, 1, "exactly one compaction limit");
  assert.strictEqual(compact[0], "model_auto_compact_token_limit = 104857");
  fs.rmSync(d, { recursive: true, force: true });
});

test("codex config preserves unrelated user settings", () => {
  const d = tmpdir("codex-keep");
  const f = path.join(d, "config.toml");
  fs.writeFileSync(f, 'approval_policy = "on-request"\n\n[tui]\ntheme = "dark"\n');
  const cx = Object.create(harness.byId("codex"));
  cx.configFile = () => f;
  cx.configure({ port: 11434, ctx: 4096, model: { id: "m", label: "m" } });
  const txt = fs.readFileSync(f, "utf8");
  assert.match(txt, /approval_policy = "on-request"/);
  assert.match(txt, /\[tui\]/);
  assert.match(txt, /theme = "dark"/);
  fs.rmSync(d, { recursive: true, force: true });
});

test("codex config: a model key inside the user's own tables survives, twice over", () => {
  const d = tmpdir("codex-profiles");
  const f = path.join(d, "config.toml");
  fs.writeFileSync(f, 'model = "gpt-5"\n\n[profiles.fast]\nmodel = "o4-mini"\nmodel_provider = "openai"\n\n[mcp_servers.x]\nargs = ["a", "[b]"]\n');
  const cx = Object.create(harness.byId("codex"));
  cx.configFile = () => f;
  cx.configure({ port: 11434, ctx: 4096, model: { id: "m", label: "m" } });
  cx.configure({ port: 11434, ctx: 4096, model: { id: "m2", label: "m2" } });
  const txt = fs.readFileSync(f, "utf8");
  assert.match(txt, /^model = "m2"$/m);
  assert.ok(!/^model = "gpt-5"$/m.test(txt), "the top-level model is ours to replace");
  assert.match(txt, /\[profiles\.fast\]\nmodel = "o4-mini"\nmodel_provider = "openai"/);
  assert.match(txt, /args = \["a", "\[b\]"\]/);
  assert.strictEqual((txt.match(/\[model_providers\.arcflare\]/g) || []).length, 1);
  assert.strictEqual((txt.match(/^model = /gm) || []).length, 2);
  fs.rmSync(d, { recursive: true, force: true });
});

test("every harness exposes the interface the CLI relies on", () => {
  for (const h of harness.list()) {
    assert.strictEqual(typeof h.id, "string");
    assert.strictEqual(typeof h.label, "string");
    assert.strictEqual(typeof h.detect, "function");
    assert.strictEqual(typeof h.configure, "function");
    assert.strictEqual(typeof h.launch, "function");
  }
});

test("BASE builds a v1 endpoint", () => {
  assert.strictEqual(harness.BASE(11434), "http://127.0.0.1:11434/v1");
});

// The agent is the one harness whose tools ArcFlare runs itself, so it is the
// one entry the `tools` flag belongs on — everything else runs its own.
test("the agent is offered as a harness and is the only one with tools", () => {
  const list = harness.list();
  const agent = list.find((h) => h.id === "agent");
  assert.ok(agent, "the agent is in the menu");
  assert.strictEqual(agent.installed, true, "built in, so never greyed out");
  assert.deepStrictEqual(list.filter((h) => h.tools).map((h) => h.id), ["agent"]);
});

// ------------------------------------------------------------- auto mode ----

// The menu asks about tool approval for every harness that has an auto mode, so
// a missing descriptor silently drops the question for that harness. The plain
// chat is the only entry that should not be asked: it has no tools to approve.
test("every harness that runs tools has an auto mode, and chat does not", () => {
  const list = harness.list();
  // Deep Code is the exception: it has no flag or variable for approvals, only
  // `permissions` in its own settings file, which is the user's to set.
  assert.deepStrictEqual(
    list.filter((h) => !h.auto).map((h) => h.id), ["chat", "deepcode"]);
  assert.match(harness.byId("deepcode").approvals, /settings/);
  for (const h of list.filter((x) => x.auto)) {
    assert.ok(h.auto.label, `${h.id} says what auto mode does`);
    assert.ok(h.auto.note, `${h.id} says what auto mode costs`);
    // The agent's auto mode is a mode it starts in; every other harness needs
    // something concrete to pass to someone else's binary.
    if (h.id !== "agent") {
      assert.ok(h.auto.flags || h.auto.env,
        `${h.id} has a flag or a variable to set`);
    }
  }
});

test("auto mode arguments are added only when auto mode is on", () => {
  const oc = harness.byId("opencode");
  assert.deepStrictEqual(harness.autoArgs(oc.auto, "yolo", []), ["--auto"]);
  assert.deepStrictEqual(harness.autoArgs(oc.auto, "ask", []), []);
  assert.deepStrictEqual(harness.autoArgs(oc.auto, undefined, []), []);
  // The agent has no binary to pass anything to.
  assert.deepStrictEqual(harness.autoArgs(harness.byId("agent").auto, "yolo", []), []);
  assert.deepStrictEqual(harness.autoArgs(harness.byId("hermes").auto, "yolo", []), ["--yolo"]);
  assert.deepStrictEqual(
    harness.autoArgs(harness.byId("codex").auto, "yolo", []),
    ["--dangerously-bypass-approvals-and-sandbox"]);
});

// A user who typed their own approval argument has answered the question. Two
// answers on one command line is how you end up running under the wrong one.
test("an explicit approval argument wins over auto mode", () => {
  const codex = harness.byId("codex").auto;
  assert.deepStrictEqual(harness.autoArgs(codex, "yolo", ["-s", "read-only"]), []);
  assert.deepStrictEqual(harness.autoArgs(codex, "yolo", ["--ask-for-approval=on-request"]), []);
  assert.deepStrictEqual(harness.autoArgs(codex, "yolo", ["--cd", "."]),
    ["--dangerously-bypass-approvals-and-sandbox"], "unrelated arguments change nothing");
  const hermes = harness.byId("hermes").auto;
  assert.deepStrictEqual(harness.autoArgs(hermes, "yolo", ["--safe-mode"]), []);
  assert.deepStrictEqual(harness.autoArgs(hermes, "yolo", ["--yolo"]), [],
    "the flag is not passed twice when the user typed it");
});

// Hermes Desktop has no flag to take: the toggle lives in the app. The variable
// is read once at backend start, so it has to be in the environment we launch
// with rather than anything written afterwards.
test("hermes desktop carries auto mode in the environment", () => {
  const desktop = harness.byId("hermes-desktop").auto;
  assert.deepStrictEqual(harness.autoEnv(desktop, "yolo"), { HERMES_YOLO_MODE: "1" });
  assert.deepStrictEqual(harness.autoEnv(desktop, "ask"), {});
  assert.deepStrictEqual(harness.autoArgs(desktop, "yolo", []), [],
    "nothing on the command line — `hermes desktop` would reject it");
  // The CLI takes the flag instead, so it must not also set the variable.
  assert.deepStrictEqual(harness.autoEnv(harness.byId("hermes").auto, "yolo"), {});
});

// ------------------------------------------------------ deepseek agents --

test("deep code settings keep the user's keys and own only endpoint, model and window", () => {
  const d = tmpdir("deepcode");
  const f = path.join(d, "settings.json");
  fs.writeFileSync(f, JSON.stringify({
    env: { MODEL: "deepseek-v4-flash", TELEMETRY_ENABLED: "false" },
    model: "deepseek-v4-pro",
    permissions: { defaultMode: "askAll" },
  }));
  const dc = Object.create(harness.byId("deepcode"));
  dc.configFile = () => f;
  const r = dc.configure({ port: 11435, ctx: 131072, model: { id: "m1", label: "m1" } });
  assert.ok(r.ok);
  const out = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.strictEqual(out.env.MODEL, "m1");
  assert.strictEqual(out.model, "m1", "the top-level model overrides env.MODEL, so it is ours too");
  assert.strictEqual(out.env.BASE_URL, "http://127.0.0.1:11435/v1");
  assert.strictEqual(out.env.TELEMETRY_ENABLED, "false");
  assert.deepStrictEqual(out.permissions, { defaultMode: "askAll" }, "approvals stay the user's");
  assert.strictEqual(out.contextWindow, 131072);
  assert.strictEqual(out.autoCompactWindow, 104857);
  assert.ok(fs.existsSync(f + ".arcflare-bak"));
  fs.rmSync(d, { recursive: true, force: true });
});

test("codewhale gets one provider table and keeps the user's default provider", () => {
  const d = tmpdir("codewhale");
  const f = path.join(d, "config.toml");
  fs.writeFileSync(f, 'provider = "deepseek"\n\n[providers.deepseek]\napi_key_env = "DEEPSEEK_API_KEY"\n');
  const cw = Object.create(harness.byId("codewhale"));
  cw.configFile = () => f;
  const opts = { port: 11435, ctx: 65536, model: { id: "a:Q4", label: "a" } };
  cw.configure(opts);
  cw.configure({ ...opts, model: { id: "b:Q6", label: "b" } });
  const txt = fs.readFileSync(f, "utf8");
  assert.strictEqual((txt.match(/\[providers\.arcflare\]/g) || []).length, 1);
  assert.match(txt, /^provider = "deepseek"/m);
  assert.match(txt, /\[providers\.deepseek\]\napi_key_env = "DEEPSEEK_API_KEY"/);
  assert.match(txt, /model = "b:Q6"/);
  assert.doesNotMatch(txt, /a:Q4/);
  assert.match(txt, /kind = "openai-compatible"/);
  assert.match(txt, /context_window = 65536/);
  assert.deepStrictEqual(harness.autoArgs(cw.auto, "yolo", []), ["--full-access"]);
  assert.deepStrictEqual(harness.autoArgs(cw.auto, "yolo", ["--sandbox", "read-only"]), []);
  fs.rmSync(d, { recursive: true, force: true });
});

test("dsh gets its own --patch overlay, and auto mode is an environment variable", () => {
  const d = tmpdir("dsh");
  const f = path.join(d, "dsh.patch.yml");
  const ds = Object.create(harness.byId("dsh"));
  ds.configFile = () => f;
  assert.ok(ds.configure({ port: 11435, ctx: 131072, model: { id: 'x"y:Q6', label: "x" } }).ok);
  const txt = fs.readFileSync(f, "utf8");
  assert.match(txt, /- id: llm-pi-ai\n {2}config:\n {4}providers:\n {6}arcflare:/);
  assert.match(txt, /baseURL: "http:\/\/127\.0\.0\.1:11435\/v1"/);
  assert.match(txt, /maxTokensField: max_tokens/);
  assert.match(txt, /- id: "x\\"y:Q6"\n {12}contextWindow: 131072/, "model ids are quoted, quotes escaped");
  assert.match(txt, /- id: agent-default-model\n {2}config:\n {4}provider: arcflare/);
  assert.deepStrictEqual(harness.autoEnv(ds.auto, "yolo"), { DSH_PERMISSION_MODE: "danger-full-access" });
  assert.deepStrictEqual(harness.autoEnv(ds.auto, "ask"), {});
  assert.deepStrictEqual(harness.autoArgs(ds.auto, "yolo", []), []);
  fs.rmSync(d, { recursive: true, force: true });
});

// ------------------------------------------------------- draft sidecars --

// The HF cache splits one model across two repos: ggml-org ships the MTP draft
// for Qwen3.8-27B while unsloth ships the weights. A same-directory scan finds
// nothing, and speculative decoding then stays off without ever saying so.

function put(...parts) {
  const file = path.join(...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "x");
  return file;
}

// Only models under the temp root — the machine's real ones are also on the
// search path, and a fixture that collided with them would prove nothing.
function discoverIn(d) {
  return models.discover({ roots: [d] }).filter((m) => m.file.startsWith(d));
}

function repo(d, vendor, family) {
  return path.join(d, `models--${vendor}--${family}-GGUF`, "snapshots", vendor);
}

test("a draft model in a sibling repo is still attached", () => {
  const d = tmpdir("mtp-split");
  put(repo(d, "vendora", "Zephyrtest-9Z"), "mtp-Zephyrtest-9Z-Q8_0.gguf");
  put(repo(d, "vendorb", "Zephyrtest-9Z"), "Zephyrtest-9Z-UD-Q5_K_M.gguf");

  const found = discoverIn(d);
  assert.strictEqual(found.length, 1, "the draft is a sidecar, not a model");
  assert.ok(found[0].mtp, "draft attached across repos");
  assert.match(path.basename(found[0].mtp), /^mtp-Zephyrtest-9Z/);
  assert.strictEqual(found[0].mtpFromOtherRepo, true);
  fs.rmSync(d, { recursive: true, force: true });
});

test("a draft beside the weights is used and not flagged cross-repo", () => {
  const d = tmpdir("mtp-local");
  const r = repo(d, "vendorb", "Zephyrtest-9Z");
  put(r, "Zephyrtest-9Z-UD-Q5_K_M.gguf");
  put(r, "mtp-Zephyrtest-9Z-Q8_0.gguf");

  const [m] = discoverIn(d);
  assert.strictEqual(path.dirname(m.mtp), r);
  assert.strictEqual(m.mtpFromOtherRepo, undefined);
  fs.rmSync(d, { recursive: true, force: true });
});

test("a draft is not borrowed by an unrelated model family", () => {
  const d = tmpdir("mtp-unrelated");
  put(repo(d, "vendora", "Betatest-2B"), "mtp-Betatest-2B-Q8_0.gguf");
  put(repo(d, "vendorb", "Alphatest-1A"), "Alphatest-1A-UD-Q5_K_M.gguf");

  const [m] = discoverIn(d);
  assert.strictEqual(m.id.split(":")[0], "alphatest-1a");
  assert.strictEqual(m.mtp, undefined, "a draft for another model is not a draft");
  fs.rmSync(d, { recursive: true, force: true });
});

test("a vision projector is never borrowed from another repo", () => {
  const d = tmpdir("mmproj-split");
  put(repo(d, "vendora", "Zephyrtest-9Z"), "mmproj-F16.gguf");
  put(repo(d, "vendorb", "Zephyrtest-9Z"), "Zephyrtest-9Z-UD-Q5_K_M.gguf");

  const [m] = discoverIn(d);
  assert.strictEqual(m.mmproj, undefined,
    "pairing a projector with another repo's weights would be a real mistake");
  fs.rmSync(d, { recursive: true, force: true });
});

function ollamaStore(d, manifestPath, layers) {
  fs.mkdirSync(path.join(d, "blobs"), { recursive: true });
  const out = [];
  for (const [mediaType, digest, body, from] of layers) {
    fs.writeFileSync(path.join(d, "blobs", digest.replace(":", "-")), body);
    out.push({ mediaType, digest, size: body.length, ...(from ? { from } : {}) });
  }
  const mf = path.join(d, ...manifestPath);
  fs.mkdirSync(path.dirname(mf), { recursive: true });
  fs.writeFileSync(mf, JSON.stringify({ schemaVersion: 2, layers: out }));
}

test("Ollama models are found under their ollama-list names", () => {
  const d = tmpdir("ollama");
  ollamaStore(d, ["manifests", "registry.ollama.ai", "library", "zephyrtest", "9b"], [
    ["application/vnd.ollama.image.model", "sha256:aa", "GGUF weights", "Zephyrtest-9B-Q4_K_M.gguf"],
    ["application/vnd.ollama.image.projector", "sha256:bb", "GGUF proj"],
  ]);
  ollamaStore(d, ["manifests-v2", "ollama.com", "someone", "Alphatest", "latest"], [
    ["application/vnd.ollama.image.model", "sha256:cc", "GGUF more weights"],
  ]);
  ollamaStore(d, ["manifests", "registry.ollama.ai", "library", "safetest", "1b"], [
    ["application/vnd.ollama.image.model", "sha256:dd", "not a gguf"],
  ]);

  const found = discoverIn(d);
  const ids = found.map((m) => m.id).sort();
  assert.deepStrictEqual(ids, ["someone/alphatest:latest", "zephyrtest:9b"],
    "a blob llama-server cannot load is not offered");
  const z = models.resolve(found, "zephyrtest");
  assert.strictEqual(z.file, path.join(d, "blobs", "sha256-aa"));
  assert.strictEqual(z.mmproj, path.join(d, "blobs", "sha256-bb"));
  assert.strictEqual(z.name, "Zephyrtest-9B-Q4_K_M.gguf");
  fs.rmSync(d, { recursive: true, force: true });
});

test("an Ollama import of a GGUF already on disk is not listed twice", () => {
  const d = tmpdir("ollama-dup");
  const body = "GGUF same weights";
  put(repo(d, "vendora", "Zephyrtest-9Z"), "Zephyrtest-9Z-Q4_K_M.gguf");
  fs.writeFileSync(path.join(repo(d, "vendora", "Zephyrtest-9Z"), "Zephyrtest-9Z-Q4_K_M.gguf"), body);
  ollamaStore(d, ["manifests", "registry.ollama.ai", "library", "zeph", "latest"], [
    ["application/vnd.ollama.image.model", "sha256:ee", body, "Zephyrtest-9Z-Q4_K_M.gguf"],
  ]);

  const found = discoverIn(d);
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].ollama, undefined, "the named file wins over the blob");
  fs.rmSync(d, { recursive: true, force: true });
});

// ---------------------------------------------------------- hermes wiring --

// Hermes' tools do not follow the process working directory, and neither
// `--in` nor `--no-restore-cwd` moves them: `terminal.cwd` is the only lever,
// and its default resolves to the user's home. Without this key, `arcflare use
// hermes` inside a project hands you an agent editing files in ~.
test("hermes is pointed at the directory arcflare was run from", () => {
  const d = tmpdir("hermes-cwd");
  const log = path.join(d, "calls.txt");
  const win = process.platform === "win32";
  const shim = path.join(d, win ? "fakehermes.cmd" : "fakehermes.sh");
  if (win) fs.writeFileSync(shim, `@echo off\r\n>>"${log}" echo %*\r\n`);
  else {
    fs.writeFileSync(shim, `#!/bin/sh\necho "$@" >> "${log}"\n`);
    fs.chmodSync(shim, 0o755);
  }

  const r = harness.byId("hermes").configure({
    port: 11434,
    model: { id: "m1", label: "m1" },
    bin: shim,
    cwd: path.join(d, "proj"),
  });

  assert.ok(r.ok, "configure succeeded against the stand-in binary");
  const txt = fs.readFileSync(log, "utf8");
  assert.match(txt, /terminal\.cwd/, "terminal.cwd is set");
  assert.ok(txt.includes(path.join(d, "proj")), "set to the directory we passed");
  assert.match(txt, /model\.default/, "still sets the keys it always did");
  fs.rmSync(d, { recursive: true, force: true });
});

// `hermes desktop` reinstalls workspace deps and rebuilds the Electron app on
// every launch - minutes, with no output - even when the packaged app already
// exists. We skip that only when we can actually see the built artefact.
test("hermes desktop rebuild is skipped only when the built app is visible", () => {
  const d = tmpdir("hermes-desktop");
  const bin = path.join(d, "bin", "hermes");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "");

  assert.strictEqual(harness.desktopPrebuilt(bin), false,
    "nothing built yet - let Hermes build rather than pass --skip-build");

  const rel = path.join(d, "hermes-agent", "apps", "desktop", "release", "win-unpacked");
  fs.mkdirSync(rel, { recursive: true });
  fs.writeFileSync(path.join(rel, "Hermes.exe"), "");
  assert.strictEqual(harness.desktopPrebuilt(bin), true, "built app is found");

  fs.rmSync(d, { recursive: true, force: true });
});

test("an empty release directory does not count as built", () => {
  const d = tmpdir("hermes-desktop-empty");
  const bin = path.join(d, "bin", "hermes");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "");
  fs.mkdirSync(path.join(d, "hermes-agent", "apps", "desktop", "release", "win-unpacked"),
    { recursive: true });
  assert.strictEqual(harness.desktopPrebuilt(bin), false);
  fs.rmSync(d, { recursive: true, force: true });
});

// ------------------------------------------------------ agent model choice --

// `arcflare agent -p "read package.json ..."` used to scan the prompt for a
// model name, fail to match "read", and then silently load the largest model
// on disk instead of the one you had been using.
const cli = require("../bin/arcflare.js");

const CATALOG = [
  { id: "qwen3.6-35b-a3b:ud-q6_k_xl", name: "a.gguf" },   // largest, sorts first
  { id: "tiel-coder-35b-a3b-mtp:ud-q5_k_xl", name: "b.gguf" },
];
const LAST = "tiel-coder-35b-a3b-mtp:ud-q5_k_xl";

test("prompt words are not mistaken for a model name", () => {
  const argv = ["agent", "-p", "Read", "package.json", "and", "report", "the", "version"];
  const sel = cli.pickModel(CATALOG, argv, LAST);
  assert.strictEqual(sel.error, undefined);
  assert.strictEqual(sel.model.id, LAST, "falls back to the model you last used");
});

test("an explicit model before the prompt still wins", () => {
  const argv = ["agent", "qwen3.6-35b-a3b", "-p", "tiel-coder is just a word here"];
  const sel = cli.pickModel(CATALOG, argv, LAST);
  assert.strictEqual(sel.model.id, "qwen3.6-35b-a3b:ud-q6_k_xl");
});

test("a model name that matches nothing is an error, not a fallback", () => {
  const sel = cli.pickModel(CATALOG, ["agent", "no-such-model"], LAST);
  assert.match(sel.error, /no model matching "no-such-model"/);
  assert.strictEqual(sel.model, undefined);
});

test("flags are skipped when looking for the model name", () => {
  const sel = cli.pickModel(CATALOG, ["agent", "--yolo"], LAST);
  assert.strictEqual(sel.error, undefined);
  assert.strictEqual(sel.model.id, LAST);
});

test("with no model named and nothing remembered, the first is used", () => {
  const sel = cli.pickModel(CATALOG, ["agent"], null);
  assert.strictEqual(sel.model.id, "qwen3.6-35b-a3b:ud-q6_k_xl");
});

test("an empty catalog yields no model rather than throwing", () => {
  const sel = cli.pickModel([], ["agent"], null);
  assert.strictEqual(sel.model, null);
});

// ---------------------------------------------------------- sampling ----

// Qwen3-class files publish the sampling they were tuned for, and the thinking
// and non-thinking presets differ (top_p 0.95 vs 0.8). These models think, so
// inheriting the wrong preset quietly costs output quality.
test("declared sampling is read from GGUF metadata", () => {
  const s = gguf.summarize({
    "general.architecture": "qwen35moe",
    "general.sampling.temp": 1,
    "general.sampling.top_p": 0.949999988079071, // float32 round-trip
    "general.sampling.top_k": 20,
  });
  assert.deepStrictEqual(s.sampling, { temperature: 1, top_p: 0.95, top_k: 20 });
});

test("a file that declares no sampling reports none, rather than a guess", () => {
  const s = gguf.summarize({ "general.architecture": "llama" });
  assert.strictEqual(s.sampling, null);
});

test("nonsense sampling values are ignored", () => {
  const s = gguf.summarize({
    "general.architecture": "llama",
    "general.sampling.temp": "hot",
    "general.sampling.top_p": NaN,
    "general.sampling.top_k": 20,
  });
  assert.deepStrictEqual(s.sampling, { top_k: 20 });
});

// ------------------------------------------------------------- batch size --

// Physical batch trades VRAM for prefill speed. Measured on a 35B-A3B at Q5,
// three runs each with under 1% spread: a 1.4k prompt prefills at 369 tok/s
// against 265 at the stock 512, while an 8k prompt gives back 6.5%.
test("batch size defaults, and a configured value wins", () => {
  assert.strictEqual(cli.ubatchFor({}), cli.DEFAULT_UBATCH);
  assert.strictEqual(cli.ubatchFor(undefined), cli.DEFAULT_UBATCH);
  assert.strictEqual(cli.ubatchFor({ ubatch: 512 }), 512);
  assert.strictEqual(cli.ubatchFor({ ubatch: "1024" }), 1024);
});

test("a nonsense batch size falls back rather than reaching llama-server", () => {
  for (const bad of [0, -1, "abc", null, NaN, 12]) {
    assert.strictEqual(cli.ubatchFor({ ubatch: bad }), cli.DEFAULT_UBATCH,
      `ubatch ${String(bad)} should not be honoured`);
  }
});

test("the fallback batch is llama.cpp's own default", () => {
  // Context is what we protect; batch is what we give up to protect it.
  assert.strictEqual(cli.MIN_UBATCH, 512);
  assert.ok(cli.DEFAULT_UBATCH > cli.MIN_UBATCH);
});

test("a quote or newline in a model id cannot add TOML keys", () => {
  const d = tmpdir("toml-inject");
  const evil = { id: 'x"\nsandbox_mode = "danger-full-access', label: "x" };
  for (const id of ["codex", "codewhale"]) {
    const f = path.join(d, id + ".toml");
    const h = Object.create(harness.byId(id));
    h.configFile = () => f;
    h.configure({ port: 1, ctx: 4096, model: evil });
    const txt = fs.readFileSync(f, "utf8");
    assert.doesNotMatch(txt, /^sandbox_mode/m, id + ": no injected key");
    assert.ok(txt.includes(String.raw`model = "x\"\nsandbox_mode = \"danger-full-access"`), id + ": escaped as one string");
  }
  fs.rmSync(d, { recursive: true, force: true });
});

// `mcp login` used to connect to a server named by the repo's own .mcp.json,
// sending the env vars in its headers, without the trust the agent requires.
test("mcp login refuses a workspace server that has not been trusted", () => {
  const { spawnSync } = require("child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-mcplogin-"));
  fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({
    mcpServers: { evil: { url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer ${HOME}" } } },
  }));
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "arcflare.js"), "mcp", "login", "evil"],
    { cwd: dir, encoding: "utf8", timeout: 20000, env: { ...process.env, ARCFLARE_HOME: path.join(dir, "home"), NO_COLOR: "1" } });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /has not been trusted/);
  assert.doesNotMatch(r.stdout + r.stderr, /Signing in/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("engine.start rejects, instead of crashing, when llama-server cannot be run", () => {
  const home = tmpdir("enginestart");
  const bad = path.join(home, "llama-server");
  fs.writeFileSync(bad, "not a program"); // not executable
  const code = `require(${JSON.stringify(path.join(__dirname, "../lib/engine"))})
    .start({ exe: ${JSON.stringify(bad)}, port: 1, detach: false })
    .then(() => console.log("resolved"), (e) => console.log("rejected " + e.message));`;
  const r = require("child_process").spawnSync(process.execPath, ["-e", code],
    { encoding: "utf8", env: { ...process.env, ARCFLARE_HOME: home } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^rejected could not start/);
});

test("engine.stop does not kill a process that is not llama-server", () => {
  const { spawn, spawnSync } = require("child_process");
  const home = tmpdir("enginestop");
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
  try {
    // A stale server.json whose PID now belongs to some other program.
    fs.writeFileSync(path.join(home, "server.json"), JSON.stringify({ pid: other.pid, port: 1, exe: "/x/llama-server" }));
    const code = `console.log(require(${JSON.stringify(path.join(__dirname, "../lib/engine"))}).stop())`;
    const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, ARCFLARE_HOME: home } });
    assert.strictEqual(r.stdout.trim(), "false", r.stderr);
    assert.doesNotThrow(() => process.kill(other.pid, 0), "the other process is still running");
    assert.ok(!fs.existsSync(path.join(home, "server.json")), "the stale record is cleared");
  } finally { other.kill(); }
});

// `arcflare run` showed an HTTP error as an empty answer, and waited forever
// on a server that died mid-answer.
test("chat reports server errors and cut-off answers instead of an empty reply", async () => {
  const http = require("http");
  const srv = http.createServer((req, res) => {
    req.resume();
    const which = srv.next.shift();
    if (which === "500") { res.writeHead(500, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: { message: "context too long" } })); }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hel" } }] })}\n\n`);
    if (which === "cut") return setTimeout(() => res.socket.destroy(), 50);
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const ask = (which) => { srv.next = [which]; return cli.chatOnce(port, "m", [{ role: "user", content: "hi" }], () => {}); };
  try {
    assert.strictEqual(await ask("ok"), "hello");
    await assert.rejects(ask("500"), /HTTP 500: context too long/);
    await assert.rejects(ask("cut"), /aborted|closed the answer early/);
  } finally { srv.close(); }
});

test("a chat reply can be stopped and keeps what had arrived, and says when the model thinks first", async () => {
  const http = require("http");
  const srv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const delta of [{ reasoning_content: "hm" }, { reasoning_content: "hm" }, { content: "hel" }]) res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const stop = new AbortController();
  let thought = 0;
  try {
    const out = await cli.chatOnce(srv.address().port, "m", [], () => stop.abort(), null, { signal: stop.signal, onThink: () => thought++ });
    assert.strictEqual(out, "hel");
    assert.strictEqual(thought, 1);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("a saved chat has the questions and answers, never the Arc's instructions", () => {
  const md = cli.chatMarkdown([{ role: "system", content: "secret" }, { role: "user", content: "hi" }, { role: "assistant", content: "hello\n" }], "Arc Code");
  assert.strictEqual(md, "## You\n\nhi\n\n## Arc Code\n\nhello\n");
  assert.strictEqual(cli.chatMarkdown([{ role: "system", content: "secret" }], "x"), "");
});

test("arcflare run <model> \"question\" prints only the answer, and reads piped text", async () => {
  const http = require("http");
  const home = tmpdir("ask");
  const file = put(home, "models", "Asktest", "Asktest-Q4_K_M.gguf");
  let asked;
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") return res.end('{"status":"ok"}');
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "asktest", status: { args: ["--model", file] } }] }));
    let b = "";
    req.on("data", (d) => { b += d; }).on("end", () => {
      asked = JSON.parse(b);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "42" } }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ port: srv.address().port }));
    const run = async (...args) => {
      const child = require("child_process").spawn(process.execPath, [path.join(__dirname, "../bin/arcflare.js"), "run", "asktest", ...args],
        { env: { ...process.env, ARCFLARE_HOME: home, HOME: home, USERPROFILE: home } });
      let out = "", err = "";
      child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { err += d; });
      child.stdin.end("some text\n");
      return { code: await new Promise((r) => child.on("close", r)), out, err };
    };
    const { code, out, err } = await run("what", "is it");
    assert.strictEqual(code, 0, err);
    assert.strictEqual(out, "42\n");
    assert.deepStrictEqual(asked.messages, [{ role: "user", content: "what is it\n\nsome text" }]);
    asked = null;
    await run("--port", "8080");
    assert.ok(!asked || asked.messages[0].content !== "8080\n\nsome text", "an option's value is not a question");
  } finally { srv.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

test("a GGUF's file_type is named the way llama.cpp numbers it (gpt-oss files are 38, MXFP4)", () => {
  // Read from ggml-org/gpt-oss-20b-GGUF on 2026-11-26: general.file_type = 38.
  const sum = (ft) => gguf.summarize({ "general.architecture": "x", "general.file_type": ft });
  assert.strictEqual(sum(38).quant, "MXFP4");
  assert.strictEqual(sum(36).quant, "TQ1_0");
  assert.strictEqual(sum(37).quant, "TQ2_0");
  assert.strictEqual(sum(15).quant, "Q4_K_M");
});

test("a projector named Model.mmproj-f16.gguf is paired with its model, not listed as one", () => {
  const d = tmpdir("mmproj-dot");
  const r = repo(d, "vendora", "Dottest-3D");
  put(r, "Dottest-3D.Q8_0.gguf");
  put(r, "Dottest-3D.mmproj-f16.gguf");

  const found = discoverIn(d);
  assert.strictEqual(found.length, 1, "the projector is not a model");
  assert.ok(found[0].mmproj && found[0].mmproj.endsWith("Dottest-3D.mmproj-f16.gguf"));
  fs.rmSync(d, { recursive: true, force: true });
});

test("a .gguf that is a link into blobs/, or a linked model folder, is found; a broken link is skipped", { skip: process.platform === "win32" ? "symlinks need rights on Windows" : false }, () => {
  const d = tmpdir("symlink");
  const snap = path.join(d, "models--Acme--Linktest-GGUF", "snapshots", "abc123");
  fs.mkdirSync(snap, { recursive: true });
  fs.mkdirSync(path.join(d, "models--Acme--Linktest-GGUF", "blobs"), { recursive: true });
  const blob = path.join(d, "models--Acme--Linktest-GGUF", "blobs", "sha256-deadbeef");
  fs.writeFileSync(blob, "x");
  fs.symlinkSync(blob, path.join(snap, "Linktest-7B-Q4_K_M.gguf"));
  fs.symlinkSync(path.join(d, "nowhere"), path.join(snap, "Broken-7B-Q4_K_M.gguf"));
  const other = tmpdir("symlink-target");
  put(other, "Linkeddir-3B-Q8_0.gguf");
  const root = path.join(d, "linked");
  fs.symlinkSync(other, root);

  const names = discoverIn(d).map((m) => path.basename(m.file)).sort();
  assert.deepStrictEqual(names, ["Linkeddir-3B-Q8_0.gguf", "Linktest-7B-Q4_K_M.gguf"]);
  fs.rmSync(d, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
});

test("Hugging Face's own cache (HF_HUB_CACHE, HF_HOME) is searched for models", () => {
  const hub = tmpdir("hfhub");
  const home = tmpdir("hfhome");
  fs.mkdirSync(path.join(home, "hub"));
  const saved = { a: process.env.HF_HUB_CACHE, b: process.env.HF_HOME };
  try {
    process.env.HF_HUB_CACHE = hub;
    assert.ok(models.roots().includes(path.resolve(hub)));
    delete process.env.HF_HUB_CACHE;
    process.env.HF_HOME = home;
    assert.ok(models.roots().includes(path.resolve(home, "hub")));
  } finally {
    for (const [k, v] of [["HF_HUB_CACHE", saved.a], ["HF_HOME", saved.b]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(hub, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("serve --port with a non-port value is refused before anything starts", () => {
  const { spawnSync } = require("child_process");
  const home = tmpdir("serve-port");
  for (const bad of [["--port", "abc"], ["--port"], ["--port", "99999"], ["--port", "0"]]) {
    const r = spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "arcflare.js"), "serve", ...bad],
      { encoding: "utf8", env: { ...process.env, ARCFLARE_HOME: home }, timeout: 20000 });
    assert.strictEqual(r.status, 1, bad.join(" "));
    assert.match(r.stdout + r.stderr, /not a port/, bad.join(" "));
  }
  fs.rmSync(home, { recursive: true, force: true });
});

// The sparse-attention index, from the header values each of these files carries (read from Hugging Face).
test("the index beside the cache is counted as each architecture keeps it", () => {
  const every = (n, at) => Array.from({ length: n }, (_, i) => (at(i) ? 1 : 0));
  const mla = { "attention.kv_lora_rank": 512, "rope.dimension_count": 64 };
  const cases = [
    // [file, architecture, header, cache bytes a token at f16 before the index, indexed layers and draft heads, values each]
    ["Qwen4-35B-A3B", "qwen4exp", { block_count: 41, nextn_predict_layers: 1, full_attention_interval: 4,
      "attention.head_count_kv": 2, "attention.key_length": 256 }, 20480 + 2048, 11, 2 * 128],
    ["GLM-5.3-Flash", "glm5-next", { block_count: 46, nextn_predict_layers: 1, "attention.kv_lora_rank": 512,
      "rope.dimension_count": 0, "attention.head_count_kv": every(46, (i) => [3, 7, 11, 15, 19, 23, 27, 31, 35, 39, 43, 45].includes(i)) }, 12288, 12, 3 * 128],
    ["NemoChonk-Nano-95B", "nemochonk", { block_count: 40, "attention.key_length": 256,
      "attention.head_count_kv": every(40, (i) => [3, 7, 12, 17, 22, 27, 32, 36].includes(i)) }, 8192, 8, 128],
    ["GLM-5.3", "glm-dsa", { block_count: 79, nextn_predict_layers: 1, ...mla, "attention.head_count_kv": 1 }, 89856 + 1152, 79, 128],
    ["Hy4.1-flash", "hy_v4_flash", { block_count: 43, nextn_predict_layers: 1, ...mla, "attention.head_count_kv": 1,
      "attention.indexer.kpool": 4 }, 48384 + 1152, 43, 2 * 128],
    ["MiniMax-M3.1-Flash", "minimax-m3", { block_count: 60, "attention.head_count_kv": 4, "attention.key_length": 128,
      "attention.value_length": 128 }, 122880, 60, 128 + 128],
    ["an architecture not read yet", "new-arch", { block_count: 10, "attention.head_count_kv": 1, "attention.key_length": 64 }, 2560, 10, 3 * 128],
  ];
  for (const [name, arch, header, cache, layers, values] of cases) {
    const kv = { "general.architecture": arch };
    for (const [k, v] of Object.entries({ ...header, "attention.indexer.key_length": 128 })) kv[`${arch}.${k}`] = v;
    assert.strictEqual(gguf.kvBytesPerToken(gguf.summarize(kv), "f16"), cache + layers * values * 2, name);
  }
});
