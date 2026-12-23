"use strict";
// www/native.js run for real in a vm with a fake window: what the shell can ask the bridge for.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function load(extra = {}) {
  const assigned = [];
  const calls = [];
  const plugin = (name) => new Proxy({}, { get: (_, m) => (...a) => { calls.push(name + "." + String(m)); return Promise.resolve({ url: "arcflare://pair?x" }); } });
  const win = { location: { assign: (u) => assigned.push(u) }, Capacitor: { Plugins: { CapacitorHttp: plugin("CapacitorHttp"), App: plugin("App"), CapacitorCookies: plugin("CapacitorCookies") }, registerPlugin: (n) => plugin(n) } };
  Object.assign(win, extra);
  win.window = win;
  vm.createContext(win);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "www", "native.js"), "utf8"), win);
  return { N: win.ArcFlareNative, assigned, calls };
}

test("navigate: only the bundled UI (with the optional via hint); everything else throws and goes nowhere", () => {
  const { N, assigned } = load();
  N.navigate("ui/index.html"); N.navigate("ui/index.html?via=home"); N.navigate("ui/index.html?via=relay");
  assert.deepEqual(assigned, ["ui/index.html", "ui/index.html?via=home", "ui/index.html?via=relay"]);
  for (const bad of ["http://192.168.1.20:8765", "http://192.168.1.20:8765/", "https://localhost/ui/index.html", "https://evil.example/", "//evil.example", "/ui/index.html", "../index.html", "ui/index.html?via=lan", "ui/index.html?via=home&x=1", "ui/index.html#x", "javascript:alert(1)", "data:text/html,x", "ui/index.html\n", "", null, undefined, 5]) {
    assert.throws(() => N.navigate(bad), /refused/, String(bad));
  }
  assert.equal(assigned.length, 3);
});

test("the native bridge surface is small: no NavGuard, no setLan, no generic http, no cookie setter", () => {
  const { N } = load();
  assert.deepEqual(Object.keys(N).sort(), ["appUpdater", "assist", "call", "clearCookies", "getLaunchUrl", "localAI", "nativeHttp", "navigate", "notifier", "onAppUrl", "onForeground", "phoneFiles", "supportsX25519"]);
});

// A build's Capacitor: a plugin record for every name (as the real registerPlugin gives), and isPluginAvailable says
// which names this build really has.
function phoneFilesBuild(has) {
  const seen = [];
  // { ...arg } copies the vm-realm object into this realm, so deepStrictEqual compares prototypes fairly.
  const plugin = new Proxy({}, { get: (_, m) => (arg) => { seen.push([String(m), arg === undefined ? undefined : { ...arg }]); return Promise.resolve({}); } });
  const cap = { registerPlugin: () => plugin, isPluginAvailable: (n) => has.includes(n) };
  const { N } = load({ Capacitor: cap });
  return { P: N.phoneFiles(), seen };
}

test("phoneFiles: null outside the app and in a build without the agent plugin", () => {
  const outside = load({ Capacitor: undefined });
  assert.equal(outside.N.phoneFiles(), null);
  assert.equal(phoneFilesBuild([]).P, null);
  assert.equal(phoneFilesBuild(["LocalAI", "Call"]).P, null);
  // An old WebView without isPluginAvailable: the wrapper fails closed too.
  assert.equal(load({ Capacitor: { registerPlugin: () => ({}) } }).N.phoneFiles(), null);
});

test("phoneFiles: exposes the calls of the plugin and nothing else", () => {
  const { P } = phoneFilesBuild(["PhoneFiles"]);
  assert.deepEqual(Object.keys(P).sort(), ["changes", "copy", "find", "folders", "forget", "forgetChanges", "list", "mkdir", "move", "pickFolder", "read", "readOnly", "remove", "stat", "stopFind", "undo", "write"]);
});

