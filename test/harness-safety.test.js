// Data-loss checks for the harness config writers: what happens to the user's
// own config when ArcFlare edits it, twice, or when it cannot read it.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const harness = require("../lib/harness");

const tmpdir = (n) => fs.mkdtempSync(path.join(os.tmpdir(), "arcflare-" + n + "-"));
const MODEL = { id: "m1", label: "M" };

test("a // or a ,} inside a string value is not treated as a comment or trailing comma", () => {
  const v = harness.parseJsonc('{"a":"x,}","u":"http://a.b/c", // note\n"l":[1,2,],}');
  assert.deepStrictEqual(v, { a: "x,}", u: "http://a.b/c", l: [1, 2] });
});

test("a string ending in an escaped backslash does not swallow the next value", () => {
  const v = harness.parseJsonc('{"p":"C:\\\\dir\\\\","u":"http://a.b/c"}');
  assert.deepStrictEqual(v, { p: "C:\\dir\\", u: "http://a.b/c" });
});

test("opencode keeps a user's string values that look like comments", () => {
  const d = tmpdir("oc-str");
  const f = path.join(d, "opencode.json");
  fs.writeFileSync(f, '{"mcp":{"docs":{"url":"http://example.com/x,}"}}}');
  const oc = Object.create(harness.byId("opencode"));
  oc.configFile = () => f;
  assert.ok(oc.configure({ port: 1, ctx: 8192, model: MODEL }).ok);
  assert.strictEqual(JSON.parse(fs.readFileSync(f, "utf8")).mcp.docs.url, "http://example.com/x,}");
  fs.rmSync(d, { recursive: true, force: true });
});

test("a second run does not keep ArcFlare's own config as the user's backup", () => {
  const d = tmpdir("oc-bak");
  const f = path.join(d, "opencode.json");
  const oc = Object.create(harness.byId("opencode"));
  oc.configFile = () => f;
  oc.configure({ port: 1, ctx: 8192, model: MODEL }); // no config existed before
  oc.configure({ port: 2, ctx: 8192, model: MODEL });
  assert.ok(!fs.existsSync(f + ".arcflare-bak"), "nothing of the user's was there to back up");
  fs.rmSync(d, { recursive: true, force: true });
});

test("the backup keeps the user's original through repeated runs", () => {
  const d = tmpdir("cx-bak");
  const f = path.join(d, "config.toml");
  fs.writeFileSync(f, 'model = "mine"\n');
  const cx = Object.create(harness.byId("codex"));
  cx.configFile = () => f;
  for (const port of [1, 2, 3]) cx.configure({ port, ctx: 8192, model: MODEL });
  assert.strictEqual(fs.readFileSync(f + ".arcflare-bak", "utf8"), 'model = "mine"\n');
  fs.rmSync(d, { recursive: true, force: true });
});
