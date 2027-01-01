#!/usr/bin/env node
// Looks inside a BUILT apk and fails if its merged manifest is not what the README claims.
//
// Why: the source manifest says allowBackup=false, only INTERNET (+ REQUEST_INSTALL_PACKAGES for self-updates), one launcher activity, a single arcflare://pair
// link. What ships is the MERGED manifest (library manifests, Gradle injections), and nobody could check that before
// there was a build. This runs in CI against the real apk with the SDK's own aapt2.
//
//   node scripts/inspect-apk.js <apk> --debug|--release [--package net.arcflare.app]
//
// The parser and the checks are pure and tested in test/inspect-apk.test.js against a sample of aapt2 output; only
// `main` touches the machine.

"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

// ------------------------------------------------------------------ parser ----

/** The tree `aapt2 dump xmltree` prints: `E: name`, `A: attr(0x...)=value`, `N:` lines, indented by two spaces per level. */
function parseXmlTree(text) {
  const root = { tag: "#root", attrs: {}, children: [] };
  const stack = [{ depth: -1, node: root }];
  for (const raw of String(text).split("\n")) {
    const m = /^(\s*)([EAN]): (.*)$/.exec(raw.replace(/\r$/, ""));
    if (!m) continue;
    const depth = m[1].length / 2;
    const kind = m[2], body = m[3];
    if (kind === "N") continue;
    if (kind === "E") {
      const node = { tag: body.replace(/\s*\(line=\d+\)\s*$/, "").trim(), attrs: {}, children: [] };
      while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
      stack[stack.length - 1].node.children.push(node);
      stack.push({ depth, node });
    } else {
      // attribute of the innermost element opened at depth-1
      while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
      const a = /^([^=(]+?)(?:\(0x[0-9a-fA-F]+\))?=(.*)$/.exec(body);
      if (a) stack[stack.length - 1].node.attrs[shortName(a[1].trim())] = cleanValue(a[2]);
    }
  }
  return root;
}

/** aapt2 prints attribute names with the full namespace (`http://schemas.android.com/apk/res/android:allowBackup`); older tools print `android:allowBackup`. Both become `android:allowBackup`. */
function shortName(n) {
  return n.replace(/^https?:\/\/schemas\.android\.com\/apk\/res\/android:/, "android:");
}

/** `"x" (Raw: "x")` -> x, `(type 0x12)0xffffffff` -> true, `(type 0x12)0x0` -> false, `true` -> true. */
function cleanValue(v) {
  let s = String(v).trim().replace(/\s*\(Raw: .*\)\s*$/, "");
  let m = /^\(type 0x12\)(0x[0-9a-fA-F]+)$/.exec(s);
  if (m) return Number(m[1]) !== 0;
  m = /^\(type 0x[0-9a-fA-F]+\)(0x[0-9a-fA-F]+)$/.exec(s);
  if (m) return Number(m[1]);
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^"[\s\S]*"$/.test(s)) return s.slice(1, -1);
  if (/^-?\d+$/.test(s)) return Number(s);
  return s;
}

const find = (n, tag) => n.children.filter((c) => c.tag === tag);
const attr = (n, name) => (n.attrs[name] !== undefined ? n.attrs[name] : n.attrs["android:" + name]);

/** What the checks need, from the parsed manifest. */
function summarize(tree) {
  const manifest = find(tree, "manifest")[0];
  if (!manifest) throw new Error("no <manifest> in the dump");
  const app = find(manifest, "application")[0] || { tag: "application", attrs: {}, children: [] };
  const sdk = find(manifest, "uses-sdk")[0] || { attrs: {} };
  const components = [];
  for (const tag of ["activity", "activity-alias", "service", "receiver", "provider"]) {
    for (const c of find(app, tag)) {
      const filters = find(c, "intent-filter").map((f) => ({
        actions: find(f, "action").map((x) => attr(x, "name")),
        categories: find(f, "category").map((x) => attr(x, "name")),
        data: find(f, "data").map((x) => ({ scheme: attr(x, "scheme"), host: attr(x, "host"), path: attr(x, "path") || attr(x, "pathPrefix") || attr(x, "pathPattern") })),
      }));
      components.push({ tag, name: attr(c, "name"), exported: attr(c, "exported"), permission: attr(c, "permission"), filters });
    }
  }
  return {
    package: manifest.attrs["package"],
    minSdk: attr(sdk, "minSdkVersion"),
    targetSdk: attr(sdk, "targetSdkVersion"),
    permissions: find(manifest, "uses-permission").concat(find(manifest, "uses-permission-sdk-23")).map((p) => attr(p, "name")),
    declaredPermissions: find(manifest, "permission").map((p) => attr(p, "name")),
    application: {
      allowBackup: attr(app, "allowBackup"), debuggable: attr(app, "debuggable"),
      usesCleartextTraffic: attr(app, "usesCleartextTraffic"),
      networkSecurityConfig: attr(app, "networkSecurityConfig"),
      dataExtractionRules: attr(app, "dataExtractionRules"), fullBackupContent: attr(app, "fullBackupContent"),
      requestLegacyExternalStorage: attr(app, "requestLegacyExternalStorage"),
    },
    components,
  };
}

