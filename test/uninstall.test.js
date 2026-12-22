// Tests for `arcflare uninstall` and `arcflare shop`'s hub loader.
//
// The uninstaller is tested by letting it really delete — in throwaway
// folders — because the property that matters is what it refuses to touch:
// a home directory, a drive root, a folder that is not ArcFlare's, and models
// that other tools share.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const un = require("../lib/uninstall");
const hub = require("../lib/hub");

function fakeHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "af-un-"));
  const home = path.join(root, ".arcflare");
  fs.mkdirSync(path.join(home, "gen", "envs", "kokoro"), { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), "{}");
  fs.writeFileSync(path.join(home, "rc.json"), "{}");
  fs.writeFileSync(path.join(home, "gen", "envs", "kokoro", "big.bin"), Buffer.alloc(4096));
  fs.mkdirSync(path.join(home, "models"));
  fs.writeFileSync(path.join(home, "models", "m.gguf"), Buffer.alloc(1024));
  return { root, home };
}

// ----------------------------------------------------------------- safety ----

test("it will not treat a home directory, a drive root or a stranger's folder as ArcFlare's", () => {
  assert.strictEqual(un.looksLikeArcflareHome(os.homedir()), false);
  assert.strictEqual(un.looksLikeArcflareHome(path.parse(process.cwd()).root), false);
  const stranger = fs.mkdtempSync(path.join(os.tmpdir(), "af-stranger-"));
  fs.writeFileSync(path.join(stranger, "thesis.docx"), "years of work");
  assert.strictEqual(un.looksLikeArcflareHome(stranger), false);
  assert.throws(() => un.execute(un.survey({ home: stranger })), /refusing/);
  assert.ok(fs.existsSync(path.join(stranger, "thesis.docx")), "and nothing was deleted");
});

test("a custom ARCFLARE_HOME is accepted when it holds ArcFlare's own files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-custom-"));
  fs.writeFileSync(path.join(dir, "config.json"), "{}");
  fs.writeFileSync(path.join(dir, "models.ini"), "");
  assert.strictEqual(un.looksLikeArcflareHome(dir), true);
});

// ------------------------------------------------------------------ plan ----

test("the survey lists everything with sizes and changes nothing", () => {
  const { home } = fakeHome();
  const plan = un.survey({ home });
  assert.ok(plan.homeOk);
  assert.ok(plan.remove.some((i) => i.path.endsWith("gen") && i.bytes >= 4096));
  assert.ok(plan.keep.some((k) => k.path.endsWith("models")), "pulled models are kept by default");
  assert.ok(fs.existsSync(path.join(home, "gen")), "a survey deletes nothing");
});

test("models outside ArcFlare's folder are listed, never deleted", () => {
  const { home } = fakeHome();
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), "af-llamacache-"));
  fs.writeFileSync(path.join(shared, "big.gguf"), Buffer.alloc(2048));
  const plan = un.survey({ home, modelRoots: [shared], withModels: true });
  assert.ok(plan.keep.some((k) => k.path === shared && k.bytes === 2048));
  un.execute(plan, { removeCli: false });
  assert.ok(fs.existsSync(path.join(shared, "big.gguf")), "--models never reaches a shared cache");
});

test("harness configs that mention ArcFlare are reported with their backups, not edited", () => {
  const { root, home } = fakeHome();
  const cfgFile = path.join(root, "opencode.json");
  fs.writeFileSync(cfgFile, '{"provider":{"arcflare":{}}}');
  fs.writeFileSync(cfgFile + ".arcflare-bak", "{}");
  const plan = un.survey({ home, harnesses: [{ label: "OpenCode", configFile: () => cfgFile }] });
  assert.deepStrictEqual(plan.configs, [{ label: "OpenCode", file: cfgFile, backup: cfgFile + ".arcflare-bak" }]);
  un.execute(plan, { removeCli: false });
  assert.strictEqual(fs.readFileSync(cfgFile, "utf8"), '{"provider":{"arcflare":{}}}', "left exactly as it was");
});

test("an empty backup is reported as there having been no file before ArcFlare", () => {
  const { root, home } = fakeHome();
  const cfgFile = path.join(root, "opencode.json");
  fs.writeFileSync(cfgFile, '{"provider":{"arcflare":{}}}');
  fs.writeFileSync(cfgFile + ".arcflare-bak", "");
  const plan = un.survey({ home, harnesses: [{ label: "OpenCode", configFile: () => cfgFile }] });
  assert.strictEqual(plan.configs[0].noneBefore, true);
});

// --------------------------------------------------------------- execute ----

test("executing removes ArcFlare's files and keeps pulled models", () => {
  const { home } = fakeHome();
  const failed = un.execute(un.survey({ home }), { removeCli: false });
  assert.deepStrictEqual(failed, []);
  assert.ok(!fs.existsSync(path.join(home, "gen")));
  assert.ok(!fs.existsSync(path.join(home, "rc.json")), "the remote-control key is gone");
  assert.ok(fs.existsSync(path.join(home, "models", "m.gguf")), "the models are not");
});

test("with --models, ArcFlare's own model folder goes too, and the empty home with it", () => {
  const { home } = fakeHome();
  un.execute(un.survey({ home, withModels: true }), { removeCli: false });
  assert.ok(!fs.existsSync(home));
});

