// Tests for `arcflare sandbox` without Docker: the rule, the way out and the
// tools. scripts/e2e-sandbox.js does the same through a real container.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { PassThrough } = require("stream");

const { decide } = require("../lib/sandbox/rule");
const { Policy, siteName, makeTools, runArgs, inputFolder } = require("../lib/sandbox");
const { Mux, WINDOW } = require("../lib/sandbox/mux");
const { createRelay } = require("../lib/sandbox/relay");
const { createBox } = require("../lib/sandbox/box");
const { Agent } = require("../lib/agent/agent");

const PUBLIC = async () => [{ address: "93.184.216.34" }];
const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));

test("inside the sandbox nothing is asked; reaching out is", () => {
  assert.equal(decide({ action: "inside", site: null }), "go");
  assert.equal(decide({ action: "reach", site: "a.com" }), "ask");
  assert.equal(decide({ action: "reach", site: "a.com", allowed: true }), "go");
  assert.equal(decide({ action: "click", site: "a.com", allowed: true }), "ask");
  assert.equal(decide({ action: "click", site: "a.com", link: true }), "go");
  assert.equal(decide({ action: "click", site: "a.com", trusted: true }), "go");
  assert.equal(decide({ action: "click", site: null }), "go");
  assert.equal(decide({ action: "type", site: "a.com" }), "go");
  assert.equal(decide({ action: "type", site: "a.com", submit: true }), "ask");
});

test("a site is a public name, never an address or something local", () => {
  assert.equal(siteName("https://www.Example.com/x"), "example.com");
  for (const bad of ["com", "localhost", "127.0.0.1", "http://[::1]/", "0x7f.1", "2130706433", "nas.local", "a b.com", "", null]) assert.equal(siteName(bad), null, String(bad));
  const p = new Policy({ allow: ["example.com"] });
  assert.ok(p.allows("example.com") && p.allows("cdn.example.com") && p.allows("www.example.com"));
  assert.ok(!p.allows("notexample.com") && !p.allows("example.com.evil.net"));
});

/** A relay whose other end is `policy`, as in the container. */
async function wayOut(policy) {
  const up = new PassThrough(), down = new PassThrough();
  new Mux({ input: up, output: down, onOpen: (t, s) => policy.connect(t, s) });
  const inside = new Mux({ input: down, output: up });
  const relay = createRelay(inside);
  const port = await listen(relay);
  return { port, inside, close: () => { relay.closeAllConnections(); relay.close(); } };
}
const fetchVia = (port, url, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, path: url, method: body ? "POST" : "GET", headers: { Host: new URL(url).host } }, (res) => {
    const parts = [];
    res.on("data", (d) => parts.push(d)).on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(parts) }));
  });
  req.on("error", reject);
  req.end(body);
});

test("only allowed sites are dialled, and what is refused is remembered", async () => {
  const big = Buffer.alloc(5 * WINDOW, "x");
  const site = http.createServer((req, res) => { let n = 0; req.on("data", (d) => { n += d.length; }).on("end", () => (req.method === "POST" ? res.end(String(n)) : res.end(big))); });
  const sitePort = await listen(site);
  const dialled = [];
  const policy = new Policy({ allow: ["example.com"], lookup: PUBLIC, dial: (port, ip) => { dialled.push(`${ip}:${port}`); return net.connect(sitePort, "127.0.0.1"); } });
  const out = await wayOut(policy);
  try {
    const ok = await fetchVia(out.port, "http://example.com/");
    assert.equal(ok.status, 200);
    assert.ok(ok.body.equals(big), "more than the window arrives whole");
    assert.equal((await fetchVia(out.port, "http://example.com/", big)).body.toString(), String(big.length));
    const no = await fetchVia(out.port, "http://other.com/");
    assert.equal(no.status, 403);
    assert.match(no.body.toString(), /allow_site/);
    assert.equal((await fetchVia(out.port, "http://example.com:8080/")).status, 403);
    assert.deepEqual(policy.takeRefused(), ["other.com"]);
    assert.deepEqual([...new Set(dialled)], ["93.184.216.34:80"]);
  } finally { out.close(); site.closeAllConnections(); site.close(); }
});

