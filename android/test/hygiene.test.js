"use strict";
// Storage hygiene (real scans of the shell sources) and "native source lint": greps over files nobody can compile here.
// A grep cannot catch an inverted condition; the navigation RULE itself is tested by running it (navpolicy.test.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const www = path.join(root, "www");
const native = path.join(root, "android", "app", "src", "main");
const read = (p) => fs.readFileSync(p, "utf8");
const shellFiles = fs.readdirSync(www).filter((f) => f.endsWith(".js") || f.endsWith(".html") || f.endsWith(".css")).map((f) => path.join(www, f));
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/.*$/gm, "$1");

test("the shell has sources to scan", () => assert.ok(shellFiles.length >= 10));

test("shell sources never use localStorage/sessionStorage (except .clear() when wiping)", () => {
  for (const f of shellFiles) {
    const code = strip(read(f));
    for (const m of code.matchAll(/\b(localStorage|sessionStorage)\b(?!\s*\.\s*clear\s*\(\s*\))/g)) assert.fail(`${path.basename(f)} uses ${m[0]}`);
  }
});

test("shell sources contain no console.* calls, no document.cookie, no history/URL writes of data", () => {
  for (const f of shellFiles) {
    const code = strip(read(f));
    assert.doesNotMatch(code, /\bconsole\s*\./, `${path.basename(f)} calls console`);
    assert.doesNotMatch(code, /document\s*\.\s*cookie/, `${path.basename(f)} touches document.cookie`);
    assert.doesNotMatch(code, /history\s*\.\s*(push|replace)State/, `${path.basename(f)} writes history`);
    assert.doesNotMatch(code, /location\s*\.\s*(hash|search)\s*=/, `${path.basename(f)} writes the URL`);
    assert.doesNotMatch(code, /\balert\s*\(|\bprompt\s*\(/, `${path.basename(f)} uses a dialog`);
  }
});

test("shell sources navigate only to the bundled UI (shell.js calls Native.navigate with two literal paths; nothing else navigates)", () => {
  const code = strip(read(path.join(www, "shell.js")));
  const navs = [...code.matchAll(/Native\.navigate\(([^)]*)\)/g)].map((m) => m[1].trim());
  assert.deepEqual(navs.sort(), ['"ui/index.html?via=home"', '"ui/index.html?via=relay"']);
  for (const f of shellFiles) {
    const c = strip(read(f));
    assert.doesNotMatch(c, /window\.open|location\.href\s*=|location\.replace\(|NavGuard|setLan|navigate\(\s*rec\./, path.basename(f));
  }
  // location.assign appears exactly once in the whole shell: inside Native.navigate (behaviour covered in native.test.js)
  const assigns = shellFiles.flatMap((f) => [...strip(read(f)).matchAll(/location\.assign\(/g)].map(() => path.basename(f)));
  assert.deepEqual(assigns, ["native.js"]);
});

test("no inline script or style in shell pages (CSP forbids them)", () => {
  for (const f of [path.join(www, "index.html")]) {
    const html = read(f);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
    assert.doesNotMatch(html, /\sstyle\s*=/i);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "inline event handler");
  }
});

test("CSP meta is present on the shell and equals the specified policy", () => {
  const want = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' https:; base-uri 'none'; form-action 'none'";
  assert.ok(read(path.join(www, "index.html")).includes(`content="${want}"`));
  assert.equal(require("../scripts/sync-ui.js").CSP, want);
});

test("the pairing secret is only handled by link.js (validation, canonical link) and connector.js (handing it to pair())", () => {
  for (const f of shellFiles.filter((f) => f.endsWith(".js"))) {
    const code = strip(read(f));
    const uses = [...code.matchAll(/\.secret\b|\bps\b\s*[=:]|\bsas\b/gi)].length;
    const base = path.basename(f);
    if (["link.js", "connector.js"].includes(base)) continue;
    if (base === "shell.js") { assert.doesNotMatch(code, /\.secret\b/, "shell.js never reads the secret"); continue; }
    assert.equal(uses, 0, base + " touches the pairing secret or SAS");
  }
  const store = strip(read(path.join(www, "store.js")));
  assert.doesNotMatch(store, /\bsecret\b|\.ps\b|\bsas\b/i);
  // the device record the shell stores is built from fixed fields only (store.save)
  assert.match(store, /v: device\.v, relay: bases\.relay/);
});

test("the copied tunnel client (key owner) does not use Web Storage or console", () => {
  const f = path.join(www, "ui", "tunnel-client.js");
  assert.ok(fs.existsSync(f), "run scripts/sync-ui.js first");
  const code = strip(read(f));
  assert.doesNotMatch(code, /localStorage|sessionStorage|indexedDB|document\.cookie|console\./);
  assert.match(code, /generateKey\(\{ name: "X25519" \}, false,/, "device key must be generated non-extractable");
});

test("bundled UI page: CSP meta, and transport scripts run BEFORE app.js", () => {
  const html = read(path.join(www, "ui", "index.html"));
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  const order = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  // localai.js, phoneagent.js and phonearcs.js only define window.ArcFlareLocalAI, window.ArcFlarePhoneAgent and window.ArcFlarePhoneArcs; they touch nothing until app.js mounts them; appupdate.js likewise.
  assert.deepEqual(order, ["localai.js", "phoneagent.js", "phonearcs.js", "tunnel-client.js", "../vendor/capacitor.js", "../link.js", "../mode.js", "../native.js", "../lanfetch.js", "../store.js", "../connector.js", "../transport.js", "../relay-boot.js", "../appupdate.js", "app.js", "../relay-chip.js"]);
});

// ---------------------------------------------------------------- native lint

test("manifest: allowBackup=false, rules files, networkSecurityConfig, no debuggable, one exported component", () => {
  const m = read(path.join(native, "AndroidManifest.xml"));
  assert.match(m, /android:allowBackup="false"/);
  assert.match(m, /android:dataExtractionRules="@xml\/data_extraction_rules"/);
  assert.match(m, /android:fullBackupContent="@xml\/backup_rules"/);
  assert.match(m, /android:networkSecurityConfig="@xml\/network_security_config"/);
  assert.doesNotMatch(m, /android:debuggable/);
  assert.doesNotMatch(m, /<provider|<receiver/);
  // CallService, not exported, microphone type only (keeps an answered call's microphone alive), and the two of real
  // calls: LiveCallService, and CallPush, which Google's library starts inside the app. None exported.
  const services = [...m.matchAll(/<service\b([^>]*)>/g)].map((x) => x[1]);
  assert.equal(services.length, 3);
  assert.match(services[1], /android:name="\.LiveCallService"\s+android:exported="false"\s+android:foregroundServiceType="phoneCall\|microphone"/);
  assert.match(services[2], /android:name="\.CallPush"\s+android:exported="false"/);
  assert.match(m, /android:name="firebase_messaging_auto_init_enabled" android:value="false"/, "Google is not contacted until calls are switched on");
  assert.match(services[0], /android:name="\.CallService"/);
  assert.match(services[0], /android:exported="false"/);
  assert.match(services[0], /android:foregroundServiceType="microphone"/);
  assert.equal([...m.matchAll(/android:exported="true"/g)].length, 1);
  const activities = [...m.matchAll(/<activity\b([^>]*)>/g)].map((x) => x[1]);
  assert.equal(activities.length, 2);
  assert.match(activities[1], /android:name="\.CallActivity"[\s\S]*android:exported="false"/);
  assert.match(m, /android:exported="true"[\s\S]*<\/activity>/);
  // intent filter: arcflare://pair only, never https app links
  assert.match(m, /<data android:scheme="arcflare" android:host="pair" \/>/);
  assert.doesNotMatch(m, /android:autoVerify|android:scheme="https?"/);
  // INTERNET, REQUEST_INSTALL_PACKAGES (AppUpdaterPlugin), POST_NOTIFICATIONS (NotifierPlugin), RECORD_AUDIO (CallPlugin),
  // FOREGROUND_SERVICE and FOREGROUND_SERVICE_MICROPHONE (CallService), USE_FULL_SCREEN_INTENT (ringing over the lock
  // screen). Real calls (LiveCallService, LiveCall): FOREGROUND_SERVICE_PHONE_CALL with MANAGE_OWN_CALLS, VIBRATE,
  // MODIFY_AUDIO_SETTINGS (earpiece and loudspeaker), WAKE_LOCK (screen off at the ear), CAMERA (CallCamera). Nothing else.
  assert.deepEqual([...m.matchAll(/<uses-permission android:name="([^"]+)"/g)].map((x) => x[1]).sort(),
    ["android.permission.CAMERA", "android.permission.FOREGROUND_SERVICE", "android.permission.FOREGROUND_SERVICE_MICROPHONE", "android.permission.FOREGROUND_SERVICE_PHONE_CALL", "android.permission.INTERNET",
      "android.permission.MANAGE_OWN_CALLS", "android.permission.MODIFY_AUDIO_SETTINGS",
      "android.permission.POST_NOTIFICATIONS", "android.permission.RECORD_AUDIO", "android.permission.REQUEST_INSTALL_PACKAGES",
      "android.permission.USE_FULL_SCREEN_INTENT", "android.permission.VIBRATE", "android.permission.WAKE_LOCK"]);
});

test("backup rule files exclude every domain", () => {
  const de = read(path.join(native, "res", "xml", "data_extraction_rules.xml"));
  const bk = read(path.join(native, "res", "xml", "backup_rules.xml"));
  for (const d of ["root", "file", "database", "sharedpref", "external"]) {
    assert.equal([...de.matchAll(new RegExp(`<exclude domain="${d}"`, "g"))].length, 2, d + " (cloud + transfer)");
    assert.match(bk, new RegExp(`<exclude domain="${d}"`));
  }
  assert.doesNotMatch(de + bk, /<include/);
});

test("capacitor config: debugging off, logging off, no navigation allow-list, no http/cookie patching, WebView >= 133 with an error page", () => {
  const c = JSON.parse(read(path.join(root, "capacitor.config.json")));
  assert.equal(c.android.webContentsDebuggingEnabled, false);
  assert.equal(c.android.allowMixedContent, false);
  assert.equal(c.android.minWebViewVersion, 133, "Capacitor 8 key android.minWebViewVersion (X25519 needs Chromium 133)");
  assert.equal(c.loggingBehavior, "none");
  assert.equal(c.server.androidScheme, "https");
  assert.equal(c.server.allowNavigation, undefined);
  assert.equal(c.server.url, undefined);
  assert.equal(c.plugins.CapacitorHttp.enabled, false);
  assert.equal(c.plugins.CapacitorCookies.enabled, false);
  // Without server.errorPath Capacitor only LOGS that the WebView is too old and loads the app anyway.
  assert.equal(c.server.errorPath, "webview-error.html");
  const err = read(path.join(www, c.server.errorPath));
  assert.doesNotMatch(err, /<script/i);
  assert.match(err, /Content-Security-Policy/);
  assert.match(err, /133/);
});

test("gradle: minSdk 26, release not debuggable, signing only from environment", () => {
  assert.match(read(path.join(root, "android", "variables.gradle")), /minSdkVersion = 26/);
  const g = read(path.join(root, "android", "app", "build.gradle"));
  assert.match(g, /debuggable false/);
  assert.match(g, /System\.getenv\("ARCFLARE_KEYSTORE"\)/);
  assert.doesNotMatch(g, /storePassword\s+["'][^"']+["']/);
});

test("two apps from one project: chat and agent flavors; only agent changes the application id; each flavor has its Edition", () => {
  const g = read(path.join(root, "android", "app", "build.gradle"));
  assert.match(g, /flavorDimensions = \["edition"\]/);
  assert.match(g, /chat \{ dimension "edition" \}/);
  assert.match(g, /agent \{\s*dimension "edition"\s*applicationIdSuffix "\.agent"\s*\}/);
  assert.equal([...g.matchAll(/applicationIdSuffix/g)].length, 1);
  assert.match(g, /namespace = "net\.arcflare\.app"/);
  const chat = read(path.join(root, "android", "app", "src", "chat", "java", "net", "arcflare", "app", "Edition.java"));
  assert.match(chat, /static final boolean AGENT = false;/);
  assert.doesNotMatch(chat, /registerPlugin/);
  const agent = read(path.join(root, "android", "app", "src", "agent", "java", "net", "arcflare", "app", "Edition.java"));
  assert.match(agent, /static final boolean AGENT = true;/);
  assert.match(agent, /registerPlugin\(PhoneFilesPlugin\.class\)/);
  // the agent-only Java never sits in the shared source set, so the chat build cannot compile it in
  assert.equal(fs.existsSync(path.join(native, "java", "net", "arcflare", "app", "PhoneFilesPlugin.java")), false);
});

test("native source lint (greps only, cannot catch an inverted condition): MainActivity and NavPolicy", () => {
  const dir = path.join(native, "java", "net", "arcflare", "app");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["AppUpdaterPlugin.java", "CallActivity.java", "CallCamera.java", "CallViews.java", "CallLine.java", "CallPlugin.java", "CallPush.java", "CallService.java", "LiveCall.java", "LiveCallService.java", "MainActivity.java", "MuLawWav.java", "NavPolicy.java", "NotifierPlugin.java", "OnlineUpdate.java"].concat(["LlamaEngine.java", "LocalAiPlugin.java", "ModelCatalog.java"]).sort(), "no NavGuard plugin any more");
  const main = read(path.join(dir, "MainActivity.java"));
  // CallService: the microphone type only, a refused start caught (Android 14 from the background), never restarted by
  // Android on its own; CallPlugin starts it only while the app is on screen and stops it with the recording.
  const cs = read(path.join(dir, "CallService.java"));
  assert.match(cs, /startForeground\(NOTE_ID, n, ServiceInfo\.FOREGROUND_SERVICE_TYPE_MICROPHONE\)/);
  assert.match(cs, /catch \(RuntimeException e\) \{[^}]*stopSelf\(\);/);
  assert.match(cs, /return START_NOT_STICKY;/);
  const cp = read(path.join(dir, "CallPlugin.java"));
  assert.match(cp, /isAtLeast\(Lifecycle\.State\.STARTED\)\) \{\s*try \{ getContext\(\)\.startService\(new Intent\(getContext\(\), CallService\.class\)\); \} catch \(RuntimeException e\)/);
  // Ringing over the lock screen: only when Android 14+ allows it. The screen turns on for a call's intent only, and the
  // app is never shown over the lock screen: it can run commands on the owner's computer.
  assert.match(cp, /if \(Build\.VERSION\.SDK_INT < 34 \|\| nm\.canUseFullScreenIntent\(\)\) b\.setFullScreenIntent\(tap, true\);/);
  assert.match(cp, /\.putExtra\(MainActivity\.FOR_CALL, true\)/);
  assert.match(main, /if \(Build\.VERSION\.SDK_INT < 27 \|\| intent == null \|\| !intent\.getBooleanExtra\(FOR_CALL, false\)\) return;\s*setTurnScreenOn\(true\);/);
  assert.match(main, /public void onStop\(\) \{\s*super\.onStop\(\);\s*if \(Build\.VERSION\.SDK_INT >= 27\) setTurnScreenOn\(false\);/);
  assert.equal([...main.matchAll(/setShowWhenLocked/g)].length, 0, "the app must never show over the lock screen");
  assert.match(cp, /private void stopRecording\(\) \{\s*running = false;\s*getContext\(\)\.stopService\(new Intent\(getContext\(\), CallService\.class\)\);/);
  // The updater: only ever this app, a private receiver, an explicit intent, size and hash checked before
  // commit, and no file sharing (no FileProvider, no shared storage, no ACTION_VIEW of a file).
  const up = read(path.join(dir, "AppUpdaterPlugin.java"));
  assert.match(up, /setAppPackageName\(getContext\(\)\.getPackageName\(\)\)/);
  assert.ok(up.includes("ContextCompat.registerReceiver(getContext(), receiver, new IntentFilter(ACTION), ContextCompat.RECEIVER_NOT_EXPORTED)"));
  assert.ok(!up.includes("getContext().registerReceiver("), "never the bare call: exported below Android 13");
  assert.ok(up.includes("if (confirm != null && opensSystemApp(ctx, confirm))"));
  assert.ok(up.includes("if (c == null) return; // nothing of ours is being installed: ignore"));
  // the install result is read under the plugin's lock (commit() sets pendingCommit on another thread)
  assert.ok(up.includes("synchronized (AppUpdaterPlugin.this) { c = pendingCommit; if (!asking) pendingCommit = null; }"));
  // an online download writes only into the session it started: a newer begin() or download makes it stop
  assert.match(up, /synchronized \(this\) \{\s*abandon\(\);\s*try \{ start\(size, sha\); \} catch \(Exception e\) \{ abandon\(\); throw e; \}\s*mine = session;\s*\}/);
  assert.ok(up.includes('if (out == null || session != mine) throw new IOException("cancelled");'));
  assert.ok(up.includes("synchronized (this) { if (mine != null && session == mine) abandon(); } // never a newer session"));
  assert.match(up, /new Intent\(ACTION\)\.setPackage\(getContext\(\)\.getPackageName\(\)\)/);
  assert.match(up, /if \(!got\.equals\(expectedSha\)\) \{ abandon\(\);/);
  assert.match(up, /if \(written != expectedSize\) \{ abandon\(\);/);
  assert.doesNotMatch(up, /FileProvider|getExternal|ACTION_VIEW|ACTION_INSTALL_PACKAGE|setDataAndType/);
  assert.match(main, /registerPlugin\(AppUpdaterPlugin\.class\)/);
  assert.ok(!up.includes("call.getLong("), "getLong is null for an Integer-parsed JSON number: every update would fail");
  // Updates from arcflare.net: the address comes from OnlineUpdate.java, never from the page; no redirects; the
  // download goes through the same session, so commit() checks its size and hash like a hub update.
  assert.ok(up.includes("if (!url.startsWith(OnlineUpdate.BASE)) throw new IOException(\"refused address\");"));
  assert.ok(up.includes("c.setInstanceFollowRedirects(false);"));
  assert.ok(up.includes("c = open(OnlineUpdate.manifest(Edition.AGENT));") && up.includes("c = open(OnlineUpdate.apkUrl(apk));"));
  assert.doesNotMatch(up, /call\.getString\("url"\)|getString\("apk"\)/, "no address taken from the page");
  assert.ok(up.includes("String bad = OnlineUpdate.problem(code, apk, size, sha, Edition.AGENT);"));
  // The computer's app file is the chat app's: ArcFlare Agent says which app it is, and the page does not offer it there.
  assert.ok(up.includes('r.put("agent", Edition.AGENT);'));
  const page = read(path.join(root, "..", "lib", "hub", "ui", "app.js"));
  assert.match(page, /if \(mine\.agent \|\| !offer \|\| !offer\.available \|\|/);
  // Local AI: models only from ModelCatalog (the page names an id), redirects followed only to Hugging Face hosts,
  // size and SHA-256 checked before the file is kept, files in the app's private storage, roles limited.
  const ai = read(path.join(dir, "LocalAiPlugin.java"));
  assert.ok(ai.includes("ModelCatalog.Model m = ModelCatalog.find(call.getString(\"id\"));"));
  assert.doesNotMatch(ai, /call\.getString\("(url|path|file)"\)/, "no address or path taken from the page");
  assert.ok(ai.includes("if (!ModelCatalog.allowedHost(url)) throw new IOException(\"refused address\");"));
  assert.ok(ai.includes("c.setInstanceFollowRedirects(false);"));
  assert.ok(ai.includes("if (!hex(sha.digest()).equals(m.sha256))") && ai.includes("if (got != m.size)"));
  assert.ok(ai.includes("new File(getContext().getFilesDir(), \"models\")"));
  assert.doesNotMatch(ai, /getExternal|Environment\.|MediaStore|READ_EXTERNAL|WRITE_EXTERNAL/);
  assert.ok(ai.includes("!role.equals(\"system\") && !role.equals(\"user\") && !role.equals(\"assistant\")"));
  assert.ok(ai.includes("if (LlamaEngine.nFailed())"), "a failed step is an error, not the end of the answer");
  assert.ok(ai.includes("new File(dir(), m.file + \".part\").delete();") && ai.includes('name.endsWith(".part")'), "half downloads are removed");
  assert.ok(ai.includes("if (m.id.equals(downloading)) cancel.set(true);"), "deleting a model that is downloading stops the download");
  assert.ok(ai.includes('if (downloading != null) { call.reject("another model is downloading"); return; }'), "one download at a time");
  assert.ok(/if \(cancel\.get\(\)\) throw new IOException\("cancelled"\);[^\n]*\n\s*if \(!part\.renameTo\(done\)\)/.test(ai), "a cancel is checked right before the file is kept");
  const cpp = read(path.join(native, "cpp", "arcflare_llm.cpp"));
  assert.equal([...cpp.matchAll(/env->DeleteLocalRef\(/g)].length, 2, "nBegin releases each message's references (ART allows 512 per call)");
  // no exception leaves a JNI call (the app would abort): each try that catches std::exception also catches everything else
  assert.ok(cpp.includes("#include <exception>"));
  assert.equal([...cpp.matchAll(/catch \(const std::exception &e\) \{[^}]*\} catch \(\.\.\.\) \{/g)].length, 2);
  assert.equal([...cpp.matchAll(/\btry \{/g)].length, 2);
  const java = main + read(path.join(dir, "NavPolicy.java"));
  // Screenshots: allowed by default (the owner's choice); the "Allow screenshots" switch turned off sets FLAG_SECURE again.
  // The flag is decided only from the app-private preference, before the page loads, and changed only by that switch.
  assert.ok(main.includes('if (a.getSharedPreferences(SCREEN_PREFS, Context.MODE_PRIVATE).getBoolean(ALLOW_SCREENSHOTS, true)) {\n            a.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);\n        } else {\n            a.getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);'), "default allowed; off sets FLAG_SECURE");
  assert.ok(main.indexOf("applyScreenshots(this);") > 0 && main.indexOf("applyScreenshots(this);") < main.indexOf("super.onCreate(savedInstanceState);"), "applied before the page loads");
  const all = fs.readdirSync(dir).filter((f) => f.endsWith(".java")).map((f) => [f, read(path.join(dir, f))]);
  assert.deepEqual(all.filter(([, s]) => /FLAG_SECURE/.test(s)).map(([f]) => f), ["MainActivity.java"], "FLAG_SECURE is touched only in MainActivity.applyScreenshots");
  assert.equal([...main.matchAll(/WindowManager\.LayoutParams\.FLAG_SECURE/g)].length, 3, "the set line names it twice, the clear line once");
  assert.deepEqual(all.filter(([, s]) => /applyScreenshots\(|ALLOW_SCREENSHOTS/.test(s)).map(([f]) => f).sort(), ["MainActivity.java", "NotifierPlugin.java"]);
  assert.doesNotMatch(all.map(([, s]) => s).join("\n"), /setRecentsScreenshotEnabled/, "nothing else hides the app from captures or recents");
  const notifier = read(path.join(dir, "NotifierPlugin.java"));
  assert.ok(notifier.includes('Boolean allow = call.getBoolean("allow", null);'), "the page sends only a boolean");
  assert.ok(notifier.includes("a.runOnUiThread(() -> MainActivity.applyScreenshots(a));"), "window flags change on the UI thread");
  assert.ok(notifier.includes("getContext().getSharedPreferences(MainActivity.SCREEN_PREFS, Context.MODE_PRIVATE)"));
  assert.match(main, /setAllowFileAccess\(false\)/);
  assert.match(main, /setAllowContentAccess\(false\)/);
  assert.match(main, /setImportantForAutofill\(View\.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS\)/);
  // both shouldOverrideUrlLoading overloads block exactly what NavPolicy does not allow
  assert.equal([...main.matchAll(/public boolean shouldOverrideUrlLoading\(/g)].length, 2);
  assert.equal([...main.matchAll(/return !NavPolicy\.allows\(/g)].length, 2);
  // main-frame requests (POST, history) are judged before they hit the network; page start/finish re-check
  assert.match(main, /shouldInterceptRequest[\s\S]*isForMainFrame\(\) && !NavPolicy\.allows\(/);
  assert.match(main, /onPageStarted[\s\S]*if \(!NavPolicy\.allows\(url\)\)[\s\S]*loadUrl\(NavPolicy\.START\)/);
  assert.match(main, /onPageFinished[\s\S]*if \(!NavPolicy\.allows\(url\)\)[\s\S]*loadUrl\(NavPolicy\.START\)/);
  assert.match(main, /bridge\.setWebViewClient\(new GuardedClient\(bridge\)\)/);
  // there is no way to add an exception, no plugin, no settable state
  // The one native plugin is the updater; MainActivity registers it and nothing else, NavPolicy none.
  assert.deepEqual([...java.matchAll(/registerPlugin\((\w+)\.class\)/g)].map((x) => x[1]), ["AppUpdaterPlugin", "NotifierPlugin", "CallPlugin", "LocalAiPlugin"]);
  assert.doesNotMatch(java, /@CapacitorPlugin|@PluginMethod|setLan|lanOrigin|static\s+(volatile\s+)?String\s+\w+\s*=\s*null/);
  assert.doesNotMatch(java, /addJavascriptInterface|@JavascriptInterface|setWebContentsDebuggingEnabled\(true\)|android\.util\.Log|\bLog\.|System\.out|printStackTrace/);
  assert.doesNotMatch(java, /startActivity|ACTION_VIEW|launchIntent/, "external links must open nothing");
  assert.equal(read(path.join(native, "res", "layout", "activity_main.xml")).includes('android:importantForAutofill="noExcludeDescendants"'), true);
});

// 1.0.457825 closed when Local AI opened: LocalAiPlugin asked whether the connection was metered, which needs a
// permission the app does not hold, and Capacitor turns an exception in a plugin method into a crash.
test("native source lint: no Android call that needs a permission the manifest does not ask for", () => {
  const manifest = read(path.join(native, "AndroidManifest.xml"));
  const NEEDS = {
    ACCESS_NETWORK_STATE: /\bConnectivityManager\b|\bNetworkCapabilities\b|\bNetworkRequest\b|isActiveNetworkMetered|getActiveNetwork/,
    ACCESS_WIFI_STATE: /\bWifiManager\b/,
    READ_PHONE_STATE: /\bTelephonyManager\b/,
    VIBRATE: /\bVibrator\b|\bVibrationEffect\b|\.vibrate\(/,
    WAKE_LOCK: /\bWakeLock\b|newWakeLock/,
    MODIFY_AUDIO_SETTINGS: /setSpeakerphoneOn|\.setMode\(|setCommunicationDevice/,
    ACCESS_FINE_LOCATION: /\bLocationManager\b|FusedLocation/,
    BLUETOOTH_CONNECT: /\bBluetoothAdapter\b|\bBluetoothManager\b/,
    READ_CONTACTS: /\bContactsContract\b/,
    CAMERA: /\bCameraManager\b|android\.hardware\.Camera/,
    FOREGROUND_SERVICE: /startForeground\(/,
    SCHEDULE_EXACT_ALARM: /setExact\(|setExactAndAllowWhileIdle|setAlarmClock/,
  };
  const src = path.join(root, "android", "app", "src");
  const files = [];
  for (const set of ["main", "chat", "agent"]) {
    const dir = path.join(src, set, "java", "net", "arcflare", "app");
    for (const f of fs.readdirSync(dir)) if (f.endsWith(".java")) files.push(path.join(dir, f));
  }
  assert.ok(files.length >= 12, "the app's Java was found");
  // The app can run commands on the owner's computer, so nothing may show it over a locked phone: not the Activity
  // methods, not the window flags, not a manifest attribute, not a keyguard dismissal, in any source set.
  const OVER_LOCK = /setShowWhenLocked|setInheritShowWhenLocked|FLAG_SHOW_WHEN_LOCKED|FLAG_DISMISS_KEYGUARD|showWhenLocked|requestDismissKeyguard/;
  const manifests = [];
  for (const set of fs.readdirSync(src)) { const m = path.join(src, set, "AndroidManifest.xml"); if (fs.existsSync(m)) manifests.push(m); }
  assert.ok(manifests.length >= 1, "the manifests were found");
  // The one exception is CallActivity, the screen of a real call, as in any phone app. It holds only the call: no WebView,
  // no page, and no way from it into the rest of the app.
  const call = path.join(src, "main", "java", "net", "arcflare", "app", "CallActivity.java");
  for (const f of [...files, ...manifests]) if (f !== call) assert.doesNotMatch(read(f), OVER_LOCK, `${path.basename(f)} must not show the app over the lock screen`);
  assert.match(read(call), /setShowWhenLocked\(true\)/);
  assert.doesNotMatch(strip(read(call)), /WebView|Bridge|MainActivity|startActivity|new Intent|loadUrl|DISMISS_KEYGUARD|requestDismissKeyguard/, "the call's screen leads nowhere else");
  // The camera belongs to a real call: one class uses it, only the call's screen starts that, and leaving the screen ends it.
  for (const f of files) {
    if (path.basename(f) !== "CallCamera.java") assert.doesNotMatch(strip(read(f)), /openCamera|CameraManager/, path.basename(f));
    if (f !== call) assert.doesNotMatch(strip(read(f)), /new CallCamera\(/, path.basename(f));
  }
  assert.match(read(call), /protected void onStop\(\) \{\s*cameraOff\(\);/);
  for (const [permission, api] of Object.entries(NEEDS)) {
    if (manifest.includes("android.permission." + permission + '"')) continue;
    for (const f of files) assert.doesNotMatch(strip(read(f)), api, path.basename(f) + " uses an API that needs " + permission);
  }
});

test("native source lint: Local AI answers the page with an error instead of throwing (an exception there closes the app)", () => {
  const p = read(path.join(native, "java", "net", "arcflare", "app", "LocalAiPlugin.java"));
  assert.match(p, /public void info\(PluginCall call\) \{\s*try \{ call\.resolve\(facts\(\)\); \}\s*catch \(Throwable t\) \{ call\.reject\(/);
  // engine work runs through onEngine(), which catches everything; only the shutdown in handleOnDestroy may bypass it
  assert.match(p, /private void onEngine\(PluginCall call, Runnable work\) \{\s*engine\.execute\(\(\) -> \{\s*try \{ work\.run\(\); \}\s*catch \(Throwable t\) \{ call\.reject\(/);
  assert.equal([...strip(p).matchAll(/engine\.execute\(/g)].length, 2);
  // the only direct call into the engine outside onEngine() is inside stopEngine(), which catches everything
  assert.match(p, /try \{ if \(LlamaEngine\.AVAILABLE\) LlamaEngine\.nStop\(\); \} catch \(Throwable t\)/);
  assert.equal([...strip(p).matchAll(/LlamaEngine\.nStop\(/g)].length, 1);
  assert.match(p, /\} catch \(Throwable e\) \{\s*part\.delete\(\);/);
});

test("native source lint: CallPlugin (greps only, nothing here can run it)", () => {
  const c = strip(read(path.join(native, "java", "net", "arcflare", "app", "CallPlugin.java")));
  // the answer counter: one lock, and a listen settled after the next call began leaves that call's answers alone
  assert.ok(c.includes("synchronized (answerLock) { callNo++; files.clear(); answers = 0; }"));
  assert.ok(c.includes('synchronized (answerLock) { name = "answer-" + (++answers) + ".wav"; kept[0] = name; keptCall[0] = callNo; files.add(name); }'));
  assert.match(c, /synchronized \(answerLock\) \{\s*if \(kept\[0\] == null \|\| keptCall\[0\] != callNo\) return;[^}]*answers--;/);
  assert.equal([...c.matchAll(/\banswers\b/g)].length, 4, "answers is touched only in those three places (and declared)");
  // a listen whose answer file cannot be opened closes the pipe's write end too
  assert.match(c, /\} catch \(IOException e\) \{\s*if \(p != null\) try \{ p\[1\]\.close\(\); \}/);
  // hanging up stops the agent's line still playing: stop() runs endLine, which releases the player and settles playLine
  assert.match(c, /public void stop\(PluginCall call\) \{[\s\S]*?main\.post\(\(\) -> \{[^}]*if \(endLine != null\) endLine\.run\(\);/);
  assert.match(c, /stopIt\[0\] = \(\) -> finish\.accept\(null\);\s*endLine = stopIt\[0\];/);
  assert.match(c, /if \(endLine == stopIt\[0\]\) endLine = null;\s*mp\.release\(\);/);
  // a listen always ends: finish settles the call once and clears both timers; when the time is up the recogniser is
  // told to stop and gets 3 s more, then the call answers ""; stop() settles a listen still waiting
  assert.match(c, /BiConsumer<String, String> finish = \(text, error\) -> \{\s*if \(done\[0\]\) return;\s*done\[0\] = true;\s*main\.removeCallbacks\(timers\[0\]\);\s*main\.removeCallbacks\(timers\[1\]\);\s*if \(endListen == timers\[1\]\) endListen = null;/);
  assert.match(c, /call\.setKeepAlive\(false\);\s*if \(error != null\) \{ call\.reject\(error\); return; \}[^}]*call\.resolve\(o\);/);
  assert.match(c, /timers\[1\] = \(\) -> finish\.accept\("", null\);\s*timers\[0\] = \(\) -> \{ r\.stopListening\(\); closePipe\(\); main\.postDelayed\(timers\[1\], 3000\); \};\s*endListen = timers\[1\];\s*main\.postDelayed\(timers\[0\], seconds \* 1000L\);/);
  assert.match(c, /running = false;[^\n]*\n\s*main\.post\(\(\) -> \{\s*if \(endListen != null\) endListen\.run\(\);/, "stop() clears running before it settles the listen");
  // hanging up while the phone speaks: tts.stop() ends the line with onStop only, which must settle speak()
  assert.match(c, /public void onStop\(String id, boolean interrupted\) \{ finishSpeaking\(id, null\); \}/);
  // a microphone error ends the audio loop instead of spinning on it
  assert.match(c, /int n = rec\.read\(buf, 0, buf\.length\);\s*if \(n < 0\) break;/);
  // closing the app settles a listen in progress (its recogniser is destroyed) and stops a line still playing
  assert.match(c, /protected void handleOnDestroy\(\) \{[^}]*stopRecording\(\);[^}]*if \(endListen != null\) endListen\.run\(\);\s*if \(endLine != null\) endLine\.run\(\);/);
});

test("native source lint: cleartext is allowed only in the network security config, and the plain-HTTP page path is gone from the project", () => {
  const nsc = read(path.join(native, "res", "xml", "network_security_config.xml"));
  assert.match(nsc, /cleartextTrafficPermitted="true"/);
  assert.match(nsc, /cannot be narrowed to private addresses/);
  // no code path loads a hub page: no probe, no LAN navigation, no pin
  for (const f of shellFiles) assert.doesNotMatch(strip(read(f)), /probeLan|looksLikeHub|\/api\/status|httpGet|setLan|NavGuard/, path.basename(f));
  assert.doesNotMatch(read(path.join(root, "scripts", "sync-ui.js")), /NavGuard|setLan/);
});

test("network security config trusts system CAs only", () => {
  const n = read(path.join(native, "res", "xml", "network_security_config.xml"));
  assert.match(n, /<certificates src="system" \/>/);
  assert.doesNotMatch(n, /src="user"|debug-overrides/);
});

test("no keystore, key or local.properties is tracked in the project tree", () => {
  const bad = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === ".gradle" || e.name === "build") continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(jks|keystore|p12|pem)$|^local\.properties$|keystore.*\.b64$/.test(e.name)) bad.push(p);
    }
  })(root);
  assert.deepEqual(bad, []);
});

test("sync-ui transformIndex refuses a page it does not understand", () => {
  const { transformIndex, SyncError } = require("../scripts/sync-ui.js");
  assert.throws(() => transformIndex("<html><head><meta charset=\"utf-8\"></head></html>"), SyncError);
});

test("the assistant exists only in the agent build: the ASSIST filter, three services, and no new permission", () => {
  const agentMf = read(path.join(root, "android", "app", "src", "agent", "AndroidManifest.xml"));
  assert.ok(!fs.existsSync(path.join(root, "android", "app", "src", "chat", "AndroidManifest.xml")), "the chat build has no overlay");
  assert.doesNotMatch(read(path.join(native, "AndroidManifest.xml")), /ACTION_ASSIST|action\.ASSIST/);
  assert.match(agentMf, /<action android:name="android\.intent\.action\.ASSIST" \/>/);
  assert.match(agentMf, /<activity android:name="\.MainActivity">/);
  assert.equal([...agentMf.matchAll(/<activity\b/g)].length, 1);
  assert.doesNotMatch(agentMf, /<receiver|<provider|<uses-permission|<data\b/);
  // The assistant's three services, and nothing else exported: the two voice services only for the system.
  const services = [...agentMf.matchAll(/<service\b([^>]*)>/g)].map((m) => m[1]);
  assert.deepEqual(services.map((a) => /android:name="([^"]+)"/.exec(a)[1]).sort(), [".ArcRecognitionService", ".ArcVoiceService", ".ArcVoiceSessionService"]);
  for (const a of services.filter((x) => /ArcVoice/.test(x))) assert.match(a, /android:permission="android\.permission\.BIND_VOICE_INTERACTION"/);
  assert.equal([...agentMf.matchAll(/android:exported="true"/g)].length, 3, "only the three services");
  assert.doesNotMatch(agentMf, /android:exported="true"[^<]*<intent-filter>\s*<action android:name="android\.intent\.action\.ASSIST"/);
});
