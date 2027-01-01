"use strict";
// The "Update ArcFlare" screen of the real shell.js (see shell-harness.js): the app updates itself from arcflare.net
// with no pairing, no sign-in and no computer. The native side (AppUpdaterPlugin) is faked; OnlineUpdate.java has its
// own test (onlineupdate.test.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeShell, key, link, pairedRecord } = require("./shell-harness.js");

/** A fake AppUpdater: installed 100, arcflare.net offers `offer`. Records every call. */
function fakeUpdater({ installed = 100, offer = { versionCode: 200, versionName: "1.0.200", size: 3 * 1048576 }, canInstall = true, check, download, commit, auto } = {}) {
  const calls = [];
  const u = {
    calls,
    canInstall,
    info: async () => { calls.push("info"); return { versionCode: installed, versionName: "1.0." + installed, auto: u.auto !== false, canInstall: u.canInstall }; },
    checkOnline: async (...a) => { calls.push("checkOnline"); assert.equal(a.length <= 1 && !a[0], true, "the page passes no address"); if (check) return check(); return offer; },
    downloadOnline: async () => { calls.push("downloadOnline"); if (download) return download(); },
    commit: async () => { calls.push("commit"); return commit ? commit() : { status: "installed" }; },
    // What the native side tells: { on, versionCode, ... } (AppUpdaterPlugin.autoCheck); it looks at most once a day.
    autoCheck: async () => { calls.push("autoCheck"); if (auto instanceof Error) throw auto; return auto || { on: true }; },
    setAuto: async (o) => { calls.push("setAuto " + o.on); u.auto = o.on; },
    later: async () => { calls.push("later"); },
    abort: async () => { calls.push("abort"); },
    openInstallSettings: async () => { calls.push("openInstallSettings"); },
  };
  return u;
}

async function onUpdateScreen(opts) {
  const s = makeShell(opts);
  await s.start();
  assert.equal(s.visible(), "v-pair");
  assert.equal(s.els["pair-update"].hidden, false);
  s.els["pair-update"].click(); await s.tick();
  assert.equal(s.visible(), "v-update");
  return s;
}

test("outside the app (no updater) the Update the app buttons stay hidden", async () => {
  const s = makeShell();
  await s.start();
  assert.equal(s.visible(), "v-pair");
  assert.equal(s.els["pair-update"].hidden, true);
  assert.equal(s.els["st-update"].hidden, true);
});

test("unpaired: check, then install a newer version from arcflare.net", async () => {
  const u = fakeUpdater();
  const s = await onUpdateScreen({ updater: u });
  s.els["upd-go"].click(); await s.tick();
  assert.match(s.text("upd-text"), /^Version 1\.0\.200 is ready \(3\.0 MB\)\. You have 1\.0\.100\. The app closes while Android installs it: open it again after\.$/);
  assert.equal(s.text("upd-go"), "Install update");
  assert.deepEqual(u.calls, ["autoCheck", "info", "info", "checkOnline"], "nothing is downloaded before the person asks");
  s.els["upd-go"].click(); await s.tick();
  assert.deepEqual(u.calls.slice(4), ["info", "downloadOnline", "commit"]);
  assert.equal(s.text("upd-text"), "Installed.");
  assert.equal(s.els["upd-error"].hidden, true);
});

test("the same or an older version on arcflare.net is not offered", async () => {
  for (const code of [100, 99]) {
    const u = fakeUpdater({ offer: { versionCode: code, versionName: "x", size: 5000 } });
    const s = await onUpdateScreen({ updater: u });
    s.els["upd-go"].click(); await s.tick();
    assert.equal(s.text("upd-text"), "You have the newest version (1.0.100).");
    assert.equal(s.text("upd-go"), "Check again");
    assert.ok(!u.calls.includes("downloadOnline"));
  }
});

test("arcflare.net unreachable: the error is shown and Check can be tried again", async () => {
  const u = fakeUpdater({ check: async () => { throw new Error("could not reach arcflare.net: timeout"); } });
  const s = await onUpdateScreen({ updater: u });
  s.els["upd-go"].click(); await s.tick();
  assert.equal(s.text("upd-error"), "could not reach arcflare.net: timeout");
  assert.equal(s.els["upd-error"].hidden, false);
  assert.equal(s.text("upd-go"), "Check for an update");
  assert.equal(s.els["upd-go"].disabled, false);
});