test("a request goes out under the allowed site's own name, whatever the sandbox writes", async () => {
  const seen = [];
  const site = http.createServer((req, res) => { seen.push([req.headers.host, req.url, req.headers.upgrade]); res.end("hi"); });
  const sitePort = await listen(site);
  const policy = new Policy({ allow: ["example.com"], lookup: PUBLIC, dial: () => net.connect(sitePort, "127.0.0.1") });
  const out = await wayOut(policy);
  // Straight into the pipe, as a hostile program in the container could.
  const raw = async (text) => {
    const s = await out.inside.open({ host: "example.com", port: 80 });
    let got = "";
    s.on("data", (d) => { got += d; });
    s.write(text);
    await new Promise((r) => { s.on("close", r); s.on("end", r); s.on("error", r); });
    s.destroy();
    return got;
  };
  try {
    await raw("GET /a HTTP/1.1\r\nHost: evil.net\r\nUpgrade: websocket\r\nConnection: close, upgrade\r\n\r\n");
    assert.deepEqual(seen, [["example.com", "/a", undefined]]);
    assert.match(await raw("GET http://evil.net/ HTTP/1.1\r\nHost: evil.net\r\nConnection: close\r\n\r\n"), /^HTTP\/1.1 400/);
    await raw("CONNECT evil.net:443 HTTP/1.1\r\nHost: evil.net\r\n\r\n");
    await raw("\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03 not a web request\r\n\r\n");
    assert.equal(seen.length, 1, "nothing else reached the server");
  } finally { out.close(); site.closeAllConnections(); site.close(); }
});

test("an answer that cannot be passed on ends that request only", async () => {
  // Status 99 is read by Node's client and refused by its server.
  const site = net.createServer((s) => { s.on("error", () => {}); s.once("data", () => s.end("HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n")); });
  const sitePort = await listen(site);
  const out = await wayOut(new Policy({ allow: ["example.com"], lookup: PUBLIC, dial: () => net.connect(sitePort, "127.0.0.1") }));
  try {
    await assert.rejects(fetchVia(out.port, "http://example.com/"));
    assert.equal((await fetchVia(out.port, "http://other.com/")).status, 403, "the way out still works");
  } finally { out.close(); site.close(); }
});

test("an allowed name that leads to this network is not dialled", async () => {
  const policy = new Policy({ allow: ["example.com"], lookup: async () => [{ address: "93.184.216.34" }, { address: "192.168.1.1" }], dial: () => assert.fail("dialled") });
  const out = await wayOut(policy);
  try { assert.match((await fetchVia(out.port, "http://example.com/")).body.toString(), /its network/); } finally { out.close(); }
});

test("a sandbox that breaks the pipe's rules is cut off", async () => {
  const input = new PassThrough();
  const mux = new Mux({ input, output: new PassThrough(), onOpen: (_t, s) => s.accept() });
  const head = (type, id, len) => { const b = Buffer.alloc(9); b[0] = type; b.writeUInt32BE(id, 1); b.writeUInt32BE(len, 5); return b; };
  input.write(Buffer.concat([head(1, 7, 2), Buffer.from("{}")]));
  for (let i = 0; i < 40; i++) input.write(Buffer.concat([head(2, 7, 65536), Buffer.alloc(65536)]));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(mux.streams.size, 0, "a sender that ignores the window loses its stream");
  input.write(head(2, 8, 0x7fffffff));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(mux.closed, "a frame too long ends the pipe");
});

/** The tools over a scripted page; `say` answers every question. */
function tools(at, say) {
  const asked = [], calls = [];
  const policy = new Policy();
  const t = makeTools({
    list: [{ name: "bash", description: "", inputSchema: {} }, { name: "_peek", description: "", inputSchema: {} }], policy,
    call: async (name, args) => { calls.push([name, args]); return name === "_peek" ? JSON.stringify(at) : "done"; },
    ask: async (q, d) => { asked.push(q); return say(q, d); },
  });
  return { t, asked, calls, policy };
}