// ------------------------------------------------------------------ checks ----

// Exported by libraries we ship, with a permission or no way to receive anything harmful: allowed by name.
const KNOWN_EXPORTED = new Set(["androidx.profileinstaller.ProfileInstallReceiver"]);
// ArcFlare Agent only: the assistant (android/README.md, "The phone's assistant"), with the permission each must require.
// The two voice services can be bound only by the system; the recognition service hands requests on to the phone's own
// recognizer and Android's RecognitionService refuses callers without RECORD_AUDIO.
const AGENT_EXPORTED = new Map([
  ["net.arcflare.app.ArcVoiceService", "android.permission.BIND_VOICE_INTERACTION"],
  ["net.arcflare.app.ArcVoiceSessionService", "android.permission.BIND_VOICE_INTERACTION"],
  ["net.arcflare.app.ArcRecognitionService", undefined],
]);

// Google's push library receives the wake-up for a call here; only Google's own service on the phone may send to it.
const PUSH_RECEIVER = { name: "com.google.firebase.iid.FirebaseInstanceIdReceiver", permission: "com.google.android.c2dm.permission.SEND" };

/** Returns a list of { ok, what, detail } rows. Pure. */
function check(s, { mode, pkg = "net.arcflare.app" }) {
  const rows = [];
  const ok = (cond, what, detail) => rows.push({ ok: !!cond, what, detail: detail === undefined ? "" : String(detail) });

  ok(s.package === pkg, "package name", s.package);
  ok(Number(s.minSdk) === 26, "minSdk is 26", s.minSdk);
  ok(Number(s.targetSdk) >= 35, "targetSdk is current (35 or newer)", s.targetSdk);
  ok(s.application.allowBackup === false, "cloud and device backup is off (allowBackup=false)", s.application.allowBackup);
  ok(s.application.dataExtractionRules !== undefined && s.application.fullBackupContent !== undefined,
    "backup rules files are present for both old and new Android", `${s.application.dataExtractionRules} / ${s.application.fullBackupContent}`);
  if (mode === "release") ok(s.application.debuggable !== true, "the release build is NOT debuggable", s.application.debuggable);
  ok(s.application.requestLegacyExternalStorage !== true, "no legacy external storage access", s.application.requestLegacyExternalStorage);
  ok(s.application.networkSecurityConfig !== undefined, "a network security config is set", s.application.networkSecurityConfig);

  // REQUEST_INSTALL_PACKAGES: the app installs its own updates from the hub (AppUpdaterPlugin); Android still
  // confirms each install and refuses any APK not signed with this app's key.
  // FOREGROUND_SERVICE(_MICROPHONE): CallService keeps an answered call's microphone alive when the app leaves the screen.
  // USE_FULL_SCREEN_INTENT: a call from an agent rings over the lock screen (CallPlugin.ring).
  // FOREGROUND_SERVICE_PHONE_CALL to WAKE_LOCK: real calls (LiveCallService, LiveCall, CallActivity).
  // CAMERA: a real call that the person turns into a video call (CallCamera).
  // ACCESS_NETWORK_STATE and c2dm RECEIVE (with WAKE_LOCK): Google's push library, which wakes the closed app for a call.
  const ALLOWED = ["android.permission.INTERNET", "android.permission.REQUEST_INSTALL_PACKAGES", "android.permission.POST_NOTIFICATIONS", "android.permission.RECORD_AUDIO",
    "android.permission.FOREGROUND_SERVICE", "android.permission.FOREGROUND_SERVICE_MICROPHONE", "android.permission.USE_FULL_SCREEN_INTENT",
    "android.permission.FOREGROUND_SERVICE_PHONE_CALL", "android.permission.MANAGE_OWN_CALLS", "android.permission.VIBRATE", "android.permission.MODIFY_AUDIO_SETTINGS",
    "android.permission.WAKE_LOCK", "android.permission.CAMERA", "android.permission.ACCESS_NETWORK_STATE", "com.google.android.c2dm.permission.RECEIVE", `${pkg}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`];
  const extra = s.permissions.filter((p) => !ALLOWED.includes(p));
  ok(s.permissions.includes("android.permission.INTERNET"), "the INTERNET permission is requested", "");
  ok(extra.length === 0, "no other permissions are requested", extra.join(", "));

  // exported components: with targetSdk 31+ a component with an intent filter must say exported explicitly, so
  // "exported" here means exported=true, or a filter with no exported attribute at all (old default).
  const exported = s.components.filter((c) => c.exported === true || (c.exported === undefined && c.filters.length > 0));
  const agentOk = (c) => pkg === "net.arcflare.app.agent" && c.tag === "service" && AGENT_EXPORTED.has(c.name) && c.permission === AGENT_EXPORTED.get(c.name);
  const pushOk = (c) => c.tag === "receiver" && c.name === PUSH_RECEIVER.name && c.permission === PUSH_RECEIVER.permission;
  const unexpected = exported.filter((c) => !pushOk(c) && c.name !== "net.arcflare.app.MainActivity" && !KNOWN_EXPORTED.has(c.name) && !agentOk(c));
  ok(exported.some((c) => c.name === "net.arcflare.app.MainActivity"), "the launcher activity exists and is exported", "");
  ok(unexpected.length === 0, "nothing else is exported", unexpected.map((c) => `${c.tag} ${c.name}`).join(", "));
  const callService = s.components.find((c) => c.tag === "service" && c.name === "net.arcflare.app.CallService");
  ok(callService !== undefined && callService.exported === false, "the call service exists and is not exported", callService ? String(callService.exported) : "missing");
  const providers = s.components.filter((c) => c.tag === "provider" && c.exported === true);
  ok(providers.length === 0, "no content provider is exported", providers.map((c) => c.name).join(", "));
  ok(!s.components.some((c) => /FileProvider/.test(String(c.name))), "no file provider", "");

  const main = s.components.find((c) => c.name === "net.arcflare.app.MainActivity");
  const schemes = new Set();
  for (const c of s.components) for (const f of c.filters) for (const d of f.data) if (d.scheme) schemes.add(String(d.scheme).toLowerCase());
  ok([...schemes].every((x) => x === "arcflare"), "the only link scheme anywhere is arcflare:// (no web links)", [...schemes].join(", "));
  if (main) {
    const links = main.filters.filter((f) => f.data.length);
    ok(links.length === 1 && links[0].data.every((d) => d.scheme === "arcflare" && d.host === "pair" && !d.path),
      "the app opens exactly one link: arcflare://pair", JSON.stringify(links.map((f) => f.data)));
    const launcher = main.filters.some((f) => f.actions.includes("android.intent.action.MAIN") && f.categories.includes("android.intent.category.LAUNCHER"));
    ok(launcher, "it has the launcher entry", "");
  }
  return rows;
}

