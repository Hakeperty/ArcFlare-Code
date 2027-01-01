// Thin wrappers over Capacitor's bridge. Everything native the shell uses is here.
// Capacitor's core runtime (vendor/capacitor.js, copied at build time) provides registerPlugin();
// the native side (CapacitorHttp, CapacitorCookies, App) answers over Capacitor's own bridge.
// window.ArcFlareNative.
//
// CapacitorHttp is exposed ONLY as the object lanfetch.js wraps (which refuses everything but the stored LAN
// mailbox); no other file calls it. There is no navigation plugin any more: the native navigation guard
// (MainActivity / NavPolicy.java) has no settable exception, and the WebView only ever shows https://localhost.
(function () {
  "use strict";

  function plugin(name) {
    var cap = window.Capacitor;
    if (!cap) throw new Error("not running inside the app");
    var p = (cap.Plugins && cap.Plugins[name]) || (typeof cap.registerPlugin === "function" && cap.registerPlugin(name));
    if (!p) throw new Error("plugin missing: " + name);
    return p;
  }

  // The only page the shell may send the WebView to: the bundled UI, optionally with the connection hint.
  var NAV_OK = /^ui\/index\.html(\?via=(home|relay))?$/;

  window.ArcFlareNative = {
    /** Capacitor's native HTTP, handed to ArcFlareLanFetch.create({ http }) and to nothing else. */
    nativeHttp: function () {
      var p = plugin("CapacitorHttp");
      return { get: function (o) { return p.get(o); }, post: function (o) { return p.post(o); } };
    },
    /** The arcflare:// URL the app was started with, or null. */
    getLaunchUrl: async function () {
      try { var r = await plugin("App").getLaunchUrl(); return r && r.url ? String(r.url) : null; } catch (e) { return null; }
    },
    /** Calls fn(url) whenever the app is opened by an arcflare:// link while running. */
    onAppUrl: function (fn) {
      try { var h = plugin("App").addListener("appUrlOpen", function (e) { if (e && e.url) fn(String(e.url)); }); if (h && h.catch) h.catch(function () {}); } catch (e) { /* not native */ }
    },
    /** Calls fn() whenever the app comes to the foreground. */
    onForeground: function (fn) {
      try { var h = plugin("App").addListener("appStateChange", function (e) { if (e && e.isActive) fn(); }); if (h && h.catch) h.catch(function () {}); } catch (e) { /* not native */ }
    },
    clearCookies: function () { return plugin("CapacitorCookies").clearAllCookies(); },
    /**
     * Self-update (AppUpdaterPlugin.java): info(), begin({size, sha256}), write({data}), commit(), abort(),
     * openInstallSettings(). The native side checks size and SHA-256 before Android sees the file, and
     * Android installs only an APK signed with this app's key, after the user confirms. null outside the app.
     * checkOnline() and downloadOnline() do the same from arcflare.net (OnlineUpdate.java), with no computer or sign-in;
     * the address is fixed in Java, so nothing here can point them elsewhere.
     */
    /**
     * Local notifications (NotifierPlugin.java): state(), request(), notify({id, title, body, kind, sound}).
     * screenshots(allow): the "Allow screenshots" switch; a boolean sets it, anything else only reads it; resolves { allow }.
     * null outside the app.
     */
    notifier: function () {
      var p;
      try { p = plugin("Notifier"); } catch (e) { return null; }
      return {
        state: function () { return p.state(); },
        request: function () { return p.request(); },
        notify: function (o) { return p.notify({ id: o.id, title: o.title, body: o.body, kind: o.kind, sound: o.sound }); },
        screenshots: function (allow) { return p.screenshots(typeof allow === "boolean" ? { allow: allow } : {}); },
      };
    },
    /**
     * Calls from agents (CallPlugin.java): ringtone(), pickRingtone(), ring({title, seconds}), stopRing(), start(),
     * speak({text}), writeLine(data, append), playLine(), listen({seconds}), stop(), read({name, offset, length}),
     * clear(). null outside the app.
     */
    call: function () {
      var p;
      try { p = plugin("Call"); } catch (e) { return null; }
      return {
        ringtone: function (kind) { return p.ringtone({ kind: kind }); },
        pickRingtone: function (kind) { return p.pickRingtone({ kind: kind }); },
        ring: function (o) { return p.ring({ title: o.title, seconds: o.seconds, kind: o.kind }); },
        stopRing: function () { return p.stopRing(); },
        start: function () { return p.start(); },
        speak: function (text) { return p.speak({ text: text }); },
        writeLine: function (data, append) { return p.writeLine({ data: data, append: append }); },
        playLine: function () { return p.playLine(); },
        listen: function (seconds) { return p.listen({ seconds: seconds }); },
        stop: function () { return p.stop(); },
        read: function (o) { return p.read({ name: o.name, offset: o.offset, length: o.length }); },
        clear: function () { return p.clear(); },
        // Real calls, which also ring while the app is closed: liveState() -> { available, on, fullScreen }, liveOn() -> { token, key }.
        liveState: function () { return p.liveState(); },
        liveOn: function () { return p.liveOn(); },
        liveOff: function () { return p.liveOff(); },
        liveFullScreen: function () { return p.liveFullScreen(); },
        liveCall: function (data) { return p.liveCall({ data: data }); },
      };
    },
    appUpdater: function () {
      var p;
      try { p = plugin("AppUpdater"); } catch (e) { return null; }
      return {
        info: function () { return p.info(); },
        begin: function (o) { return p.begin({ size: o.size, sha256: o.sha256 }); },
        write: function (data) { return p.write({ data: data }); },
        commit: function () { return p.commit(); },
        abort: function () { return p.abort(); },
        openInstallSettings: function () { return p.openInstallSettings(); },
        checkOnline: function () { return p.checkOnline(); },
        downloadOnline: function () { return p.downloadOnline(); },
        autoCheck: function () { return p.autoCheck(); },
        setAuto: function (on) { return p.setAuto({ on: !!on }); },
        later: function () { return p.later(); },
      };
    },
    /**
     * Local AI (LocalAiPlugin.java): a chat model on the phone. Model files and addresses are fixed in ModelCatalog.java;
     * the page names a model only by id. on(event, fn) returns a function that removes the listener. null outside the app.
     */
    localAI: function () {
      var p;
      try { p = plugin("LocalAI"); } catch (e) { return null; }
      return {
        info: function () { return p.info(); },
        download: function (id) { return p.download({ id: id }); },
        cancelDownload: function () { return p.cancelDownload(); },
        remove: function (id) { return p.remove({ id: id }); },
        load: function (o) { return p.load({ id: o.id, threads: o.threads, ctx: o.ctx }); },
        chat: function (o) { return p.chat({ messages: o.messages, maxTokens: o.maxTokens, think: !!o.think }); },
        stop: function () { return p.stop(); },
        unload: function () { return p.unload(); },
        on: function (event, fn) {
          if (event !== "progress" && event !== "token") throw new Error("unknown event");
          var h = p.addListener(event, fn);
          return function () { Promise.resolve(h).then(function (x) { if (x && x.remove) x.remove(); }); };
        },
      };
    },
    /**
     * The phone's assistant gesture (AssistPlugin.java, the agent build only). consume() resolves true once when the app
     * was started by the gesture; on(fn) hears a gesture while the app is running and returns a function that stops it.
     * null in the chat build and outside the app.
     */
    assist: function () {
      var p;
      try { if (!window.Capacitor.isPluginAvailable("Assist")) return null; p = plugin("Assist"); } catch (e) { return null; }
      return {
        consume: async function () { try { var r = await p.consume(); return !!(r && r.assist); } catch (e) { return false; } },
        on: function (fn) {
          var h = p.addListener("assist", fn);
          return function () { Promise.resolve(h).then(function (x) { if (x && x.remove) x.remove(); }); };
        },
      };
    },
    /**
     * Files for the on-phone agent (PhoneFilesPlugin.java, the agent build only), only inside folders the person picked with
     * Android's folder picker. Every change is kept by the app and can be undone. null in the chat build and outside the app.
     */
    phoneFiles: function () {
      var p;
      // plugin() never throws for a name the build lacks (Capacitor returns a proxy for any name), so ask Capacitor first.
      try { if (!window.Capacitor.isPluginAvailable("PhoneFiles")) return null; p = plugin("PhoneFiles"); } catch (e) { return null; }
      return {
        folders: function () { return p.folders(); },
        pickFolder: function (write) { return p.pickFolder({ write: write === true }); },
        readOnly: function (id) { return p.readOnly({ id: id }); },
        forget: function (id) { return p.forget({ id: id }); },
        list: function (id, path) { return p.list({ id: id, path: path }); },
        read: function (id, path, start) { return p.read({ id: id, path: path, start: start || 0 }); },
        stat: function (id, path) { return p.stat({ id: id, path: path }); },
        find: function (id, path, name, text) { return p.find({ id: id, path: path, name: name, text: text }); },
        stopFind: function () { return p.stopFind(); },
        write: function (id, path, content, base) { return p.write({ id: id, path: path, content: content, base: base }); },
        mkdir: function (id, path) { return p.mkdir({ id: id, path: path }); },
        move: function (id, path, id2, to) { return p.move({ id: id, path: path, id2: id2, to: to }); },
        copy: function (id, path, id2, to) { return p.copy({ id: id, path: path, id2: id2, to: to }); },
        remove: function (id, path) { return p.remove({ id: id, path: path }); },
        changes: function () { return p.changes(); },
        undo: function (change) { return p.undo({ change: change }); },
        forgetChanges: function () { return p.forgetChanges(); },
      };
    },
    /** TUNNEL.md section 2: feature-detect X25519; never fall back. */
    supportsX25519: async function () {
      try { await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]); return true; } catch (e) { return false; }
    },
    /** Only the bundled UI (the native guard refuses anything else anyway). */
    navigate: function (path) {
      if (!NAV_OK.test(path)) throw new Error("refused navigation target");
      window.location.assign(path);
    },
  };
})();
