"use strict";
// A fetched page is steered by whoever wrote it. Stray "<" and unclosed comments must not make htmlToText
// take seconds (100,000 "<" took 4.4 s with /<[^>]*>/, 100,000 chars of "<!--" took 1.5 s).
const test = require("node:test");
const assert = require("node:assert/strict");
const { htmlToText } = require("../lib/mcp/web");

const fast = (fn) => { const t = Date.now(); const r = fn(); const ms = Date.now() - t; assert.ok(ms < 500, `took ${ms} ms`); return r; };

test("a page of stray < signs is read at once", () => {
  fast(() => htmlToText("<p>hi</p>" + "<".repeat(100000)));
});

test("a page of unclosed comments is read at once", () => {
  fast(() => htmlToText("<p>hi</p>" + "<!--".repeat(25000) + "<p>x</p>"));
});

test("text after the last > is kept as it was", () => {
  assert.equal(htmlToText("<p>x</p><!-- c --><p>y</p> tail < z").text, "x\n\ny\n\ntail < z");
  assert.equal(htmlToText("<p>1 &lt; 2</p><p>end <b").text, "1 < 2\n\nend <b");
});

test("tags, comments and code still come out the same", () => {
  const html = "<title>T <i>x</i></title><!-- gone --><h2>Head</h2><p>a<br>b <a href=\"/x\" title=\"1<2\">link</a></p><pre>if (a) {\n  <b>c</b>\n}</pre>";
  const { title, text, links } = htmlToText(html, "https://e.com/");
  assert.equal(title, "T x");
  assert.equal(text, "T x\n\n## Head\n\na\nb link [1]\n\n```\nif (a) {\n  c\n}\n```");
  assert.deepEqual(links, [{ text: "link", url: "https://e.com/x" }]);
});

test("an unclosed comment hides the rest of the page", () => {
  assert.equal(htmlToText("<p>shown</p><!-- never closed <p>hidden</p>").text, "shown");
});

// The patterns above are not the only ones a page can steer: a page is read in a worker that is stopped in time.
test("a page that would take too long to read is cut off and given as plain text", async () => {
  const web = require("../lib/mcp/web");
  const pages = { "https://example.com/slow": "<p>start</p>" + "<title>".repeat(150000), "https://example.com/ok": "<html><body><h2>Hi</h2><p>a &amp; b</p></body></html>" };
  const fetchImpl = async (u) => new Response(pages[u], { status: 200, headers: { "content-type": "text/html" } });
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const t = Date.now();
  const slow = await web.fetchPage("https://example.com/slow", { fetchImpl, lookup, convertMs: 1000 });
  assert.ok(Date.now() - t < 4000, `took ${Date.now() - t} ms`);
  assert.match(slow.text, /^\(This page took too long to read as HTML, so its tags were dropped\.\)/);
  assert.match(slow.text, /start/);
  const ok = await web.fetchPage("https://example.com/ok", { fetchImpl, lookup });
  assert.deepStrictEqual({ title: ok.title, text: ok.text, links: ok.links }, htmlToText(pages["https://example.com/ok"], "https://example.com/ok"));
});

test("an unclosed comment also hides the text after the last >", () => {
  assert.equal(htmlToText("<p>shown</p><!-- note: a > b and more text").text, "shown");
  assert.equal(htmlToText("<p>x</p> text <!-- trailing").text, "x\n\ntext");
  fast(() => htmlToText("<p>hi</p>" + "<!--".repeat(25000) + "<p>x</p>"));
});

test("the plain-text fallback drops scripts, styles and comments, and stays fast", () => {
  const { plainText } = require("../lib/mcp/web");
  const r = plainText("<script>var x=1;</script><style>p{}</style><p>hi &amp; bye</p><!-- note: a > b and more", "Slow");
  assert.equal(r.text, "(Slow, so its tags were dropped.)\n\nhi & bye");
  assert.equal(plainText("<p>a</p><script>never closed <p>b</p>", "X").text, "(X, so its tags were dropped.)\n\na");
  for (const html of ["<script".repeat(200000), "<script>".repeat(100000) + "</style>", "<style>x</style>".repeat(60000), "&#x".repeat(200000), "<!--".repeat(200000)]) {
    fast(() => plainText(html, "X"));
  }
});
