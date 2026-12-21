"use strict";
// The phone page's Markdown (lib/hub/ui/localai.js markdown()) draws model text, which a web page can steer.
// A long heading line must not freeze the page, and closing hashes still come off a heading.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const node = () => ({ children: [], append(...k) { this.children.push(...k); }, setAttribute() {}, addEventListener() {}, replaceChildren(...k) { this.children = k; } });
const win = { document: { createElement: node, createElementNS: node, createTextNode: (t) => ({ text: t }) } };
win.window = win;
vm.createContext(win);
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "lib", "hub", "ui", "localai.js"), "utf8"), win);
const draw = (text) => { const c = node(); win.ArcFlareLocalAI.markdown(c, text); return c.children; };

test("a heading with a long run of spaces is drawn at once", () => {
  const t = Date.now();
  draw("# a" + " ".repeat(3000) + "b");
  assert.ok(Date.now() - t < 500, `took ${Date.now() - t} ms`);
});

test("closing hashes and trailing spaces come off a heading", () => {
  const h = draw("## Title ##  ")[0];
  assert.deepEqual(h.children.map((c) => c.text), ["Title"]);
  assert.deepEqual(draw("# foo#")[0].children.map((c) => c.text), ["foo"]);
});

test("a long line of unclosed ** or __ is drawn at once", () => {
  for (const open of ["**a ", "__a "]) {
    const t = Date.now();
    draw(open.repeat(25000));
    assert.ok(Date.now() - t < 500, `${open} took ${Date.now() - t} ms`);
  }
});

test("bold text is still drawn as bold", () => {
  const strong = (s) => draw(s)[0].children.filter((c) => c.children && c.children.length);
  assert.equal(strong("say **hello there** now").length, 1);
  assert.equal(strong("say __hello there__ now").length, 1);
});
