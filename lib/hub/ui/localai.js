// Local AI: a small chat model that runs on the phone itself (the app's LocalAI plugin, llama.cpp). Shared by the app's
// pairing screen (android/www) and the "On phone" tab of this UI; does nothing in a browser.
//
// window.ArcFlareLocalAI = { CHIPS, profile(info), mount(root, native, files, mcp), markdown(container, text) }
(function () {
  "use strict";

  // Phone chips we tune for (the phones people use: Samsung Galaxy S22 and later, Google Pixel, OnePlus, Xiaomi, vivo,
  // Motorola, Nothing, and Huawei phones that still run Android apps). `re` is matched against Android's SOC_MODEL,
  // HARDWARE and BOARD. tier: 4 newest flagship .. 1 mid-range. threads: the performance cores worth using; more only
  // adds heat. A chip that is not listed gets settings from its RAM and core speeds instead.
  // shortcut: tiers and thread counts come from each chip's core layout, not from measurements, upgrade after the phone test (NEXT.md 8.1).
  var CHIPS = [
    { re: /SM8850|canoe/i, name: "Snapdragon 8 Elite Gen 5", tier: 4, threads: 6 },
    { re: /SM8750|^sun$/i, name: "Snapdragon 8 Elite", tier: 4, threads: 6 },
    { re: /SM8650|pineapple/i, name: "Snapdragon 8 Gen 3", tier: 4, threads: 5 },
    { re: /SM8735/i, name: "Snapdragon 8s Gen 4", tier: 3, threads: 4 },
    { re: /SM8635|cliffs/i, name: "Snapdragon 8s Gen 3", tier: 3, threads: 4 },
    { re: /SM8550|kalama/i, name: "Snapdragon 8 Gen 2", tier: 3, threads: 4 },
    { re: /SM8475|cape/i, name: "Snapdragon 8+ Gen 1", tier: 3, threads: 4 },
    { re: /SM8450|taro/i, name: "Snapdragon 8 Gen 1", tier: 2, threads: 4 },
    { re: /SM7675|SM7635|SM7550|SM7475|SM7450|SM7435/i, name: "Snapdragon 7 series", tier: 2, threads: 4 },
    { re: /SM7[0-3]\d\d|SM6\d\d\d|SM4\d\d\d/i, name: "Snapdragon 4/6/7 series", tier: 1, threads: 4 },
    { re: /s5e9955|exynos ?2500/i, name: "Exynos 2500", tier: 4, threads: 6 },
    { re: /s5e9945|exynos ?2400/i, name: "Exynos 2400", tier: 3, threads: 6 },
    { re: /s5e9925|exynos ?2200/i, name: "Exynos 2200", tier: 2, threads: 4 },
    { re: /s5e8855|s5e8845|s5e8835|exynos ?1[345]80/i, name: "Exynos 1380/1480/1580", tier: 1, threads: 4 },
    { re: /laguna|tensor ?g5/i, name: "Google Tensor G5", tier: 4, threads: 6 },
    { re: /zumapro|tensor ?g4/i, name: "Google Tensor G4", tier: 3, threads: 4 },
    { re: /^zuma$|tensor ?g3/i, name: "Google Tensor G3", tier: 3, threads: 4 },
    { re: /gs201|tensor ?g2/i, name: "Google Tensor G2", tier: 2, threads: 4 },
    { re: /gs101|^tensor$/i, name: "Google Tensor", tier: 2, threads: 4 },
    { re: /MT6991|dimensity ?94/i, name: "Dimensity 9400", tier: 4, threads: 6 },
    { re: /MT6989|dimensity ?93/i, name: "Dimensity 9300", tier: 4, threads: 6 },
    { re: /MT6985|dimensity ?92/i, name: "Dimensity 9200", tier: 3, threads: 4 },
    { re: /MT6983|dimensity ?90/i, name: "Dimensity 9000", tier: 3, threads: 4 },
    { re: /MT6899|MT6897|MT6896|MT6895|dimensity ?8[1-4]/i, name: "Dimensity 8000 series", tier: 2, threads: 4 },
    { re: /dimensity/i, name: "Dimensity", tier: 1, threads: 4 },
    { re: /^MT6\d\d\d/i, name: "MediaTek", tier: 1, threads: 4 },
    { re: /kirin ?90[0-3]0|kirin9000/i, name: "Kirin 9000 series", tier: 2, threads: 4 },
    { re: /kirin/i, name: "Kirin", tier: 1, threads: 4 },
  ];

  /** The settings this phone gets. info: what LocalAI.info() returned. */
  function profile(info) {
    var i = info || {};
    var ram = Number(i.ramMb) || 0;
    var keys = [i.socModel, i.hardware, i.board].filter(function (s) { return typeof s === "string" && s; });
    var chip = null;
    for (var c = 0; c < CHIPS.length && !chip; c++) {
      for (var k = 0; k < keys.length; k++) if (CHIPS[c].re.test(keys[k])) { chip = CHIPS[c]; break; }
    }
    var freqs = Array.isArray(i.maxFreqsKHz) ? i.maxFreqsKHz.map(Number).filter(function (f) { return f > 0; }) : [];
    var top = freqs.length ? Math.max.apply(null, freqs) : 0;
    var fast = freqs.filter(function (f) { return f >= top * 0.75; }).length;
    var tier = chip ? chip.tier : ram >= 8000 ? 2 : ram >= 5500 ? 1 : 0;
    var threads = chip ? chip.threads : Math.max(2, Math.min(4, fast || 4));
    var models = (i.models || []).filter(function (m) { return ram >= m.minRamMb; });
    var wantBig = tier >= 3 && ram >= 7000;
    var rec = (wantBig && models.filter(function (m) { return m.id === "qwen3-1.7b"; })[0]) || models.filter(function (m) { return m.id === "qwen3-0.6b"; })[0] || null;
    var out = {
      chip: chip ? chip.name : "a chip we have no settings for",
      known: !!chip,
      tier: tier,
      threads: threads,
      // A new phone with 12 GB (about 11,000 MB as Android counts it) gets the largest window the app allows: working through
      // files needs the room. For Qwen3 1.7B the window takes about 0.9 GB then.
      ctx: tier >= 3 && ram >= 10500 ? 8192 : ram >= 7000 ? 4096 : 2048,
      maxTokens: tier >= 3 && ram >= 10500 ? 1024 : tier >= 3 ? 512 : 384,
      models: models,
      recommended: rec ? rec.id : null,
      problem: null,
    };
    if (i.failed) out.problem = "Could not check this phone (" + i.failed + "). Open On phone again to try again.";   // not proof it is unsupported
    else if (!i.available) out.problem = "This phone cannot run Local AI: it needs a 64-bit ARM processor.";
    else if (!models.length) out.problem = "This phone has too little memory for the smallest model (it needs about 3 GB of RAM).";
    return out;
  }

  var GB = function (bytes) { return (bytes / 1e9).toFixed(bytes < 1e9 ? 2 : 1) + " GB"; };
  var ACCEPT_KEY = "arcflare-localai-accepted-v1";

  function el(tag, cls, text, attrs) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    if (attrs) for (var a in attrs) n.setAttribute(a, attrs[a]);
    return n;
  }
  function btn(text, cls, onClick) {
    var b = el("button", "btn " + (cls || "outline"), text, { type: "button" });
    b.addEventListener("click", onClick);
    return b;
  }
  // Icons: 24px grid, 2px stroke, drawn in currentColor, like app.js's set (paths are constants).
  var ICONS = {
    send: ["M12 19V5", "M5 12l7-7 7 7"],
    stop: ["M7 7h10v10H7z"],
    plus: ["M12 5v14", "M5 12h14"],
    options: ["M4 6h10", "M18 6h2", "M4 12h4", "M12 12h8", "M4 18h12", "M20 18h0", "M16 4v4", "M10 10v4", "M18 16v4"],
    file: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z", "M14 2v6h6"],
    monitor: ["M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z", "M8 21h8", "M12 17v4"],
    update: ["M12 4v11", "M7 10l5 5 5-5", "M5 20h14"],
    undo: ["M9 14L4 9l5-5", "M4 9h10a6 6 0 0 1 0 12h-3"],
    storage: ["M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z", "M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6", "M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"],
  };
  function icon(name) {
    var NS = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "ico");
    svg.setAttribute("aria-hidden", "true");
    ICONS[name].forEach(function (d) { var p = document.createElementNS(NS, "path"); p.setAttribute("d", d); svg.append(p); });
    return svg;
  }
  function iconBtn(name, label, cls, onClick) {
    var b = el("button", cls || "local-icon-btn", null, { type: "button", "aria-label": label });
    b.append(icon(name));
    b.addEventListener("click", onClick);
    return b;
  }

  // ---- Markdown-lite, shared with app.js's chat: paragraphs, headings, lists, quotes, rules, `code`, ``` blocks ```,
  // **bold** and *italic*. Model text only ever goes into elements made here, through text nodes: never innerHTML.
  function mk(tag, cls, kids, attrs) {
    var n = el(tag, cls, null, attrs);
    (kids || []).forEach(function (k) { if (k != null) n.append(k); });
    return n;
  }
  // Code wins: nothing inside backticks is styled. Bold and italic may hold code and each other.
  var INLINE_RE = /`([^`\n]+)`|\*\*(?=\S)([^\n]{0,1000}?\S)\*\*|__(?=\S)([^\n]{0,1000}?\S)__|(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])|(?<![\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w])/g;
  function inlineNodes(text, depth) {
    var out = [], re = new RegExp(INLINE_RE.source, "g"), last = 0, m;
    var d = depth || 0;
    var inner = function (s) { return d < 3 ? inlineNodes(s, d + 1) : [document.createTextNode(s)]; };
    while ((m = re.exec(text))) {
      if (m.index > last) out.push(document.createTextNode(text.slice(last, m.index)));
      if (m[1] != null) out.push(el("code", "", m[1]));
      else if (m[2] != null || m[3] != null) out.push(mk("strong", "", inner(m[2] != null ? m[2] : m[3])));
      else out.push(mk("em", "", inner(m[4] != null ? m[4] : m[5])));
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push(document.createTextNode(text.slice(last)));
    return out;
  }
  function markdown(container, text) {
    var nodes = [], lines = String(text).split("\n"), para = [], i = 0;
    var rule = /^\s*([-*_])(\s*\1){2,}\s*$/;
    function flush() { if (para.length) { nodes.push(mk("p", "", inlineNodes(para.join("\n")))); para = []; } }
    while (i < lines.length) {
      var fence = /^\s*```\s*([\w+#.-]*)\s*$/.exec(lines[i]);
      if (fence) {
        flush();
        var code = [];
        i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
        i++;   // the closing fence (or the end, while the block is still streaming)
        nodes.push(mk("div", "codeblock", [fence[1] ? el("div", "lang", fence[1]) : null, mk("pre", "", [el("code", "", code.join("\n"))], { tabindex: "0" })]));
        continue;
      }
      var head = /^\s{0,3}(#{1,6})\s+([^\n]*)$/.exec(lines[i]);
      if (head) {
        // Drop the closing hashes by hand: `(.*?)\s*#*\s*$` backtracks cubically on a long run of spaces.
        var h = head[2].trimEnd(), e = h.length;
        while (e > 0 && h[e - 1] === "#") e--;
        flush(); nodes.push(mk("p", "md-h md-h" + Math.min(head[1].length, 3), inlineNodes(h.slice(0, e).trimEnd()))); i++; continue;
      }
      // A list: consecutive "- item" / "1. item" lines (a line that does not start a new item continues the last one).
      var bullet = /^\s*([-*+]|\d{1,3}[.)])\s+(.*)$/;
      var first = bullet.exec(lines[i]);
      if (first && !rule.test(lines[i])) {
        flush();
        var ordered = /\d/.test(first[1]), items = [];
        while (i < lines.length && lines[i].trim()) {
          var b = bullet.exec(lines[i]);
          if (b && /\d/.test(b[1]) === ordered) items.push(b[2]);
          else if (b || !items.length) break;
          else items[items.length - 1] += "\n" + lines[i].trim();
          i++;
        }
        var start = ordered ? parseInt(first[1], 10) : 1;
        nodes.push(mk(ordered ? "ol" : "ul", "md-list", items.map(function (t) { return mk("li", "", inlineNodes(t)); }), ordered && start !== 1 ? { start: String(start) } : null));
        continue;
      }
      if (/^\s*>/.test(lines[i])) {
        flush();
        var q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ""));
        nodes.push(mk("blockquote", "md-quote", inlineNodes(q.join("\n"))));
        continue;
      }
      if (rule.test(lines[i])) { flush(); nodes.push(el("hr", "md-hr")); i++; continue; }
      if (!lines[i].trim()) flush(); else para.push(lines[i]);
      i++;
    }
    flush();
    container.replaceChildren.apply(container, nodes);
  }

  /**
   * The paired computer's model over the hub's /api/phone-chat. api(method, path, body) rejects with { status, message }.
   * Returns { status() -> { model, arcs }, or null when it cannot be used; chat({ messages, maxTokens, arc, tools }, onText,
   * onWait) -> {} or { error: "TOO_LONG" }; stop(); prover() -> { version } of the computer's ArcProof (null: none there), or
   * null; check(source) -> { proven, version, problems, text } (lib/hub/arcpcheck.js) }.
   */
  function computerModel(api) {
    var job = null, run = 0;
    function end(id) { api("POST", "/api/phone-chat/" + id + "/stop").catch(function () { /* it ends by itself */ }); }
    return {
      status: async function () { try { return await api("GET", "/api/phone-chat"); } catch (e) { return null; } },
      prover: async function () { try { return await api("GET", "/api/arcproof-check"); } catch (e) { return null; } },
      check: function (source) { return api("POST", "/api/arcproof-check", { source: source }); },
      stop: function () { run++; if (job) end(job); job = null; },
      chat: async function (o, onText, onWait) {
        var mine = ++run, id, at = 0;
        onWait("Waiting for your computer...");
        try { id = (await api("POST", "/api/phone-chat", o)).id; }
        catch (e) { if (e && e.status === 413) return { error: "TOO_LONG" }; throw e; }
        if (mine !== run) { end(id); return {}; }
        job = id;
        for (;;) {
          var r;
          try { r = await api("GET", "/api/phone-chat/" + id + "?after=" + at + "&wait=8"); }
          catch (e) { if (mine !== run) return {}; job = null; throw e; }
          if (mine !== run) return {};
          if (r.text) { at += r.text.length; onText(r.text); }
          else if (!r.done && !at) onWait(r.loading != null ? "Your computer loads its model: " + r.loading + "%" : r.thinking ? "Thinking..." : "Waiting for your computer...");
          if (r.done) {
            job = null;
            if (r.error === "TOO_LONG") return { error: "TOO_LONG" };
            if (r.error) throw new Error("Your computer: " + r.error);
            return {};
          }
        }
      },
    };
  }

  function accepted() { try { return localStorage.getItem(ACCEPT_KEY) === "1"; } catch (e) { return false; } }
  function setAccepted(v) { try { if (v) localStorage.setItem(ACCEPT_KEY, "1"); else localStorage.removeItem(ACCEPT_KEY); } catch (e) { /* the notice shows again */ } }

  /**
   * Draws Local AI into `root`. native: ArcFlareNative.localAI() (or a fake in tests). files: ArcFlareNative.phoneFiles()
   * in the agent build, else null. mcp: { tools(), call(server, tool, args) }, the computer's switched-on MCP tools through
   * the hub (an owner signed in to it), else null. update: opens "Update the app", or null. computer: computerModel(), or
   * null; offered in the agent build only, and used only for a chat the person picked it for. Returns { refresh() }.
   * Nothing is downloaded or loaded until the person asks; the notice comes before the first download.
   */
  function mount(root, native, files, mcp, update, computer) {
    var PA = window.ArcFlarePhoneAgent, AR = window.ArcFlarePhoneArcs;
    var canTools = !!(files && PA);
    var st = { use: null, computer: null, info: null, prof: null, view: "home", chat: [], busy: false, progress: null, error: "", loadedId: null, pick: null, draft: "", skip: 0, folders: [], mcpTools: [], pending: null, stopped: false, sheet: false, live: null, allow: { look: {}, change: {} }, changes: [],
      arc: "arc-pocket", computerArc: "", prover: null };   // the phone's Arc; the computer's ("" for none); its ArcProof

    var sheetEl = null;
    native.on("progress", function (p) { st.progress = p; if (st.view === "download") draw(); });

    async function refresh() {
      try { st.info = await native.info(); } catch (e) { st.info = { available: false, models: [], failed: e.message || String(e) }; }
      st.prof = profile(st.info);
      st.loadedId = st.info.loaded || null;
      if (!st.pick) st.pick = st.prof.recommended;
      if (canTools) {
        try { st.folders = (await files.folders()).folders || []; } catch (e) { st.folders = []; }
      }
      // Not signed in as an owner, or no server switched on: no computer tools, the chat still works.
      if (mcp && PA) {
        try { st.mcpTools = (await mcp.tools()) || []; } catch (e) { st.mcpTools = []; }
      }
      draw();
      if (computer) findComputer();
    }

    // Not waited for: a computer that is off must not hold up the phone's own chat. Only screens that offer it are redrawn.
    async function findComputer() {
      var had = !!st.computer;
      st.computer = await computer.status();
      if (st.computer && computer.prover) st.prover = await computer.prover();
      if (had !== !!st.computer && !st.busy && (st.sheet || st.prof.problem || st.view === "notice" || (st.view === "home" && !downloaded().length && !onComputer()))) draw();
    }

    // The model the chat uses: the one the person picked for it, else the one in memory, else the suggested one, else any
    // downloaded one. With a folder shared, a model that can use tools comes first (PA.MODELS: the smallest one cannot).
    function useModel() {
      if (onComputer()) return "computer";
      var have = downloaded().filter(function (m) { return arc().models.indexOf(m.id) !== -1; });
      if (!have.length) have = downloaded();
      if (!have.length) return null;
      if (have.some(function (m) { return m.id === st.use; })) return st.use;
      var able = wantTools() ? have.filter(function (m) { return PA.MODELS.indexOf(m.id) !== -1; }) : [];
      if (able.some(function (m) { return m.id === st.loadedId; })) return st.loadedId;
      if (able.length) return able.some(function (m) { return m.id === st.prof.recommended; }) ? st.prof.recommended : able[0].id;
      if (have.some(function (m) { return m.id === st.loadedId; })) return st.loadedId;
      return have.some(function (m) { return m.id === st.prof.recommended; }) ? st.prof.recommended : have[0].id;
    }
    // The Arc of the chat on this phone, and the name of whoever answers.
    function arc() { return AR.find(st.arc); }
    function computerArc() { return ((st.computer && st.computer.arcs) || []).filter(function (a) { return a.id === st.computerArc; })[0] || null; }
    function who() { return !onComputer() ? arc().name : computerArc() ? shown(computerArc().name) : "Arc Pocket"; }
    // The language of the programs in this chat ("arcproof", "other"), or null when none was asked for.
    function programs() { return AR.programs(st.chat.filter(function (m) { return m.role === "user" && !m.kind; }).map(function (m) { return m.content; }), onComputer() ? false : arc().programs); }
    // ArcProof's guide goes with the question when a program is asked for. The smallest model cannot work with it (measured), and its window has no room.
    function guide() { return programs() === "arcproof" && useModel() !== "qwen3-0.6b" && base().ctx >= 4096 ? AR.GUIDE : ""; }
    function thinks() { return !onComputer() && !!arc().think && !toolsOn(); }
    // The window and the longest answer. A program or an answer with thinking needs more room than a few sentences.
    function mem() {
      var b = base();
      return { ctx: b.ctx, maxTokens: Math.max(b.maxTokens, thinks() ? Math.min(2048, b.ctx / 2) : guide() ? 800 : 0) };
    }
    // The biggest model takes 2.5 GB before its window: it gets the one it was tested with.
    function base() { return onComputer() ? { ctx: 8192, maxTokens: 2048 } : useModel() === "qwen3-4b" ? { ctx: Math.min(4096, st.prof.ctx), maxTokens: Math.min(512, st.prof.maxTokens) } : st.prof; }
    // Chosen for this chat, and it stays chosen when the computer goes away: then the answer fails and says so. A chat
    // never changes to or from the computer by itself.
    function onComputer() { return st.use === "computer"; }
    function modelName() { return st.computer && st.computer.model ? shown(st.computer.model) : "Your computer's model"; }
    // Something for tools to work on: a shared folder, or a computer tool through the hub.
    function wantTools() { return (canTools && st.folders.length > 0) || (!!PA && st.mcpTools.length > 0); }
    function toolsOn() { return wantTools() && (onComputer() || PA.MODELS.indexOf(useModel()) !== -1); }
    // What the person allowed ahead counts for one chat, one folder and one model.
    function askAgain() { st.allow = { look: {}, change: {} }; }
    // Why shared folders cannot be used right now, or "".
    function toolsProblem() {
      if (!canTools || toolsOn()) return "";
      var need = (st.info.models || []).filter(function (m) { return PA.MODELS.indexOf(m.id) !== -1; })[0];
      if (!need) return "";
      if (!st.prof.models.some(function (m) { return m.id === need.id; })) return "This phone has too little memory for " + need.name + ", the model that can use files, so " + who() + " cannot use files here.";
      return who() + " can only use files with " + need.name + ": in our tests the smaller model could not read or list them. " + (need.downloaded ? "Choose it in Chat options." : "Download it in Models and storage.");
    }

    function downloaded() { return ((st.info && st.info.models) || []).filter(function (m) { return m.downloaded; }); }
    function model(id) { return ((st.info && st.info.models) || []).filter(function (m) { return m.id === id; })[0]; }

    function settingsLine() {
      var p = st.prof;
      return "Picked for this phone (" + p.chip + (st.info.ramMb ? ", " + Math.round(st.info.ramMb / 1024) + " GB RAM" : "") + "): " +
        p.threads + " processor threads, a " + mem().ctx.toLocaleString("en") + "-token memory.";
    }

    function draw() {
      var chatting = !!st.info && st.view === "home" && (onComputer() || (!st.prof.problem && downloaded().length > 0));
      root.classList.toggle("is-chat", chatting);
      root.replaceChildren();
      if (sheetEl) { sheetEl.remove(); sheetEl = null; }
      st.live = null;
      if (!st.info) { root.append(el("p", "dev-meta", "Looking at this phone...")); return; }
      if (chatting) return drawChat();
      var head = el("div", "local-head");
      head.append(el("img", "panda", null, { src: (root.dataset.assets || "assets/") + "panda-phone.png", alt: "", width: "96", height: "75" }));
      head.append(el("h2", "dev-name", "AI on this phone"));
      root.append(head);
      if (st.error) { root.append(el("p", "banner error", st.error, { role: "alert" })); }
      if (st.view === "files" && canTools) return drawFiles();
      if (st.view === "changes" && canTools) return drawChanges();
      if (st.prof.problem) { root.append(el("p", "dev-meta", st.prof.problem)); if (st.computer) root.append(computerCard()); return; }
      if (st.view === "download") return drawDownload();
      if (st.view === "manage") return drawManage();
      drawNotice();
    }

    function computerNote() { return canTools ? "What you type in that chat, and the text of files " + who() + " reads for it, goes to your computer. ArcFlare there does not save it. The files stay on the phone, and you still see every change first." : "What you type in that chat goes to your computer. ArcFlare there does not save it."; }
    // Without a model on the phone, or on a phone too small for one: the computer's model answers.
    function computerCard() {
      var box = el("div", "card local-card");
      box.append(el("p", "dev-name", "Or use your computer's model"), el("p", "", "Nothing to download; your computer must be on. " + computerNote()));
      box.append(btn("Chat with your computer's model", "outline block", function () { st.view = "home"; pickModel("computer"); }));
      return box;
    }

    // ---- the notice: what it costs, before anything is downloaded
    function arcNames(id) { return AR.ARCS.filter(function (a) { return a.models.indexOf(id) !== -1; }).map(function (a) { return a.name; }).join(", "); }
    function drawNotice() {
      var box = el("div", "card local-card");
      box.append(el("p", "", "Chat with ArcFlare's Arcs, running on this phone. They work with no computer and no internet once their model is downloaded. Nothing you type leaves the phone."));
      box.append(el("p", "dev-name", "Before you download"));
      var m = model(st.pick) || model(st.prof.recommended);
      var ul = el("ul", "local-warn");
      [
        "Size: " + (m ? m.name + " is a " + GB(m.size) + " download" : "the model is a large download") + " and takes that much storage until you delete it here (Models and storage). The engine that runs it is part of the app (about 17 MB) and goes when you uninstall ArcFlare." + " Use Wi-Fi if you pay for mobile data.",
        "Heat and battery: while it answers, the model keeps the processor fully busy. The phone gets warm, the battery drains faster, and Android may slow the phone down to cool it. Long answers and long chats make this worse. Do not use it while the phone is charging in a hot place.",
        "Speed: answers come a few words at a time, slower on older phones, and other apps can feel slower while it runs. We have not measured speeds on real phones yet.",
        "Memory: the model stays in memory while you chat; Android may close other apps to make room.",
        "Mistakes: small models get facts wrong and make things up with confidence. Do not rely on them for medical, legal, money or safety questions.",
      ].forEach(function (t) { ul.append(el("li", "", t)); });
      box.append(ul);
      if (st.prof.models.length > 1) {
        var group = el("div", "local-models");
        st.prof.models.forEach(function (x) {
          var id = "lm-" + x.id;
          var row = el("label", "local-model", null, { for: id });
          var r = el("input", "", null, { type: "radio", name: "lm-pick", id: id, value: x.id });
          r.checked = x.id === st.pick;
          r.addEventListener("change", function () { st.pick = x.id; draw(); });
          row.append(r, el("span", "", x.name + " (" + GB(x.size) + ")" + (x.id === st.prof.recommended ? ", suggested for this phone" : "") + ", for " + arcNames(x.id) + ". Licence: " + x.license + "."));
          group.append(row);
        });
        box.append(group);
      }
      box.append(el("p", "dev-meta sub", settingsLine()));
      var agree = el("label", "local-agree");
      var cb = el("input", "", null, { type: "checkbox", id: "lm-agree" });
      cb.checked = accepted();
      agree.append(cb, el("span", "", "I understand the size, heat, battery and accuracy limits above."));
      box.append(agree);
      var go = btn(m ? "Download " + m.name + " (" + GB(m.size) + ")" : "Download", "primary block", async function () {
        if (!cb.checked) { st.error = "Tick the box first: the download is large."; draw(); return; }
        setAccepted(true);
        await startDownload(st.pick);
      });
      box.append(go);
      if (downloaded().length) box.append(btn("Back to the chat", "outline block", function () { st.view = "home"; draw(); }));
      box.append(btn("Models and storage", "outline block", function () { st.view = "manage"; refresh(); }));
      if (update) box.append(btn("Update the app", "outline block", update));
      root.append(box);
      if (st.computer) root.append(computerCard());
    }

    async function startDownload(id) {
      st.error = ""; st.view = "download"; st.progress = { id: id, done: 0, total: (model(id) || {}).size || 1 }; draw();
      try { await native.download(id); st.view = "home"; }
      catch (e) { st.error = e.message || String(e); st.view = "notice"; }
      await refresh();
    }

    function drawDownload() {
      var p = st.progress || { done: 0, total: 1 };
      var box = el("div", "card local-card");
      var pct = Math.floor((p.done / p.total) * 100);
      box.append(el("p", "dev-name", "Downloading " + ((model(p.id) || {}).name || "the model") + ": " + pct + "%"));
      var bar = el("progress", "load-bar", null, { max: "100" });
      bar.value = pct;
      box.append(bar);
      box.append(el("p", "dev-meta", GB(p.done) + " of " + GB(p.total) + ", from the model's own page on Hugging Face. Keep the app open."));
      box.append(btn("Cancel", "outline block", function () { native.cancelDownload(); }));
      root.append(box);
    }

    // ---- models and storage: see what is on the phone, delete any of it
    function drawManage() {
      var box = el("div", "card local-card");
      box.append(el("p", "dev-name", "Models and storage"));
      box.append(el("p", "dev-meta", "Models are kept in this app's own storage. Deleting one frees its space at once. Free space on the phone: " + GB((st.info.freeDiskMb || 0) * 1048576) + "."));
      (st.info.models || []).forEach(function (x) {
        var row = el("div", "local-row");
        row.append(el("span", "", x.name + ", " + GB(x.size) + (x.downloaded ? " on this phone" : x.partial ? ", part of a stopped download" : ", not downloaded") + (x.id === st.loadedId ? ", in use" : "")));
        if (x.downloaded || x.partial) row.append(btn("Delete", "danger sm", async function () {
          try { await native.remove(x.id); if (st.loadedId === x.id) { st.chat = []; st.skip = 0; } } catch (e) { st.error = e.message || String(e); }
          await refresh();
        }));
        else if (st.prof.models.some(function (m) { return m.id === x.id; })) row.append(btn("Download", "outline sm", function () { st.pick = x.id; st.view = "notice"; draw(); }));
        box.append(row);
      });
      if (downloaded().length || (st.info.models || []).some(function (x) { return x.partial; })) {
        box.append(btn("Delete all Local AI data", "danger block", async function () {
          try {
            await native.unload();
            for (var d = st.info.models || [], j = 0; j < d.length; j++) await native.remove(d[j].id);
            st.chat = []; st.skip = 0; setAccepted(false);
          } catch (e) { st.error = e.message || String(e); }
          await refresh();
        }));
      }
      box.append(el("p", "dev-meta sub", "To remove everything, including the engine, uninstall ArcFlare in Android's settings."));
      if (update) box.append(btn("Update the app", "outline block", update));
      box.append(btn("Back", "outline block", function () { st.view = "home"; draw(); }));
      root.append(box);
    }

    // ---- the files Arc Pocket may use (agent build only): the warning comes before any folder is shared
    function drawFiles() {
      var box = el("div", "card local-card");
      box.append(el("p", "dev-name", "Files " + who() + " may use"));
      box.append(el("p", "", "Share a folder and " + who() + " can look for files in it, read them, write and change text files, and move, copy or delete. You see every change before it happens, and you can undo it."));
      if (toolsProblem()) box.append(el("p", "banner", toolsProblem()));
      box.append(el("p", "dev-name", "Before you share a folder"));
      var ul = el("ul", "local-warn");
      [
        "It can list, search and read every file in the folder you pick, and in the folders inside it. What it reads becomes part of this chat, on this phone. Nothing is sent anywhere, unless you pick your computer's model for a chat: then it goes to your computer.",
        "Share a folder for reading only and it cannot change anything there: Android itself refuses it.",
        "Before a change you see what goes out and what comes in. The app keeps the old text and deleted files for undo: the last 100 changes, at most 300 MB; older ones go. Uninstalling the app removes them too.",
        "Small models misread things and make mistakes. Read what it wants to do before you allow it.",
        "Pick a folder made for this. Do not share Downloads, Documents, or a folder with private papers.",
        "You can stop sharing a folder here at any time. Android may also list it under this app's permissions.",
      ].forEach(function (t) { ul.append(el("li", "", t)); });
      box.append(ul);
      async function act(fn) {
        st.error = "";
        try { await fn(); } catch (e) { st.error = message(e); }
        askAgain();
        await refresh();
      }
      st.folders.forEach(function (f) {
        var row = el("div", "local-row");
        row.append(el("span", "", f.name + (f.write === false ? ", reading only" : ", reading and writing")));
        if (f.write !== false) row.append(btn("Reading only", "outline sm", function () { act(function () { return files.readOnly(f.id); }); }));
        row.append(btn("Stop sharing", "danger sm", function () { act(function () { return files.forget(f.id); }); }));
        box.append(row);
      });
      if (!st.folders.length) box.append(el("p", "dev-meta", "No folder is shared."));
      var agree = el("label", "local-agree");
      var cb = el("input", "", null, { type: "checkbox", id: "lf-agree" });
      agree.append(cb, el("span", "", "I understand what " + who() + " can do in a folder I share."));
      box.append(agree);
      function pick(write) {
        return function () {
          if (!cb.checked) { st.error = "Tick the box first."; draw(); return; }
          act(function () { return files.pickFolder(write); });
        };
      }
      box.append(btn("Choose a folder", "primary block", pick(true)));
      box.append(btn("Choose a folder, reading only", "outline block", pick(false)));
      box.append(btn("Changes and bin", "outline block", openChanges));
      box.append(btn("Back to the chat", "outline block", function () { st.view = "home"; draw(); }));
      root.append(box);
    }

    // ---- what Arc Pocket changed: undo one change, or empty the bin
    var DID = { "new": "Made ", edit: "Changed ", folder: "Made the folder ", move: "Moved ", copy: "Copied to ", "delete": "Deleted " };
    async function openChanges() {
      st.view = "changes";
      try { st.changes = (await files.changes()).changes || []; } catch (e) { st.changes = []; st.error = message(e); }
      draw();
    }
    // Takes one change back; the chat's own line for it says so too, and the model is told with the next question.
    async function undo(id) {
      st.error = "";
      try {
        await files.undo(id);
        st.chat.forEach(function (m) { if (m.change === id) { m.change = null; m.note += " (undone)"; m.content = PA.response("The person undid this step: " + m.note + "."); } });
      } catch (e) { st.error = "Not undone: " + message(e) + "."; }
    }
    function drawChanges() {
      var box = el("div", "card local-card");
      box.append(el("p", "dev-name", "Changes and bin"));
      box.append(el("p", "dev-meta", "What the AI changed in your folders, newest first. Undo puts back the old text, the old place or the deleted file. It never overwrites what you changed since."));
      st.changes.forEach(function (c) {
        var row = el("div", "local-row");
        var f = st.folders.filter(function (x) { return x.id === c.tree; })[0];
        row.append(el("span", "", (DID[c.kind] || "") + shown(c.path) + (c.path2 ? " to " + shown(c.path2) : "") + (f ? " in " + f.name : "") + ", " + new Date(c.at).toLocaleString()));
        row.append(btn("Undo", "outline sm", async function () { await undo(c.id); await openChanges(); }));
        box.append(row);
      });
      if (!st.changes.length) box.append(el("p", "dev-meta", "Nothing to undo."));
      else box.append(btn("Empty the bin and forget these changes", "danger block", async function () {
        st.error = "";
        try { await files.forgetChanges(); st.chat.forEach(function (m) { m.change = null; }); } catch (e) { st.error = message(e); }
        await openChanges();
      }));
      box.append(btn("Back to the chat", "outline block", function () { st.view = "home"; draw(); }));
      root.append(box);
    }
    function message(e) { return e && e.message ? e.message : String(e); }
    // Names and file text as they are drawn: invisible characters and ones that turn the text around are written out.
    function shown(t) { return PA ? PA.visible(t) : t; }

    // The card that asks the person before a tool call runs. p: { d, done }.
    function approveCard(p) {
      var d = p.d;
      var card = el("div", "card local-approve", null, { role: "group", "aria-label": who() + " asks to use a tool" });
      card.append(el("p", "dev-name", who() + " wants to:"));
      card.append(el("p", "", shown(d.title)));
      if (d.detail) card.append(el("p", "dev-meta", shown(d.detail)));
      if (d.body) card.append(el("pre", "local-pre", d.body));
      if (d.out) card.append(el("p", "local-diff-name", "Goes out"), el("pre", "local-pre is-out", shown(d.out)));
      if (d["in"]) card.append(el("p", "local-diff-name", d.isNew ? "The text" : "Comes in"), el("pre", "local-pre is-in", shown(d["in"])));
      function decide(ok) { st.pending = null; draw(); p.done(ok); }
      var choices = el("div", "local-send");
      choices.append(btn("Allow", "primary", function () { decide(true); }), btn("Do not allow", "outline", function () { decide(false); }));
      card.append(choices);
      // Only looking, new files and edits: every other change is asked for each time (PA.allowed).
      var ahead = d.kind === "look" ? "look" : d.easy ? "change" : null;
      if (ahead) card.append(btn(ahead === "look" ? "Allow, and do not ask again to look in " + d.folder.name + " in this chat" : "Allow, and do not ask again for new files and edits in " + d.folder.name + " in this chat", "outline local-ahead", function () {
        st.allow[ahead][d.folder.id] = true;
        decide(true);
      }));
      card.append(btn("Stop", "outline local-ahead", function () { stop(); decide(false); }));
      return card;
    }
    // Ends the whole answer: the text being written, a search that is running, and the steps after it.
    function stop() {
      st.stopped = true;
      if (onComputer()) computer.stop(); else native.stop();
      if (canTools && files.stopFind) files.stopFind();
    }

    // ---- the chat: a header, the messages, and the composer pinned under them
    // How full the model's memory is, in percent, or null without the agent module that estimates it.
    function memoryUsed() { return PA ? Math.min(100, Math.round((PA.size(messages()) / mem().ctx) * 100)) : null; }

    // The suggestions on an empty chat; the tool ones only when those tools can be used now.
    function suggestions() {
      var a = onComputer() ? null : arc();
      if (a && a.programs) return ["Write a program that turns minutes into hours and minutes", "Write a program that prints the larger of two numbers", "What is ArcProof?"];
      if (a && a.think) return ["A train leaves at 14:35 and arrives at 17:10. How long is the trip?", "Is it cheaper to buy 3 for 10 or 5 for 16?", "Help me weigh two options"];
      var out = ["What can you do?"];
      if (toolsOn() && st.folders.length) out.push("List the files in my shared folder");
      if (toolsOn() && st.mcpTools.length) out.push("What time is it on my computer?");
      out.push("Help me write a short message", "Explain something simply");
      return out.slice(0, 4);
    }

    // The computer is picked for one chat: the next one is on the phone again, if the phone has a model.
    function newChat(keep) { if (!st.busy) { if (keep !== true && onComputer() && downloaded().length && !st.prof.problem) { st.use = null; st.computerArc = ""; } st.chat = []; st.skip = 0; st.sheet = false; askAgain(); draw(); } }
    // Another model starts a new chat: what one model was told and allowed is not handed to the next.
    function pickModel(id) {
      if (st.busy || id === useModel()) return;
      newChat();
      st.use = id;
      if (id !== "computer" && arc().models.indexOf(id) === -1) st.arc = "arc-pocket";
      draw();
    }
    // Another Arc too. One that needs a model this phone does not have yet goes to its download first.
    function pickArc(id) {
      if (st.busy) return;
      if (onComputer()) { newChat(true); st.computerArc = id; return draw(); }
      var a = AR.find(id), now = useModel();
      newChat();
      st.arc = a.id;
      if (a.models.indexOf(now) === -1) {
        st.use = null;
        if (!downloaded().some(function (m) { return a.models.indexOf(m.id) !== -1; })) { st.pick = smallest(a).id; st.view = "notice"; }
      }
      draw();
    }
    // The smallest model of this phone that an Arc runs on, or undefined when the phone has too little memory for all.
    function smallest(a) { return st.prof.models.filter(function (m) { return a.models.indexOf(m.id) !== -1; })[0]; }

    // One message. Arc Pocket's text is drawn as markdown-lite; the person's text stays exactly as typed.
    function bubble(m, last) {
      if (m.kind === "tool") {
        var t = el("div", "local-msg tool");
        t.append(icon(m.mcp ? "monitor" : "file"), el("span", "", shown(m.note)));
        if (m.change) t.append(btn("Undo", "outline sm", async function () { if (st.busy) return; await undo(m.change); draw(); }));
        return t;
      }
      if (m.role === "user") return el("div", "local-msg user bubble", m.content);
      var a = el("div", "local-msg assistant bubble agent");   // the computer chat's bubbles (style.css .bubble)
      if (!m.content && last && st.busy) {
        a.classList.add("typing");
        a.setAttribute("aria-label", who() + " is writing");
        a.append(el("span"), el("span"), el("span"));
      } else {
        markdown(a, m.content || "...");
        if (!(last && st.busy)) programTools(a, m);
      }
      if (last && st.busy) st.live = a;
      return a;
    }

    // ---- programs in an answer. "Proven" stands under one only when the compiler on the person's computer said so.
    function programTools(a, m) {
      var made = AR.blocks(m.content), boxes = a.querySelectorAll(".codeblock");
      if (made.length !== boxes.length) return;
      made.forEach(function (b, i) {
        if (!b.arcproof) return;
        var c = (m.checks || {})[b.code], row = el("div", "local-proof"), say = el("p", "local-proof-state"), acts = el("div", "local-proof-acts");
        var can = st.prover && st.prover.version;
        if (c && c.busy) say.textContent = "Your computer is checking it...";
        else if (c && c.proven) {
          row.classList.add("is-proven");
          say.textContent = "Proven by ArcProof " + shown(c.version) + " on your computer. " + (/^\s*ensures\b/m.test(b.code) ? "It keeps what its ensures lines promise, for every input. Whether they say what you want, you decide." : "No calculation or index in it can go wrong. It has no ensures lines, so nothing is proven about its results: try it out.");
        } else if (c && c.problems) {
          row.classList.add("is-refused");
          var p = c.problems[0];
          say.textContent = "Not proven. " + (p ? "Line " + p.line + ": " + shown(p.text) + " (" + shown(p.code) + ")." : "") + (c.gaveUp ? " " + who() + " could not repair it in " + AR.MAX_REPAIRS + " tries." + (onComputer() ? "" : " A larger model may do better, such as your computer's.") : "");
        } else say.textContent = "Not checked." + (c && c.error ? " " + shown(c.error) : can ? " Your computer can check it: only the text of the program goes there, and it is not run." : st.prover ? " Your computer can check programs when ArcProof is installed there: arcflare arcproof." : " The ArcProof compiler runs on a computer, not on a phone. Signed in to yours as an owner, you can check it here.");
        if (can && !(c && (c.busy || c.proven || c.problems))) acts.append(btn("Check on your computer", "outline sm", function () { if (!st.busy) check(m, b.code); }));
        if (can && c && c.problems && !c.proven && !c.gaveUp && m === lastAnswer()) {
          say.textContent += " " + who() + " can repair it, in up to " + AR.MAX_REPAIRS + " tries; each version goes to your computer.";
          acts.append(btn("Repair and check again", "outline sm", function () { if (!st.busy) repair(m, b.code); }));
        }
        if (canTools) st.folders.filter(function (f) { return f.write !== false; }).slice(0, 3).forEach(function (f) {
          acts.append(btn("Save in " + f.name, "outline sm", function () { if (!st.busy) save(f, b.code); }));
        });
        row.append(say);
        if (acts.childNodes.length) row.append(acts);
        boxes[i].append(row);
      });
    }
    function lastAnswer() { return st.chat.filter(function (m) { return m.role === "assistant"; }).pop(); }

    async function check(m, code) {
      m.checks = m.checks || {};
      m.checks[code] = { busy: true };
      draw();
      try { m.checks[code] = await computer.check(code); } catch (e) { m.checks[code] = { error: message(e) }; }
      draw();
      return m.checks[code];
    }
    // The model gets the compiler's words and writes the program again; each version is checked. The person started it, and Stop ends it.
    async function repair(m, code) {
      for (var n = 1; ; n++) {
        var bad = m.checks[code];
        if (!bad.problems || bad.proven) return;
        if (n > AR.MAX_REPAIRS) { bad.gaveUp = true; return draw(); }
        var p = bad.problems[0];
        await ask(useModel(), AR.repair(bad.text), "ArcProof refused the program" + (p ? ": " + p.text : "") + ". Repair " + n + " of " + AR.MAX_REPAIRS);
        if (st.error || st.stopped) return;
        m = lastAnswer();
        var next = AR.blocks(m.content).filter(function (b) { return b.arcproof; })[0];
        if (!next) return;
        code = next.code;
        st.busy = true;
        await check(m, code);
        st.busy = false;
        draw();
        if (st.stopped) return;
      }
    }
    // The person saves a program: the same card, the same undo and the same limits as when a tool writes a file.
    async function save(f, code) {
      st.busy = true; st.error = "";
      try {
        var d = await PA.look(PA.describe({ name: "write_file", args: { folder: f.name, path: AR.fileName(code), content: code.replace(/\n*$/, "\n") } }, [f]), files);
        if (!d.ok) throw new Error(d.error);
        if (await approve(d)) {
          var r = await PA.run(d, files, readLimit());
          if (r.failed) throw new Error(r.text);
          st.chat.push({ role: "user", kind: "tool", content: PA.response("The person saved the program: " + d.title + "."), note: d.title, change: r.change });
        }
      } catch (e) { st.error = "Not saved: " + message(e); }
      st.pending = null; st.busy = false;
      draw();
    }

    function drawChat() {
      var useId = useModel();
      var box = el("div", "local-chat");
      var bar = el("div", "local-bar");
      var titles = el("div", "local-bar-text");
      titles.append(el("h2", "local-bar-title", who()));
      var mem = memoryUsed();
      titles.append(el("p", "local-bar-sub", (onComputer() ? modelName() + ", on your computer" : model(useId).name + ", on this device") + (mem != null ? ", memory " + mem + "% used" : "")));
      bar.append(titles, iconBtn("plus", "New chat", null, newChat), iconBtn("options", "Chat options", null, function () { st.sheet = true; draw(); }));
      box.append(bar);
      if (st.error) box.append(el("p", "banner error", st.error, { role: "alert" }));
      var log = el("div", "local-log", null, { "aria-live": "polite" });
      if (st.skip > 0) log.append(el("p", "local-note", "Older messages no longer fit in the model's memory, so " + who() + " has forgotten them. Start a new chat to begin again."));
      if (!st.chat.length) {
        var empty = el("div", "local-empty");
        empty.append(el("img", "panda", null, { src: (root.dataset.assets || "assets/") + "panda-phone.png", alt: "", width: "96", height: "75" }));
        empty.append(el("p", "local-empty-title", "Ask " + who()));
        empty.append(el("p", "dev-meta", onComputer() ? computerNote().replace("that chat", "this chat") : "It runs on this phone with no internet, and nothing you type leaves it. The first answer takes longer while the model loads."));
        var chips = el("div", "local-chips");
        suggestions().forEach(function (q) {
          chips.append(btn(q, "local-chip", function () { if (!st.busy) ask(useId, q); }));
        });
        empty.append(chips);
        log.append(empty);
      }
      st.chat.forEach(function (m, i) {
        if (m.role === "assistant" && !m.content && m.raw) return;   // only a tool call: the steps above say what happened
        log.append(bubble(m, i === st.chat.length - 1));
      });
      if (!onComputer() && !st.busy && st.chat.length && programs() === "arcproof" && AR.WEAK[useId])
        log.append(el("p", "local-note", AR.WEAK[useId].replace("a larger model.", st.computer ? "a larger model, such as your computer's, in Chat options." : "a larger model.")));
      box.append(log);
      if (st.pending) box.append(approveCard(st.pending));
      else {
        var form = el("form", "local-compose");
        var ta = el("textarea", "local-input", null, { rows: "1", placeholder: "Message", "aria-label": "Message", enterkeyhint: "enter" });
        ta.disabled = st.busy;
        ta.value = st.draft;
        ta.addEventListener("input", function () { st.draft = ta.value; });
        var send = iconBtn(st.busy ? "stop" : "send", st.busy ? "Stop" : "Send", "local-send-btn" + (st.busy ? " is-stop" : ""), function () {
          if (st.busy) return stop();
          var text = ta.value.trim();
          if (text) ask(useId, text);
        });
        form.addEventListener("submit", function (e) { e.preventDefault(); });
        form.append(ta, send);
        box.append(form);
      }
      box.append(el("p", "local-foot", "Answers can be wrong." + (toolsOn() ? " " + who() + " asks before it changes a file" + (st.mcpTools.length ? " or uses a computer tool." : ".") : st.folders.length ? " " + toolsProblem() : "")));
      root.append(box);
      // On the body: a screen's stacking context would put the sheet under the app's bottom navigation.
      if (st.sheet) { sheetEl = drawSheet(); document.body.append(sheetEl); }
      if (st.chat.length) log.scrollTop = log.scrollHeight;   // an empty chat shows its suggestions from the top
    }

    // The chat's options: the model, storage and shared folders, in a bottom sheet instead of loose buttons.
    function drawSheet() {
      var wrap = el("div", "sheet-wrap local-sheet");
      var scrim = el("div", "scrim");
      scrim.addEventListener("click", close);
      var sheet = el("div", "sheet", null, { role: "dialog", "aria-modal": "true", "aria-label": "Chat options", tabindex: "-1" });
      function close() { st.sheet = false; draw(); }
      function go(view) { if (st.busy) return; st.sheet = false; st.view = view; refresh(); }
      sheet.addEventListener("keydown", function (e) { if (e.key === "Escape") close(); });
      sheet.append(el("span", "grabber", null, { "aria-hidden": "true" }), el("p", "sheet-title", "Chat options"));
      if (!onComputer()) sheet.append(el("p", "dev-meta sub", settingsLine()));
      if (downloaded().length + (st.computer || onComputer() ? 1 : 0) > 1) {
        var group = el("fieldset", "local-models");
        group.append(el("legend", "dev-name", "Model for this chat"));
        downloaded().forEach(function (m) {
          var id = "lu-" + m.id, row = el("label", "local-model", null, { for: id });
          var r = el("input", "", null, { type: "radio", name: "lu-pick", id: id });
          r.checked = m.id === useModel(); r.disabled = st.busy;
          r.addEventListener("change", function () { pickModel(m.id); });
          row.append(r, el("span", "", m.name + (canTools && PA.MODELS.indexOf(m.id) === -1 ? ", cannot use files" : "")));
          group.append(row);
        });
        if (st.computer || onComputer()) {
          var crow = el("label", "local-model", null, { for: "lu-computer" }), cr = el("input", "", null, { type: "radio", name: "lu-pick", id: "lu-computer" });
          cr.checked = onComputer(); cr.disabled = st.busy;
          cr.addEventListener("change", function () { pickModel("computer"); });
          crow.append(cr, el("span", "", "Your computer's model" + (st.computer && st.computer.model ? " (" + modelName() + ")" : "") + ". " + computerNote()));
          group.append(crow);
        }
        sheet.append(group);
      }
      sheet.append(arcGroup(), el("p", "dev-meta sub", "Another Arc or model starts a new chat."));
      var menu = el("div", "local-menu");
      menu.append(menuItem("plus", "New chat", newChat), menuItem("storage", "Models and storage", function () { go("manage"); }));
      if (canTools) menu.append(menuItem("file", st.folders.length ? "Files: " + st.folders.length + " shared" : "Files: share a folder", function () { go("files"); }), menuItem("undo", "Changes and bin", function () { if (st.busy) return; st.sheet = false; openChanges(); }));
      if (update) menu.append(menuItem("update", "Update the app", function () { close(); update(); }));
      sheet.append(menu);
      if (st.mcpTools.length) sheet.append(el("p", "dev-meta", "Computer tools: " + st.mcpTools.length + " switched on. " + who() + " asks before it uses one."));
      sheet.append(btn("Close", "outline block", close));
      wrap.append(scrim, sheet);
      setTimeout(function () { sheet.focus(); }, 0);
      return wrap;
    }
    // The Arcs: of the computer when it answers, else those of the phone, with what each is for and what it runs on.
    function arcGroup() {
      var group = el("fieldset", "local-models"), away = onComputer();
      group.append(el("legend", "dev-name", "Arc for this chat"));
      function row(id, name, what, more, on, off) {
        var l = el("label", "local-model", null, { for: "la-" + id }), r = el("input", "", null, { type: "radio", name: "la-pick", id: "la-" + id }), t = el("span");
        r.checked = on; r.disabled = st.busy || !!off;
        r.addEventListener("change", function () { pickArc(id); });
        t.append(el("strong", "", name), " " + what);
        if (more) t.append(el("span", "dev-meta sub local-arc-more", more));
        l.append(r, t);
        group.append(l);
      }
      if (away) {
        row("", "Arc Pocket", "The phone's own instructions, answered by the computer's model.", "", !computerArc());
        ((st.computer && st.computer.arcs) || []).forEach(function (a) { if (a.id !== "arc-pocket" && a.id !== "arc-pocket-agent") row(a.id, shown(a.name), shown(a.description || a.focus), "", a.id === st.computerArc); });
        if (st.computer && st.computer.arcs) group.append(el("p", "dev-meta sub", "Your computer adds the Arc's instructions. It runs on the model that is loaded there, or else on the Arc's own."));
        return group;
      }
      var now = useModel();
      AR.ARCS.forEach(function (a) {
        var m = a.models.indexOf(now) !== -1 ? model(now) : downloaded().filter(function (x) { return a.models.indexOf(x.id) !== -1; })[0] || smallest(a);
        var need = m || (st.info.models || []).filter(function (x) { return a.models.indexOf(x.id) !== -1; })[0];
        if (need) row(a.id, a.name, a.what, m ? "Runs on " + m.name + " (" + GB(m.size) + ", " + m.license + ")" + (m.downloaded ? "" : ", not downloaded yet") : "Needs " + need.name + ": this phone has too little memory for it.", a.id === arc().id, !m);
      });
      return group;
    }
    function menuItem(ic, label, onClick) {
      var b = el("button", "menu-item", null, { type: "button" });
      b.append(icon(ic), el("span", "", label));
      b.addEventListener("click", onClick);
      return b;
    }

    // Tokens the messages may use: the window less the answer's room and a small reserve for the template.
    function budget() { return mem().ctx - mem().maxTokens - 64; }

    // The chat's instructions, with where the model runs.
    function placed(s) { return onComputer() ? s.replace("You run on the phone itself, with no internet", "You run on the person's computer, with no internet") : s; }
    // The messages for the model: the system message, then the chat from st.skip up to `end`.
    function messages(end) {
      var g = guide(), there = onComputer() && computerArc();
      // With an Arc of the computer its instructions are put in there; only what it cannot know goes along.
      var text = toolsOn() ? PA.prompt(st.folders, mem().ctx, st.mcpTools, there || onComputer() || arc().id === "arc-pocket" ? "" : arc().name, g)
        : [there ? "" : placed((onComputer() ? AR.ARCS[0] : arc()).text), g].filter(Boolean).join("\n\n");
      var msgs = [{ role: "system", content: text }];
      st.chat.slice(st.skip, end).forEach(function (m) { msgs.push({ role: m.role, content: m.raw || m.content, note: m.note }); });
      return msgs;
    }

    // Most characters of a file one read gives the model: the room left in the window (3 characters a token, the same
    // estimate as PA.tokens, less the tool_response wrapping and the line that tells the model where the next part
    // starts, about 30 tokens), never less than 4,000 characters (2,000 in the smallest window). The floor can be more
    // than the room left; then the next send stubs or drops older content.
    function room() { return budget() - PA.size(PA.fit(messages(), budget()).messages) - 32; }
    function readLimit() { return Math.max(mem().ctx >= 4096 ? 4000 : 2000, room() * 3); }
    // A computer tool's output has no next part to read, so it gets only the room left (a little at least).
    function toolLimit() { return Math.max(300, room() * 3); }

    // Asks the person before a tool call runs. Resolves true when allowed.
    function approve(d) {
      return new Promise(function (resolve) { st.pending = { d: d, done: resolve }; draw(); });
    }

    // One answer from the computer's model. What it waits for stands in the answer until the first word comes.
    async function computerAnswer(entry, msgs, onText) {
      var waiting = false;
      function clear() { if (waiting) { waiting = false; entry.content = ""; } }
      try {
        return await computer.chat({ messages: msgs.filter(function (m) { return m.content || m.role !== "system"; }).map(function (m) { return { role: m.role, content: m.content }; }), maxTokens: mem().maxTokens, arc: computerArc() ? st.computerArc : null, tools: toolsOn() },
          function (text) { clear(); onText({ text: text }); },
          function (why) { if (entry.content !== why) { waiting = true; entry.content = why; draw(); } });
      } finally { clear(); }
    }

    // The question, the answers and any tool steps are one unit: if the answer fails, all of them are removed.
    // step: the text is not the person's but the next step of a repair, and this is its line in the chat.
    async function ask(id, text, step) {
      st.busy = true; st.stopped = false; st.error = "";
      if (!step) st.draft = "";
      var start = st.chat.length;
      st.chat.push(step ? { role: "user", kind: "tool", content: PA ? PA.response(text) : text, note: step } : { role: "user", content: text });
      var answer = null;   // the entry being written; a tool question has several
      draw();
      function onText(t) {
        if (!answer) return;
        answer.content += t.text;
        var shown = toolsOn() ? (PA.parse(answer.content).text || "...") : thinks() ? (AR.unthink(answer.content).open ? "Thinking..." : AR.unthink(answer.content).text) : answer.content;
        if (!st.live) return draw();
        var log = st.live.parentNode, near = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
        st.live.classList.remove("typing");
        st.live.removeAttribute("aria-label");
        markdown(st.live, shown);
        if (near) log.scrollTop = log.scrollHeight;   // follow the answer only if the reader is at the bottom
      }
      var off = native.on("token", function (t) { if (!onComputer()) onText(t); });
      // One answer to the conversation, made to fit the model's memory first: old file texts, then the oldest turns, then
      // the oldest steps of this question go. The fit only estimates tokens, so TOO_LONG shortens it further.
      async function request(entry) {
        answer = entry;
        if (!onComputer() && st.loadedId !== id) {
          entry.content = "Loading the model...";
          draw();
          await native.load({ id: id, threads: st.prof.threads, ctx: mem().ctx });
          st.loadedId = id;
          entry.content = "";
          draw();
        }
        for (var most = budget(); ; ) {
          var msgs = messages(-1), had = 0;
          if (PA) {
            var f = PA.fit(msgs, most);
            msgs = f.messages;
            had = PA.size(msgs);
            st.skip += f.dropped;
            if (f.dropped) draw();
          }
          var r = onComputer() ? await computerAnswer(entry, msgs, onText) : await native.chat({ messages: msgs, maxTokens: mem().maxTokens, think: thinks() });
          if (r && r.error === "TOO_LONG") {
            entry.content = "";
            if (PA ? PA.size(PA.fit(messages(-1), had - 1).messages) < had : st.chat.length - st.skip > 2) {
              if (PA) most = had - 1; else st.skip += 2;
              continue;
            }
            throw new Error("That message is too long for the model's memory.");
          }
          if (r && r.error) throw new Error(r.error);
          return;
        }
      }
      try {
        if (toolsOn()) {
          await PA.loop(st.chat, {
            answer: request,
            folders: function () { return st.folders; }, mcpTools: function () { return st.mcpTools; }, files: files, mcp: mcp,
            approve: approve, allow: function () { return st.allow; },
            limit: function (d) { return d.mcp ? toolLimit() : readLimit(); },
            stopped: function () { return st.stopped; },
            changed: draw,
          });
        } else {
          answer = { role: "assistant", content: "" };
          st.chat.push(answer);
          draw();
          await request(answer);
          if (thinks()) {
            var u = AR.unthink(answer.content);
            answer.content = u.text.trim() || (u.open ? "(It was still thinking when its room for this answer was full. Ask a shorter question, or choose another Arc.)" : "");
          }
          if (!answer.content.trim()) answer.content = "(no answer)";
        }
      } catch (e) {
        st.chat.length = start;
        if (!step) st.draft = text;
        st.skip = Math.min(st.skip, st.chat.length);
        st.error = e.message || String(e);
      } finally {
        if (off) off();
        st.busy = false;
        st.pending = null;
        draw();
      }
    }

    refresh();
    return { refresh: refresh };
  }

  window.ArcFlareLocalAI = { CHIPS: CHIPS, profile: profile, mount: mount, computerModel: computerModel, markdown: markdown };
})();
