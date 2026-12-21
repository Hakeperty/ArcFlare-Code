"use strict";
// Text from a command, a file or a model edit can hold a long run of spaces followed by a visible character.
// Trimming its end must take linear time (a /\s+$/ regex took seconds on 100,000 spaces).
const test = require("node:test");
const assert = require("node:assert/strict");
const { miniDiff } = require("../lib/agent/run");
const { diagnostics } = require("../lib/mcp/project");

const spaces = " ".repeat(100000) + "x";
const fast = (fn) => { const t = Date.now(); const r = fn(); const ms = Date.now() - t; assert.ok(ms < 500, `took ${ms} ms`); return r; };

test("an edit preview with a long run of spaces is drawn at once", () => {
  fast(() => miniDiff(spaces, spaces + "y"));
});

test("an edit preview still drops trailing blank space", () => {
  assert.equal(miniDiff("a\n\n", "b\n  "), miniDiff("a", "b"));
});

test("build diagnostics with a long line of spaces are read at once", () => {
  fast(() => diagnostics(spaces + "\nerror: boom  \n"));
});

test("build diagnostics still trim the end of each error line", () => {
  assert.deepEqual(diagnostics("error: boom   \n"), diagnostics("error: boom\n"));
});
