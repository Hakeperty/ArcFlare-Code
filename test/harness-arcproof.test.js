// What a harness's agent hears of ArcProof for one session: Hermes Agent through its own variable, the others a note.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const harness = require("../lib/harness");

const RULE = "## ArcProof first\n\nWrite new programs in ArcProof.";
const none = () => false;

test("without the compiler a harness hears nothing, and nothing is printed", () => {
  for (const h of harness.ALL) assert.deepStrictEqual(harness.arcproof(h, "", { ownPrompt: none }), { env: {}, note: "" });
});

test("Hermes Agent gets the rule for this session only, unless it has a system prompt of the user's", () => {
  const h = harness.byId("hermes");
  const saved = process.env.HERMES_EPHEMERAL_SYSTEM_PROMPT;
  delete process.env.HERMES_EPHEMERAL_SYSTEM_PROMPT;
  try {
    const got = harness.arcproof(h, RULE, { ownPrompt: none });
    assert.deepStrictEqual(got.env, { HERMES_EPHEMERAL_SYSTEM_PROMPT: RULE });
    assert.match(got.note, /ArcProof in this session/);
    // A personality or agent.system_prompt of the user's is never replaced.
    const own = harness.arcproof(h, RULE, { ownPrompt: () => true });
    assert.deepStrictEqual(own.env, {});
    assert.match(own.note, /keeps your own system prompt/);
    process.env.HERMES_EPHEMERAL_SYSTEM_PROMPT = "mine";
    assert.deepStrictEqual(harness.arcproof(h, RULE, { ownPrompt: none }).env, {});
  } finally {
    if (saved === undefined) delete process.env.HERMES_EPHEMERAL_SYSTEM_PROMPT; else process.env.HERMES_EPHEMERAL_SYSTEM_PROMPT = saved;
  }
});

test("harnesses without a tried way for one session get a note, and no file or setting is written", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-harness-ap-"));
  try {
    for (const id of ["opencode", "codex", "hermes-desktop", "dsh", "codewhale", "deepcode"]) {
      const got = harness.arcproof(harness.byId(id), RULE, { ownPrompt: none, guide: "/g/guide.md" });
      assert.deepStrictEqual(got.env, {}, id);
      assert.match(got.note, /was not told about ArcProof[\s\S]*\/g\/guide\.md/, id);
    }
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  // ArcFlare's own chat and agent are told by ArcFlare itself.
  assert.deepStrictEqual(harness.arcproof(harness.byId("agent"), RULE), { env: {}, note: "" });
});

test("the Hermes check reads its settings with `hermes config get`, and an answer it cannot read counts as the user's own", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-hermes-"));
  const bin = path.join(dir, process.platform === "win32" ? "hermes.cmd" : "hermes");
  const fake = (body) => fs.writeFileSync(bin, process.platform === "win32" ? `@echo off\r\n${body.win}\r\n` : `#!/bin/sh\n${body.sh}\n`, { mode: 0o755 });
  const saved = process.env.HERMES_EPHEMERAL_SYSTEM_PROMPT;
  delete process.env.HERMES_EPHEMERAL_SYSTEM_PROMPT;
  try {
    fake({ sh: 'echo "Config key not set: $3" >&2; exit 1', win: "echo Config key not set: %3\r\nexit /b 1" });
    assert.ok(harness.arcproof(harness.byId("hermes"), RULE, { bin }).env.HERMES_EPHEMERAL_SYSTEM_PROMPT);
    fake({ sh: 'if [ "$3" = display.personality ]; then echo pirate; fi', win: "if \"%3\"==\"display.personality\" echo pirate" });
    assert.deepStrictEqual(harness.arcproof(harness.byId("hermes"), RULE, { bin }).env, {});
    fake({ sh: "exit 2", win: "exit /b 2" });
    assert.deepStrictEqual(harness.arcproof(harness.byId("hermes"), RULE, { bin }).env, {});
  } finally {
    if (saved !== undefined) process.env.HERMES_EPHEMERAL_SYSTEM_PROMPT = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