// -------------------------------------------------------------------- main ----

function findAapt2() {
  const root = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!root) throw new Error("ANDROID_HOME is not set");
  const bt = path.join(root, "build-tools");
  const versions = fs.readdirSync(bt).filter((v) => /^\d/.test(v)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const v of versions.reverse()) {
    const p = path.join(bt, v, process.platform === "win32" ? "aapt2.exe" : "aapt2");
    if (fs.existsSync(p)) return p;
  }
  throw new Error("aapt2 not found under " + bt);
}

function main(argv) {
  const apk = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--package");
  const mode = argv.includes("--release") ? "release" : argv.includes("--debug") ? "debug" : null;
  const pi = argv.indexOf("--package");
  if (!apk || !mode) { console.error("usage: inspect-apk.js <apk> --debug|--release [--package id]"); return 2; }
  const dump = execFileSync(findAapt2(), ["dump", "xmltree", "--file", "AndroidManifest.xml", apk], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const summary = summarize(parseXmlTree(dump));
  const rows = check(summary, { mode, pkg: pi >= 0 ? argv[pi + 1] : undefined });
  let bad = 0;
  console.log(`\n${path.basename(apk)} (${mode})`);
  for (const r of rows) { console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.what}${r.detail ? "  [" + r.detail + "]" : ""}`); if (!r.ok) bad++; }
  console.log(bad ? `\n${bad} check(s) failed: the built app does not match what it claims.` : "\nall manifest checks passed");
  // The manifest is not secret. When something fails, show exactly what was read so a format surprise is visible.
  if (bad) console.log("\n--- raw manifest dump (aapt2 xmltree) ---\n" + dump.split("\n").slice(0, 400).join("\n"));
  return bad ? 1 : 0;
}

module.exports = { parseXmlTree, cleanValue, summarize, check };
if (require.main === module) process.exit(main(process.argv.slice(2)));