test("a failed download or a refused install abandons the session and offers Install again", async () => {
  for (const [what, opts] of [["download", { download: async () => { throw new Error("download failed: HTTP 404"); } }], ["install", { commit: async () => ({ status: "failed", message: "signatures do not match" }) }]]) {
    const u = fakeUpdater(opts);
    const s = await onUpdateScreen({ updater: u });
    s.els["upd-go"].click(); await s.tick();
    s.els["upd-go"].click(); await s.tick();
    assert.equal(u.calls.at(-1), "abort", what);
    assert.match(s.text("upd-error"), what === "download" ? /HTTP 404/ : /not installed: signatures do not match/);
    assert.equal(s.text("upd-go"), "Install update");
  }
});

test("Cancel in Android's question is said in plain words, with Android's reason and another way", async () => {
  const u = fakeUpdater({ commit: async () => ({ status: "failed", message: "INSTALL_FAILED_ABORTED: User rejected permissions" }) });
  const s = await onUpdateScreen({ updater: u });
  s.els["upd-go"].click(); await s.tick();
  s.els["upd-go"].click(); await s.tick();
  assert.match(s.text("upd-error"), /^Nothing was installed: Android says it was cancelled.*arcflare\.net\/android.*User rejected permissions/);
  assert.equal(s.text("upd-go"), "Install update");
});

test("installs not allowed yet: the button opens Android's setting first, then installs", async () => {
  const u = fakeUpdater({ canInstall: false });
  const s = await onUpdateScreen({ updater: u });
  s.els["upd-go"].click(); await s.tick();
  assert.match(s.text("upd-text"), /First allow ArcFlare to install apps/);
  assert.equal(s.text("upd-go"), "Allow installs");
  s.els["upd-go"].click(); await s.tick();
  assert.equal(u.calls.at(-1), "openInstallSettings");
  assert.ok(!u.calls.includes("downloadOnline"));
  assert.doesNotMatch(s.text("upd-text"), /First allow/, "said once, not after the setting was opened");
  assert.match(s.text("upd-text"), /The app closes/);
  u.canInstall = true;
  s.els["upd-go"].click(); await s.tick();
  assert.deepEqual(u.calls.slice(-2), ["downloadOnline", "commit"]);
});

test("paired but the computer is off: Update the app is on the status screen, and Back returns there", async () => {
  const u = fakeUpdater();
  const s = makeShell({ store: pairedRecord(key(3)), behave: () => "TIMEOUT", updater: u });
  await s.start();
  await s.advance(60_000);
  assert.equal(s.visible(), "v-status");
  assert.equal(s.els["st-update"].hidden, false);
  s.els["st-update"].click(); await s.tick();
  assert.equal(s.visible(), "v-update");
  s.els["upd-back"].click(); await s.tick();
  assert.equal(s.visible(), "v-status");
});

test("a second tap while one step runs does nothing", async () => {
  let release;
  const u = fakeUpdater({ check: () => new Promise((r) => { release = () => r({ versionCode: 200, versionName: "1.0.200", size: 5000 }); }) });
  const s = await onUpdateScreen({ updater: u });
  s.els["upd-go"].click(); await s.tick();
  s.els["upd-go"].forceClick(); s.els["upd-back"].forceClick(); await s.tick();
  assert.equal(u.calls.filter((c) => c === "checkOnline").length, 1);
  assert.equal(s.visible(), "v-update", "Back waits for the step to finish");
  release(); await s.tick();
  assert.equal(s.text("upd-go"), "Install update");
});

const NEWER = { on: true, versionCode: 200, versionName: "1.0.200", size: 3 * 1048576 };

test("a newer version is told in one line; Update opens the screen and checks, and nothing is downloaded before Install", async () => {
  const u = fakeUpdater({ auto: NEWER });
  const s = makeShell({ updater: u });
  await s.start();
  assert.equal(s.els["upd-notice"].hidden, false);
  assert.equal(s.text("upd-notice-text"), "Version 1.0.200 of this app is ready (3.0 MB).");
  assert.equal(s.visible(), "v-pair", "the screen itself stays");
  s.els["upd-open"].click(); await s.tick();
  assert.equal(s.visible(), "v-update");
  assert.equal(s.els["upd-notice"].hidden, true);
  assert.equal(s.text("upd-go"), "Install update");
  assert.ok(!u.calls.includes("downloadOnline"));
  s.els["upd-back"].click(); await s.tick();
  assert.equal(s.visible(), "v-pair");
});