test("commands run unasked; a button on a site is asked about with its own words, and bound to them", async () => {
  const pay = { url: "https://shop.com/cart", label: "Pay now", tag: "button", href: "" };
  let answer = "n";
  const { t, asked, calls } = tools(pay, () => answer);
  assert.deepEqual(t.schemas.map((s) => s.function.name), ["bash", "allow_site"], "the computer's own tools are not offered");
  assert.equal(await t.run("bash", { command: "rm -rf ." }), "done");
  assert.deepEqual(asked, []);
  assert.match(await t.run("browser_click", { target: "3" }), /declined/);
  assert.deepEqual(asked, ['Press "Pay now" on shop.com?']);
  assert.ok(!calls.some(([n]) => n === "browser_click"));
  answer = "y";
  await t.run("browser_click", { target: "3" });
  assert.deepEqual(calls.at(-1)[1].expect, pay, "the click carries what was approved");
  // The box reads "true" as true, so it has to count as sending here too.
  await t.run("browser_type", { target: "3", text: "x", submit: "true" });
  assert.equal(asked.length, 3);
  answer = "a";
  await t.run("browser_click", { target: "3" });
  await t.run("browser_click", { target: "3" });
  assert.equal(asked.length, 4, "no more questions about a trusted site");
});

test("a new site is asked about once, and no means no", async () => {
  let answer = "n";
  const { t, asked, calls, policy } = tools({}, () => answer);
  assert.match(await t.run("browser_open", { url: "https://a.com/x" }), /did not allow/);
  assert.equal(calls.length, 0);
  answer = "y";
  await t.run("browser_open", { url: "https://a.com/x" });
  await t.run("browser_open", { url: "https://docs.a.com/" });
  assert.deepEqual(asked, ["Let the sandbox reach a.com?", "Let the sandbox reach a.com?"]);
  assert.match(await t.run("allow_site", { site: "192.168.1.1" }), /not a public website/);
  assert.deepEqual([...policy.sites], ["a.com"]);
});

test("in the box, a page or control that changed is not used", async () => {
  let now = { url: "http://x/1", label: "Save", tag: "button" };
  const clicks = [];
  const page = () => ({ title: "", url: now.url, text: "", elements: [] });
  const browser = { read: async () => page(), locate: async () => now, click: async (t) => { clicks.push(t); return { clicked: t, page: page() }; }, stop() {} };
  const box = createBox({ cwd: os.tmpdir(), browser });
  const call = (name, args = {}) => box.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }).then((r) => r.result);
  await call("browser_read");
  const seen = JSON.parse((await call("_peek", { target: "1" })).content[0].text);
  now = { ...now, label: "Delete all" };
  assert.match((await call("browser_click", { target: "1", expect: seen })).content[0].text, /control changed/);
  now = { ...now, url: "http://x/2" };
  assert.match((await call("browser_click", { target: "1" })).content[0].text, /page has changed/);
  assert.deepEqual(clicks, []);
  await call("browser_read");
  await call("browser_click", { target: "1" });
  assert.deepEqual(clicks, ["1"]);
});

test("the container gets no network, no rights, and the user's folder only to read", () => {
  const a = runArgs({ tag: "t", name: "n", work: "/w", input: '/my, "files"', uid: "1:1" }).join(" ");
  for (const s of ["--network none", "--cap-drop ALL", "no-new-privileges", "--user 1:1", '"source=/w",target=/work ', '"source=/my, ""files""",target=/input,readonly']) assert.ok(a.includes(s), s);
  assert.equal((a.match(/--mount/g) || []).length, 2);
});

const bubble = require("../lib/sandbox/bubble");
const SPACE = { env: { HOME: "/tmp" }, files: ["sandbox/box.js"], lib: "/l" };

