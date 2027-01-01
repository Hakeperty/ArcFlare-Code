// The app's own updates from arcflare.net, on the shell's screens and in the bundled UI alike (sync-ui.js puts this script
// into both pages). The address is fixed in AppUpdaterPlugin/OnlineUpdate.java; this only drives the screen. Nothing is
// downloaded without a tap, and Android installs only an APK signed with this app's key, after asking the person.
//
//   ArcFlareAppUpdate.flow(u, els)   check, then download and install: els = { text, go, error, back }
//   ArcFlareAppUpdate.look(u)        a newer version to tell about, or null: the app looks at most once a day
//   ArcFlareAppUpdate.panel(u, els)  the notice in the bundled UI, which opens into the flow
(function () {
  "use strict";

  var INTRO = "Gets the newest version of this app from arcflare.net. No computer or sign-in needed. Android asks you before it installs.";
  var MB = function (bytes) { return (bytes / 1048576).toFixed(1) + " MB"; };

  // What the hub on the computer offers (app.js), 0 when nothing: a site version that is not newer is not offered then.
  var hub = 0, panels = [];

  /** u: ArcFlareNative.appUpdater(). Returns { reset(), step(), busy() }. */
  function flow(u, els) {
    var offer = null, busy = false;
    function ready(mine, can) {
      els.text.textContent = "Version " + offer.versionName + " is ready (" + MB(offer.size) + "). You have " + mine.versionName + ". " +
        (can ? "The app closes while Android installs it: open it again after." : "First allow ArcFlare to install apps: the button opens that setting.");
      els.go.textContent = can ? "Install update" : "Allow installs";
    }
    function error(msg) { els.error.textContent = msg || ""; els.error.hidden = !msg; }
    function reset() {
      if (busy) return;
      offer = null;
      els.text.textContent = INTRO;
      els.go.textContent = "Check for an update";
      error("");
    }
    async function step() {
      if (busy) return;
      var go = els.go;
      busy = true; go.disabled = true; els.back.disabled = true;
      error("");
      try {
        var mine = await u.info();
        if (!offer) {
          go.textContent = "Checking...";
          var o = await u.checkOnline();
          if (!(Number(o.versionCode) > Number(mine.versionCode)) || Number(o.versionCode) <= hub) {
            els.text.textContent = hub > Number(mine.versionCode) ? "Your computer has the newest version for you: see App update under Devices." : "You have the newest version (" + mine.versionName + ").";
            go.textContent = "Check again";
            return;
          }
          offer = o;
          ready(mine, mine.canInstall);
          return;
        }
        if (!mine.canInstall) { await u.openInstallSettings(); ready(mine, true); return; }
        go.textContent = "Downloading...";
        await u.downloadOnline();
        go.textContent = "Installing...";
        var r = await u.commit();   // Android shows its own confirmation; resolves once it has answered
        if (r && /INSTALL_FAILED_ABORTED/.test(r.message || "")) throw new Error("Nothing was installed: Android says it was cancelled. Try again and tap Update when it asks. If it did not ask, get the app from arcflare.net/android. (" + r.message.slice(0, 120) + ")");
        if (!r || r.status !== "installed") throw new Error("The update was not installed" + (r && r.message ? ": " + r.message : "."));
        offer = null;
        els.text.textContent = "Installed.";
        go.textContent = "Check again";
      } catch (e) {
        if (offer) { try { await u.abort(); } catch (x) { /* nothing to abandon */ } }
        error((e && e.message) || String(e));
        go.textContent = offer ? "Install update" : "Check for an update";
      } finally {
        busy = false; go.disabled = false; els.back.disabled = false;
      }
    }
    return { reset: reset, step: step, busy: function () { return busy; } };
  }

  /** Never fails: an app that is offline, or an older app shell, has nothing to tell. */
  async function look(u) {
    try {
      var o = await u.autoCheck();
      return o && o.on && Number(o.versionCode) > hub ? o : null;
    } catch (e) { return null; }
  }
  function sentence(o) { return "Version " + o.versionName + " of this app is ready (" + MB(o.size) + ")."; }

  /** Shows the switch as it is, and stores what the person makes of it. */
  function autoSwitch(u, box) {
    u.info().then(function (i) { box.checked = i.auto !== false; }, function () { /* stays as drawn */ });
    if (box.dataset.bound) return;
    box.dataset.bound = "1";
    box.addEventListener("change", function () { u.setAuto(box.checked).catch(function () { box.checked = !box.checked; }); });
  }

  /**
   * The bundled UI's panel. els: { box, text, go, error, back, more, auto }. Closed until there is something to tell: then
   * one line, "Update" and "Later". Returns { open(), check() }; open() is "Update the app".
   */
  function panel(u, els) {
    var f = flow(u, els), told = null, opened = false;
    function close() { els.box.hidden = true; told = null; opened = false; }
    async function open() {
      opened = true; told = null;
      f.reset();
      els.back.textContent = "Close";
      els.more.hidden = false;
      els.box.hidden = false;
      autoSwitch(u, els.auto);
      await f.step();   // the person asked: look now
    }
    async function check() {
      var o = await look(u);
      if (!o || opened) return;
      told = o;
      els.text.textContent = sentence(o);
      els.go.textContent = "Update";
      els.back.textContent = "Later";
      els.error.hidden = true;
      els.more.hidden = true;
      els.box.hidden = false;
    }
    els.go.addEventListener("click", function () { if (told) open(); else f.step(); });
    els.back.addEventListener("click", function () {
      if (f.busy()) return;
      if (told) u.later().catch(function () { /* told again tomorrow */ });
      close();
    });
    panels.push(function () { if (told && Number(told.versionCode) <= hub) close(); });
    return { open: open, check: check };
  }

  /** The hub on the computer offers this version (it has its own card under Devices). */
  function hubOffers(code) {
    hub = Number(code) || 0;
    panels.forEach(function (p) { p(); });
  }

  window.ArcFlareAppUpdate = { flow: flow, look: look, sentence: sentence, autoSwitch: autoSwitch, panel: panel, hubOffers: hubOffers };
})();