test("phoneFiles: each call passes exactly the arguments the plugin takes", () => {
  const { P, seen } = phoneFilesBuild(["PhoneFiles"]);
  const id = "content://tree/x", id2 = "content://tree/y";
  P.folders(); P.pickFolder(true); P.pickFolder(); P.readOnly(id); P.forget(id); P.list(id, "a/b");
  P.read(id, "notes.txt", 7); P.stat(id, "a"); P.find(id, "", "*.txt", "milk"); P.stopFind(); P.write(id, "a/notes.txt", "hello", "abc");
  P.mkdir(id, "d"); P.move(id, "a", id2, "b"); P.copy(id, "a", id2, "b"); P.remove(id, "a"); P.changes(); P.undo("000000000001"); P.forgetChanges();
  assert.deepEqual(seen, [
    ["folders", undefined],
    ["pickFolder", { write: true }],
    ["pickFolder", { write: false }],
    ["readOnly", { id }],
    ["forget", { id }],
    ["list", { id, path: "a/b" }],
    ["read", { id, path: "notes.txt", start: 7 }],
    ["stat", { id, path: "a" }],
    ["find", { id, path: "", name: "*.txt", text: "milk" }],
    ["stopFind", undefined],
    ["write", { id, path: "a/notes.txt", content: "hello", base: "abc" }],
    ["mkdir", { id, path: "d" }],
    ["move", { id, path: "a", id2, to: "b" }],
    ["copy", { id, path: "a", id2, to: "b" }],
    ["remove", { id, path: "a" }],
    ["changes", undefined],
    ["undo", { change: "000000000001" }],
    ["forgetChanges", undefined],
  ]);
});

test("nativeHttp exposes get and post only (what lanfetch.js wraps), nothing else of CapacitorHttp", () => {
  const { N, calls } = load();
  const h = N.nativeHttp();
  assert.deepEqual(Object.keys(h).sort(), ["get", "post"]);
  h.get({}); h.post({});
  assert.deepEqual(calls, ["CapacitorHttp.get", "CapacitorHttp.post"]);
});

test("outside the app (no Capacitor) the wrappers fail closed", async () => {
  const { N } = load({ Capacitor: undefined });
  assert.throws(() => N.nativeHttp());
  assert.equal(await N.getLaunchUrl(), null);
});

test("only lanfetch.js (and its two callers) mention nativeHttp; nothing else in www calls CapacitorHttp", () => {
  const www = path.join(__dirname, "..", "www");
  const hits = fs.readdirSync(www).filter((f) => f.endsWith(".js")).filter((f) => /CapacitorHttp|nativeHttp/.test(fs.readFileSync(path.join(www, f), "utf8").replace(/\/\/.*$/gm, "")));
  assert.deepEqual(hits.sort(), ["native.js", "relay-boot.js", "shell.js"]);
});

test("appUpdater exposes the update calls and nothing else, and is null outside the app", () => {
  const { N, calls } = load();
  const u = N.appUpdater();
  assert.deepEqual(Object.keys(u).sort(), ["abort", "autoCheck", "begin", "checkOnline", "commit", "downloadOnline", "info", "later", "openInstallSettings", "setAuto", "write"]);
  u.checkOnline("https://evil.example/x.json"); u.downloadOnline("https://evil.example/x.apk");
  assert.deepEqual(calls.slice(-2), ["AppUpdater.checkOnline", "AppUpdater.downloadOnline"]);
  const saved = global.window && global.window.Capacitor;
  if (global.window) {
    delete global.window.Capacitor;
    assert.equal(N.appUpdater(), null);
    global.window.Capacitor = saved;
  }
});

test("assist: null outside the app and in a build without the agent plugin; true once when the gesture started the app", async () => {
  assert.equal(load({ Capacitor: undefined }).N.assist(), null);
  const none = load({ Capacitor: { registerPlugin: () => ({}), isPluginAvailable: () => false } });
  assert.equal(none.N.assist(), null);
  const mk = (r) => load({ Capacitor: { isPluginAvailable: (n) => n === "Assist", registerPlugin: () => ({ consume: async () => r, addListener: () => Promise.resolve({ remove() {} }) }) } }).N.assist();
  assert.equal(await mk({ assist: true }).consume(), true);
  assert.equal(await mk({ assist: false }).consume(), false);
  assert.equal(await mk(undefined).consume(), false);
  assert.deepEqual(Object.keys(mk({ assist: true })).sort(), ["consume", "on"]);
});

test("notifier().screenshots: sends only a boolean to the app; anything else only reads the switch", async () => {
  const seen = [];
  const plugin = new Proxy({}, { get: (_, m) => (arg) => { seen.push([String(m), { ...arg }]); return Promise.resolve({ allow: true }); } });
  const { N } = load({ Capacitor: { registerPlugin: () => plugin } });
  const n = N.notifier();
  await n.screenshots(false); await n.screenshots(true); await n.screenshots(); await n.screenshots("false"); await n.screenshots(0);
  assert.deepEqual(seen, [["screenshots", { allow: false }], ["screenshots", { allow: true }], ["screenshots", {}], ["screenshots", {}], ["screenshots", {}]]);
  assert.equal(load({ Capacitor: undefined }).N.notifier(), null);
});