test("without Docker: no network, no rights, nothing of the computer but its programs", { skip: process.platform !== "linux" }, () => {
  const a = bubble.bubbleArgs({ work: "/w", input: "/in", io: "/s", node: "/n", chrome: { dir: "/c", name: "chrome" }, ...SPACE });
  const all = a.join(" ");
  for (const s of ["--unshare-all", "--cap-drop ALL", "--clearenv", "--disable-userns", "--new-session", "--die-with-parent", "--bind /w /work", "--ro-bind /in /input"]) assert.ok(all.includes(s), s);
  assert.deepEqual(a.filter((x) => x === "--bind").length, 1, "only the work folder can be written");
  const shown = a.flatMap((x, i) => (/^--ro-bind/.test(x) ? [a[i + 1]] : [])).filter((p) => !/^\/(usr|bin|sbin|lib|lib64|etc\/[\w./-]+)$/.test(p));
  assert.deepEqual(shown, ["/n", "/l/sandbox/box.js", "/s", "/in", "/c"]);
  assert.ok(!shown.includes("/etc"));
});

test("without Docker: a browser's own folder is shown, one that holds the home folder is not", { skip: process.platform !== "linux" }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-chrome-"));
  const home = process.env.HOME;
  t.after(() => { process.env.HOME = home; fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(dir, "me"));
  for (const f of ["chrome", "resources.pak"]) fs.writeFileSync(path.join(dir, f), "");
  const bin = path.join(dir, "chrome");
  assert.equal(bubble.browserElsewhere(bin).name, "chrome");
  for (const h of [dir, path.join(dir, "me")]) { process.env.HOME = h; assert.equal(bubble.browserElsewhere(bin), null); }
  process.env.HOME = home;
  fs.rmSync(path.join(dir, "resources.pak"));
  assert.equal(bubble.browserElsewhere(bin), null);
});

test("without Docker, for real: tools run, the home folder is not there, and nothing is left running", { skip: process.platform !== "linux" || bubble.problem() || false }, async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "arc-bubble-"));
  const ready = { bubble, work, policy: new Policy({ allow: [] }) };
  const box = await require("../lib/sandbox").open(ready);
  t.after(() => { box.close(); fs.rmSync(work, { recursive: true, force: true }); });
  const out = await box.call("bash", { command: `ls ${os.homedir()}; curl -sS -m 5 https://example.com; echo made > here; (while :; do date > tick; sleep 0.1; done) >/dev/null 2>&1 &` });
  assert.match(out, /No such file/);
  assert.match(out, /403/);
  box.close();
  const at = fs.readFileSync(path.join(work, "tick"), "utf8") + fs.statSync(path.join(work, "tick")).mtimeMs;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(fs.readFileSync(path.join(work, "tick"), "utf8") + fs.statSync(path.join(work, "tick")).mtimeMs, at);
  assert.equal(fs.readFileSync(path.join(work, "here"), "utf8"), "made\n");
});

test("a folder with keys or sign-ins is not shown to the model", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "af-home-"));
  const mk = (...p) => { const d = path.join(home, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const o = { home, own: mk("arc") };
  assert.throws(() => inputFolder(home, o), /home folder/);
  assert.throws(() => inputFolder(path.dirname(home), o), /home folder/);
  for (const bad of [mk(".ssh"), mk(".config", "gh"), mk("work", ".git"), mk("Library", "Keychains"), mk("AppData", "Roaming"), mk("arc", "x"), o.own]) assert.throws(() => inputFolder(bad, o), /keys and sign-ins/, bad);
  const good = mk("work", "sales");
  assert.equal(inputFolder(good, o), fs.realpathSync.native(good));
  if (process.platform !== "win32") {
    fs.symlinkSync(path.join(home, ".ssh"), path.join(home, "work", "innocent"));
    assert.throws(() => inputFolder(path.join(home, "work", "innocent"), o), /keys and sign-ins/, "through a link");
  }
});

test("an agent given its own tools has those and no others", async () => {
  const ran = [];
  const agent = new Agent({ port: 1, model: "m", tools: { schemas: [{ type: "function", function: { name: "bash", parameters: {} } }], run: async (n) => { ran.push(n); return "in the box"; } } });
  assert.deepEqual(agent.toolSchemas.map((t) => t.function.name), ["bash"]);
  assert.equal(await agent.execute("bash", { command: "x" }), "in the box");
  assert.match(await agent.execute("read_file", { path: "/etc/passwd" }), /not available/);
  assert.deepEqual(ran, ["bash"]);
});