test("Later hides the notice and remembers it", async () => {
  const u = fakeUpdater({ auto: NEWER });
  const s = makeShell({ updater: u });
  await s.start();
  s.els["upd-later"].click(); await s.tick();
  assert.equal(s.els["upd-notice"].hidden, true);
  assert.equal(u.calls.at(-1), "later");
});

test("no newer version, switched off, offline, or an app shell without the call: nothing is said", async () => {
  for (const auto of [{ on: true }, { ...NEWER, on: false }, new Error("offline"), null]) {
    const u = fakeUpdater({ auto });
    if (auto === null) u.autoCheck = undefined;
    const s = makeShell({ updater: u });
    await s.start();
    assert.equal(s.els["upd-notice"].hidden, true, String(auto));
    assert.equal(s.els["upd-error"].hidden, true);
  }
});

test("the notice is not shown over a pairing, and goes when one starts", async () => {
  const s = makeShell({ updater: fakeUpdater({ auto: NEWER }) });
  await s.start();
  assert.equal(s.els["upd-notice"].hidden, false);
  await s.deepLink(link({ hk: key(5) }));
  assert.equal(s.visible(), "v-confirm");
  assert.equal(s.els["upd-notice"].hidden, true);
});

test("the switch shows how it is set and stores a change", async () => {
  const u = fakeUpdater();
  u.auto = false;
  const s = await onUpdateScreen({ updater: u });
  assert.equal(s.els["upd-auto"].checked, false);
  s.els["upd-auto"].checked = true; s.els["upd-auto"].fire("change"); await s.tick();
  assert.equal(u.calls.at(-1), "setAuto true");
});

// ---- the panel in the bundled UI (signed in, or the AI on the phone): appupdate.js on its own
async function panel(u) {
  const { ctx } = makeShell({ updater: u });
  const el = () => { const l = {}; return { hidden: true, textContent: "", disabled: false, dataset: {}, addEventListener: (t, f) => { l[t] = f; }, click() { if (!this.disabled) return l.click(); } }; };
  const e = { box: el(), text: el(), go: el(), error: el(), back: el(), more: el(), auto: el() };
  const p = ctx.ArcFlareAppUpdate.panel(ctx.ArcFlareNative.appUpdater(), e);
  const tick = () => new Promise((r) => setTimeout(r, 10));
  return { e, p, tick, hub: ctx.ArcFlareAppUpdate.hubOffers };
}

test("bundled UI: the notice opens into check and install; Update the app is there without a notice too", async () => {
  const u = fakeUpdater({ auto: NEWER });
  const { e, p, tick } = await panel(u);
  await p.check();
  assert.deepEqual([e.box.hidden, e.text.textContent, e.go.textContent, e.back.textContent, e.more.hidden], [false, "Version 1.0.200 of this app is ready (3.0 MB).", "Update", "Later", true]);
  e.go.click(); await tick();
  assert.equal(e.go.textContent, "Install update");
  assert.equal(e.more.hidden, false, "the switch is there once it is open");
  assert.ok(!u.calls.includes("downloadOnline"));
  e.go.click(); await tick();
  assert.equal(e.text.textContent, "Installed.");
  e.back.click();
  assert.equal(e.box.hidden, true);
  assert.ok(!u.calls.includes("later"), "Close is not Later");
  const same = await panel(fakeUpdater({ offer: { versionCode: 100, versionName: "1.0.100", size: 5000 } }));
  await same.p.check();
  assert.equal(same.e.box.hidden, true);
  await same.p.open();
  assert.equal(same.e.text.textContent, "You have the newest version (1.0.100).");
});

test("bundled UI: a computer that offers the same or a newer version comes first; the site's older one is not offered", async () => {
  for (const [code, shown] of [[200, false], [300, false], [150, true], [0, true]]) {
    const u = fakeUpdater({ auto: NEWER });
    const { e, p, hub } = await panel(u);
    await p.check();
    hub(code);
    assert.equal(e.box.hidden, !shown, "hub " + code);
    await p.open();
    assert.equal(e.go.textContent, shown ? "Install update" : "Check again");
    if (!shown) assert.match(e.text.textContent, /App update under Devices/);
  }
});

test("bundled UI: a wrong checksum is shown, abandoned, and can be tried again", async () => {
  const u = fakeUpdater({ commit: async () => { throw new Error("checksum mismatch: the download is not the announced update"); } });
  const { e, p, tick } = await panel(u);
  await p.open();
  e.go.click(); await tick();
  assert.match(e.error.textContent, /checksum mismatch/);
  assert.equal(u.calls.at(-1), "abort");
  assert.equal(e.go.textContent, "Install update");
});