// -------------------------------------------------------------------- hub ----

process.env.ARCFLARE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "af-hub-"));

test("the shop falls back to the bundled hub when the site is unreachable", async () => {
  const offline = async () => { throw new TypeError("fetch failed"); };
  const r = await hub.load({ cfg: { hub: "http://127.0.0.1:9" }, fetchImpl: offline, refresh: true });
  assert.strictEqual(r.source, "bundled");
  assert.ok(r.data.models.length > 10);
});

test("a catalogue entry missing a field the shop prints is left out instead of breaking search and show", async () => {
  const good = { slug: "ok", name: "ok", category: "Chat", defaultSize: "1 GB", vram: "~2 GB", tags: [] };
  const body = { models: [good, { slug: "no-name", category: "Chat" }, null, "x"] };
  const r = await hub.load({ cfg: { hub: "http://127.0.0.1:8" }, fetchImpl: async () => new Response(JSON.stringify(body)), refresh: true });
  assert.strictEqual(r.source, "live");
  assert.deepStrictEqual(r.data.models.map((m) => m.slug), ["ok"]);
  assert.deepStrictEqual(hub.search(r.data.models, "chat").map((m) => m.slug), ["ok"]);
  assert.strictEqual(hub.bySlug(r.data.models, "missing"), null);
});

test("fit agrees with the website's thresholds", () => {
  assert.strictEqual(hub.fit({ vram: "~6 GB" }, 8), "fits");     // 6 <= 6.8
  assert.strictEqual(hub.fit({ vram: "~7.5 GB" }, 8), "tight");  // 6.8 < 7.5 <= 8
  assert.strictEqual(hub.fit({ vram: "~16 GB" }, 8), "no");
  assert.strictEqual(hub.fit({ vram: "varies" }, 8), "unknown");
});

test("every model the bundled list says ArcFlare runs has an install command, and generators are ones the CLI has", () => {
  const gen = require("../lib/gen");
  for (const m of JSON.parse(fs.readFileSync(hub.SNAPSHOT, "utf8")).models.filter((x) => x.runnable)) {
    const plan = hub.installPlan(m);
    assert.notStrictEqual(plan.kind, "none", `${m.slug}: ${m.run}`);
    if (plan.kind === "gen") assert.ok(gen.byId(plan.id), `${m.slug}: no generator "${plan.id}"`);
  }
});

test("install plans come only from commands the CLI really has", () => {
  assert.deepStrictEqual(hub.installPlan({ run: "arcflare pull unsloth/Qwen3-8B-GGUF:Q4_K_M", runnable: true }).argv,
    ["pull", "unsloth/Qwen3-8B-GGUF:Q4_K_M"]);
  assert.deepStrictEqual(hub.installPlan({ run: 'arcflare gen tts "Hello" -m kokoro', runnable: true }).argv,
    ["gen", "setup", "kokoro"]);
  assert.deepStrictEqual(hub.installPlan({ slug: "flux.1-schnell", run: 'arcflare gen image "a boat"', runnable: true }).argv,
    ["gen", "setup", "flux.1-schnell"]);
  assert.strictEqual(hub.installPlan({ slug: "flux.1-schnell", run: 'arcflare gen image "a -m b"', runnable: true }).id, "flux.1-schnell",
    "a -m inside the prompt is not the model");
  assert.strictEqual(hub.installPlan({ slug: "other", run: 'arcflare gen video "a -m b" -m wan2.2-ti2v-5b --frames 49', runnable: true }).id, "wan2.2-ti2v-5b");
  assert.strictEqual(hub.installPlan({ run: "arcflare run qwen2.5", runnable: false }).kind, "none",
    "a placeholder command from the early catalogue is not run");
});

test("search ranks name hits first and needs every word", () => {
  const models = [
    { name: "qwen3-coder", slug: "qwen3-coder", author: "Qwen", category: "Code", tags: ["code"], description: "" },
    { name: "devstral", slug: "devstral", author: "Mistral", category: "Code", tags: ["code"], description: "a coder" },
    { name: "kokoro", slug: "kokoro", author: "hexgrad", category: "Audio", tags: ["tts"], description: "" },
  ];
  assert.deepStrictEqual(hub.search(models, "coder").map((m) => m.slug), ["qwen3-coder", "devstral"]);
  assert.deepStrictEqual(hub.search(models, "code mistral").map((m) => m.slug), ["devstral"]);
});

test("run and pull name the command for a model that is in the hub, also without internet", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "af-hint-"));
  const cli = (...a) => require("node:child_process").spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "arcflare.js"), ...a],
    { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", HOME: home, USERPROFILE: home, ARCFLARE_HOME: home, ARCFLARE_HUB: "http://127.0.0.1:9" } }).stderr;
  assert.match(cli("run", "flux.1-schnell"), /in the hub: arcflare gen setup flux\.1-schnell, then arcflare gen image/);
  assert.match(cli("pull", "kokoro"), /in the hub: arcflare gen setup kokoro/);
  assert.match(cli("run", "no-such-model"), /no model matching "no-such-model"\n/);
});
