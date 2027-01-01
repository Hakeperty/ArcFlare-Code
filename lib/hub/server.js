// The hub's HTTP front door: the phone UI, a JSON API and two SSE streams, on
// nothing but node:http (https only when the host CLI hands us a tls pair).
//
// This is the part of the hub that faces a network, so every decision here
// leans toward "refuse by default".
//
// Who may talk to it. The hub binds to the LAN so a phone can reach it, which
// means anything else on the LAN (or, if someone port-forwards, the internet)
// can too. So the socket's own remote address must be loopback or private,
// unless config.allowRemote says otherwise. X-Forwarded-For is never read: it
// is a header the client writes, and trusting it would turn the gate into a
// suggestion. The Host header is checked against an allowlist (localhost, IP
// literals, *.local, config.allowedHosts) so a page on evil.example cannot
// DNS-rebind to 192.168.x.x and talk to the hub from a victim's browser.
//
// Who may change things. The cookie is SameSite=Strict and HttpOnly, but that
// is not the only layer: every state-changing request also needs the
// per-session X-CSRF-Token (kept in page memory, never in storage), an Origin
// that matches the Host when the browser sends one, a JSON content type (which
// a cross-site form cannot produce) and a body under 64 KB. No CORS headers
// are ever emitted, so no other origin can read a response either.
//
// What it serves. Static files come from an exact-name allowlist looked up
// against the raw request path, never joined onto a directory, so there is no
// traversal to get wrong. Supervisor errors are mapped by .code to fixed
// messages; stack traces, paths and error text from below never reach a client.
//
// Auth and supervisor are injected (contract in the hub design), which is also
// why the tests can run this file against small fakes.

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");

const MAX_BODY = 64 * 1024;
const SESSION_MAX_AGE_SEC = 30 * 24 * 3600;
const HEARTBEAT_MS = 10000;
const BODY_IDLE_MS = 8000;
const MAX_STREAMS_PER_SESSION = 8;
const MAX_STREAMS_TOTAL = 64;
const MAX_SSE_BACKLOG = 1024 * 1024; // a stalled phone must not grow our memory without bound
const TIERS = new Set(["light", "standard", "hard"]);
const ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

// Exact request path -> file in uiDir and its type. Nothing else is ever read.
const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/localai.js": ["localai.js", "text/javascript; charset=utf-8"],
  "/phonearcs.js": ["phonearcs.js", "text/javascript; charset=utf-8"],
  "/phoneagent.js": ["phoneagent.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/assets/bitcount-single.ttf": ["assets/bitcount-single.ttf", "font/ttf"],
  "/assets/geist-latin.woff2": ["assets/geist-latin.woff2", "font/woff2"],
  "/assets/geist-mono-latin.woff2": ["assets/geist-mono-latin.woff2", "font/woff2"],
  "/assets/mascot-light.png": ["assets/mascot-light.png", "image/png"],
  "/assets/mascot-dark.png": ["assets/mascot-dark.png", "image/png"],
  "/assets/panda-search.png": ["assets/panda-search.png", "image/png"],
  "/assets/panda-builder.png": ["assets/panda-builder.png", "image/png"],
  "/assets/panda-phone.png": ["assets/panda-phone.png", "image/png"],
  "/assets/LICENSES.txt": ["assets/LICENSES.txt", "text/plain; charset=utf-8"],
  "/tunnel-client.js": ["tunnel-client.js", "text/javascript; charset=utf-8"],
};

// ---- address checks --------------------------------------------------------

function parseIPv6(addr) {
  // -> array of 8 16-bit groups, or null
  let a = addr;
  const v4 = a.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    if (net.isIPv4(v4[2]) === false) return null;
    const p = v4[2].split(".").map(Number);
    a = v4[1] + ((p[0] << 8) | p[1]).toString(16) + ":" + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = a.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    groups = head.concat(Array(fill).fill("0"), tail);
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const out = groups.map((g) => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

function isPrivateV4(a, b) {
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254);
}

// True for loopback, link-local and RFC1918 / ULA addresses, including
// IPv4-mapped IPv6 (::ffff:a.b.c.d and its hex form). Anything unparsable is false.
function isPrivateAddress(addr) {
  if (typeof addr !== "string" || !addr) return false;
  let a = addr.trim();
  const zone = a.indexOf("%");
  if (zone !== -1) a = a.slice(0, zone);
  if (net.isIPv4(a)) {
    const p = a.split(".").map(Number);
    return isPrivateV4(p[0], p[1]);
  }
  if (!net.isIPv6(a)) return false;
  const g = parseIPv6(a);
  if (!g) return false;
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return isPrivateV4(g[6] >> 8, g[6] & 0xff); // IPv4-mapped
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
  return false;
}

function hostnameOf(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader) return null;
  let h = hostHeader.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    if (end === -1) return null;
    const rest = h.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return h.slice(1, end);
  }
  const m = h.match(/^([^:]+)(?::\d+)?$/);
  return m ? m[1] : null;
}

function hostAllowed(hostHeader, allowedHosts, allowRemote = false) {
  const h = hostnameOf(hostHeader);
  if (!h) return false;
  if (h === "localhost") return true;
  // An IP literal is only a legitimate Host on a private network; a public one
  // is what a DNS-rebinding page pointed at us would send.
  if (net.isIP(h)) return allowRemote || isPrivateAddress(h) || allowedHosts.includes(h);
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.local$/.test(h)) return true;
  return allowedHosts.includes(h);
}

// ---- cookie helpers (used only when auth supplies none) --------------------

const localHelpers = {
  cookieName: (secure) => (secure ? "__Host-arcflare" : "arcflare_sid"),
  cookieHeader: (token, { secure, maxAgeSec }) =>
    `${localHelpers.cookieName(secure)}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}` + (secure ? "; Secure" : ""),
  clearCookieHeader: ({ secure }) =>
    `${localHelpers.cookieName(secure)}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` + (secure ? "; Secure" : ""),
  parseCookies(v) {
    const out = {};
    if (typeof v !== "string") return out;
    for (const part of v.split(";")) {
      const i = part.indexOf("=");
      if (i < 1) continue;
      const k = part.slice(0, i).trim();
      if (!(k in out)) out[k] = part.slice(i + 1).trim();
    }
    return out;
  },
  checkCsrf(session, header) {
    if (!session || typeof session.csrf !== "string" || typeof header !== "string") return false;
    const a = crypto.createHash("sha256").update(session.csrf).digest();
    const b = crypto.createHash("sha256").update(header).digest();
    return crypto.timingSafeEqual(a, b);
  },
};

function resolveHelpers(auth, override) {
  let mod = {};
  try { mod = require("./auth"); } catch { /* auth.js not available: local fallbacks */ }
  const out = {};
  for (const k of Object.keys(localHelpers)) {
    const f = (override && override[k]) || (auth && typeof auth[k] === "function" && auth[k].bind(auth)) ||
      (typeof mod[k] === "function" && mod[k]) || localHelpers[k];
    out[k] = f;
  }
  return out;
}

// ---- small response helpers ------------------------------------------------

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const SUPERVISOR_ERRORS = {
  BAD_CWD: [400, "That folder is not allowed"],
  BUSY: [409, "Agent is busy"],
  NOT_FOUND: [404, "Not found"],
  BAD_TIER: [400, "Unknown tier"],
  BAD_MODEL: [400, "That model is not on this computer"],
  BAD_REQUEST: [400, "Bad request"],
  NOT_RUNNING: [409, "Agent is not running"],
  STOPPED: [409, "Agent is stopped"],
  NO_BACKEND: [503, "No model is available"],
  NO_MODEL: [503, "No local model found"],
  SERVER_DOWN: [503, "The model server did not start"],
  PORT_IN_USE: [503, "Another program on the computer (often Ollama) is using the model server's port"],
  LIMIT: [409, "Too many agents"],
  MODEL_BUSY: [409, "Another agent is using a different model"],
  QUEUE_FULL: [409, "The queue is full (20 messages); wait for some to run"],
  NO_TEAM: [409, "Team mode needs a second, smaller model on the computer for the helpers"],
};

function sendJson(res, status, body, headers) {
  if (res.headersSent) return;
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
  }, headers));
  res.end(data);
}

function readJson(req, idleMs = BODY_IDLE_MS, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const declared = req.headers["content-length"];
    if (declared !== undefined && Number(declared) > max) {
      return reject(new HttpError(413, "Request too large"));
    }
    const chunks = [];
    let size = 0;
    // Node's requestTimeout only covers the headers. A client that promises a
    // body and never sends it would hold the socket forever, with no login, so
    // the body gets its own inactivity deadline.
    let idle = null;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        reject(new HttpError(408, "Request timed out"));
        req.socket.destroy();
      }, idleMs);
    };
    const disarm = () => clearTimeout(idle);
    arm();
    req.on("close", disarm);
    req.on("data", (c) => {
      arm();
      size += c.length;
      if (size > max) {
        chunks.length = 0;
        reject(new HttpError(413, "Request too large"));
        req.removeAllListeners("data");
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      disarm();
      if (size > max) return;
      if (size === 0) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
        resolve(v);
      } catch {
        reject(new HttpError(400, "Body must be a JSON object"));
      }
    });
    req.on("error", () => reject(new HttpError(400, "Bad request")));
  });
}

function hasBody(req) {
  const cl = req.headers["content-length"];
  return (cl !== undefined && Number(cl) > 0) || req.headers["transfer-encoding"] !== undefined;
}

function str(v, max) {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

// ---- server ----------------------------------------------------------------

// A project name typed on the phone ("my-game"): letters, digits, space . _ -, no leading dot, no trailing
// dot or space (Windows drops those), and none of Windows' reserved device names.
const PROJECT_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,62}[A-Za-z0-9_-])?$/;
const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

function createHubServer(opts) {
  const { auth, supervisor, models, uiDir = path.join(__dirname, "ui"), tls } = opts || {};
  // The hub's own tunnel mailbox (lib/hub/lanrelay.js), or null when the LAN
  // path is off. Mounted under /api/tunnel/, outside the cookie/CSRF logic.
  const lanRelay = (opts && opts.lanRelay) || null;
  const appUpdates = (opts && opts.appUpdates) || null; // { info(), part(n) } from lib/hub/appupdate.js
  const chats = (opts && opts.chats) || null;           // ChatManager (lib/hub/chat.js)
  const mcpHub = (opts && opts.mcp) || null;            // McpHub (lib/hub/mcphub.js): MCP servers for agents
  const hubSettings = (opts && opts.settings) || null;  // HubSettings (lib/hub/settings.js): the Arc in use
  // An agent's pinned model: null for "pick by tier", else one of the models installed on this computer.
  const installedModel = async (m) => {
    if (m === undefined || m === null || m === "") return null;
    if (typeof m !== "string" || m.length > 200) throw new HttpError(400, "model must be a model id");
    const list = (await (models ? models() : [])) || [];
    if (!list.some((x) => x && x.id === m)) throw new HttpError(400, "That model is not on this computer");
    return m;
  };
  const phoneChat = (opts && opts.phoneChat) || null;   // PhoneChat (lib/hub/phonechat.js): answers for the agent on the phone
  const arcpCheck = (opts && opts.arcpCheck) || null;   // ArcpCheck (lib/hub/arcpcheck.js): checks ArcProof programs from the phone
  const ai = (opts && opts.ai) || null;                 // { status(), stop() }: the model server
  // { token, api, questions } from lib/hub/local.js: agents on this computer reach the phone and the models.
  const local = (opts && opts.local) || null;
  const questions = local ? local.questions : null;
  const calls = local ? local.calls : null;            // CallBox (lib/hub/calls.js): agents calling the phone
  const live = local ? local.live : null;              // LiveCalls (lib/hub/livecall.js): real calls, also to a closed app
  const config = Object.assign({ allowRemote: false, allowedHosts: [], roots: [], secure: false }, opts && opts.config);
  const secure = !!config.secure || !!tls;
  const allowedHosts = (config.allowedHosts || []).map((h) => String(h).toLowerCase());
  const heartbeatMs = config.heartbeatMs || HEARTBEAT_MS;
  const helpers = resolveHelpers(auth, opts && opts.helpers);
  const remoteAddr = (opts && opts.getRemoteAddress) || ((req) => req.socket.remoteAddress);
  const cookieName = helpers.cookieName(secure);
  const sseClients = new Set();
  // Requests that arrived through the authenticated relay tunnel (lib/hub/tunnel.js),
  // keyed by the request object itself. Only in-process code holding this
  // server's dispatchTunnel can add to it; nothing a client sends can.
  const viaTunnel = new WeakMap();

  const log = typeof config.log === "function" ? config.log : () => {};

  /**
   * The folder for a new agent: nothing means the workspace; a bare project name means a folder of that
   * name inside the workspace, made if it is not there; anything else is a path, which the supervisor
   * still checks against the allowed folders.
   */
  function workspaceFolder(cwd) {
    const ws = config.workspace;
    if (cwd === undefined || cwd === null || (typeof cwd === "string" && !cwd.trim())) {
      if (!ws) throw new HttpError(400, "cwd required");
      return ws;
    }
    if (!str(cwd, 4096)) throw new HttpError(400, "cwd must be a folder");
    const t = cwd.trim();
    if (ws && !/[\\/:]/.test(t)) {
      if (!PROJECT_NAME.test(t) || t.includes("..") || RESERVED_NAME.test(t)) {
        throw new HttpError(400, "A project name uses letters, digits, spaces, . _ and - (up to 64)");
      }
      const p = path.join(ws, t);
      fs.mkdirSync(p, { recursive: true });
      return p;
    }
    return t;
  }

  function baseHeaders(res, isApi) {
    res.setHeader("Content-Security-Policy", CSP);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Cache-Control", isApi ? "no-store" : "no-cache");
  }

  function tokenOf(req) {
    const t = helpers.parseCookies(req.headers.cookie)[cookieName];
    return typeof t === "string" && t ? t : null;
  }

  function session(req) {
    const token = tokenOf(req);
    if (!token) return null;
    const s = auth.authenticate(token);
    return s ? { token, s } : null;
  }

  function requireSession(req) {
    const cur = session(req);
    if (!cur) throw new HttpError(401, "Not signed in");
    return cur;
  }

  function checkOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined) return;
    if (origin !== `${secure ? "https" : "http"}://${req.headers.host}`) throw new HttpError(403, "Origin not allowed");
  }

  function mapError(err) {
    if (err instanceof HttpError) return err;
    const m = err && SUPERVISOR_ERRORS[err.code];
    if (m) return new HttpError(m[0], m[1]);
    log(err);
    return new HttpError(500, "Internal error");
  }

  function agentOr404(id) {
    if (!ID_RE.test(id)) throw new HttpError(404, "Not found");
    const a = supervisor.get(id);
    if (!a) throw new HttpError(404, "Not found");
    return a;
  }

  // ---- SSE ----

  // token -> open stream count, so one session cannot hold the box open.
  const streamsByToken = new Map();
  const streamEnders = new Map(); // end() -> token, for sweeping after a revoke

  /** Close every stream whose session is gone, now rather than at the next beat. */
  function sweepStreams() {
    for (const [end, token] of [...streamEnders]) {
      let still = null;
      try { still = auth.authenticate(token); } catch { /* treat as gone */ }
      if (!still) end();
    }
  }

  function openStream(req, res, cur, { replay, after = 0, filter, source = supervisor }) {
    const sources = (Array.isArray(source) ? source : [source]).filter(Boolean);
    const mine = streamsByToken.get(cur.token) || 0;
    if (mine >= MAX_STREAMS_PER_SESSION || sseClients.size >= MAX_STREAMS_TOTAL) {
      throw new HttpError(429, "Too many open streams");
    }
    streamsByToken.set(cur.token, mine + 1);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    res.write("retry: 3000\n\n");
    let lastSeq = after; // per-agent streams only: seqs are monotonic per agent
    const write = (ev) => {
      if (replay && ev.seq !== undefined) {
        if (ev.seq <= lastSeq) return;
        lastSeq = ev.seq;
      }
      if (res.writableLength > MAX_SSE_BACKLOG) return end();
      res.write((ev.seq !== undefined ? `id: ${ev.seq}\n` : "") + `data: ${JSON.stringify(ev)}\n\n`);
    };
    const onEvent = (ev) => { if (!filter || filter(ev)) write(ev); };
    let timer = null;
    function end() {
      if (timer) clearInterval(timer);
      timer = null;
      for (const src of sources) src.removeListener("event", onEvent);
      if (sseClients.delete(res)) {
        const left = (streamsByToken.get(cur.token) || 1) - 1;
        if (left > 0) streamsByToken.set(cur.token, left); else streamsByToken.delete(cur.token);
      }
      streamEnders.delete(end);
      if (!res.writableEnded) res.end();
    }
    sseClients.add(res);
    streamEnders.set(end, cur.token);
    for (const src of sources) src.on("event", onEvent);
    if (replay) for (const ev of replay()) write(ev);
    timer = setInterval(() => {
      // A revoked or expired session closes its streams at the next beat.
      let still = null;
      try { still = auth.authenticate(cur.token); } catch { /* treat as gone */ }
      if (!still) return end();
      res.write(": hb\n\n");
    }, heartbeatMs);
    req.on("close", end);
    res.on("close", end);
  }

  // ---- API ----

  async function api(req, res, pathname, query) {
    const method = req.method;
    const mutating = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
    const isLogin = pathname === "/api/login";

    if (mutating) checkOrigin(req);

    let cur = null;
    if (!isLogin && !(method === "GET" && (pathname === "/api/status" || pathname === "/api/where"))) {
      cur = requireSession(req);
      if (mutating && !helpers.checkCsrf(cur.s, req.headers["x-csrf-token"])) throw new HttpError(403, "Bad CSRF token");
    }

    let body = {};
    if (mutating) {
      if (hasBody(req)) {
        const ct = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
        if (ct !== "application/json") throw new HttpError(415, "Content-Type must be application/json");
        body = await readJson(req, config.bodyIdleMs || BODY_IDLE_MS);
      }
    }

    let m;
    if (method === "GET" && pathname === "/api/status") {
      return sendJson(res, 200, { setup: !!auth.hasAccounts() });
    }
    // A paired phone (inside the tunnel, so the hub's identity is proven and no sign-in is needed) learns the hub's
    // current Cloudflare address, which changes when the hub restarts. Not served outside the tunnel.
    if (method === "GET" && pathname === "/api/where") {
      if (!viaTunnel.has(req)) return sendJson(res, 404, { error: "Not found" });
      const pub = opts && typeof opts.publicRelayUrl === "function" ? opts.publicRelayUrl() : null;
      return sendJson(res, 200, pub ? { relayUrl: pub } : {});
    }
    if (method === "POST" && isLogin) {
      if (!str(body.username, 64) || !str(body.password, 1024)) throw new HttpError(400, "Username and password required");
      const device = typeof body.device === "string" ? body.device.slice(0, 80) : "";
      const r = await auth.login({
        username: body.username,
        password: body.password,
        // Tunnel requests all come from this process, so the lockout keys on
        // the paired device instead of one shared address.
        ip: viaTunnel.has(req) ? `relay:${viaTunnel.get(req).deviceId}` : req.socket.remoteAddress,
        userAgent: String(req.headers["user-agent"] || "").slice(0, 200),
        device,
      });
      if (!r || !r.ok) {
        if (r && r.code === "BUSY") {
          return sendJson(res, 503, { error: "Busy. Try again in a moment.", retryAfterSec: 1 }, { "Retry-After": "1" });
        }
        if (r && r.code === "LOCKED") {
          const sec = Math.max(1, Math.ceil((r.retryAfterMs || 1000) / 1000));
          return sendJson(res, 429, { error: "Too many attempts. Try again later.", retryAfterSec: sec }, { "Retry-After": String(sec) });
        }
        return sendJson(res, 401, { error: "Wrong username or password" });
      }
      const info = auth.authenticate(r.token);
      const user = (info && info.user) || { username: body.username };
      return sendJson(res, 200, { user, csrf: r.csrf }, {
        "Set-Cookie": helpers.cookieHeader(r.token, { secure, maxAgeSec: SESSION_MAX_AGE_SEC }),
      });
    }
    if (method === "POST" && pathname === "/api/logout") {
      auth.logout(cur.token);
      sweepStreams();
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": helpers.clearCookieHeader({ secure }) });
    }
    if (method === "GET" && pathname === "/api/me") return sendJson(res, 200, { user: cur.s.user, csrf: cur.s.csrf });

    // ---- Your account: details, password, delete; an owner can remove others. Each change asks for the password.
    if (pathname === "/api/account" && method === "GET") {
      const all = auth.listAccounts();
      const me = all.find((a) => a.username === cur.s.user.username) || { username: cur.s.user.username, role: cur.s.user.role };
      const out = { username: me.username, role: me.role, created: me.created || null };
      if (me.role === "owner") out.others = all.filter((a) => a.username !== me.username);
      return sendJson(res, 200, out);
    }
    if (method === "POST" && (pathname === "/api/account/password" || pathname === "/api/account/delete" || /^\/api\/accounts\/[^/]+\/delete$/.test(pathname))) {
      if (!str(body.password, 1024)) throw new HttpError(400, "Enter your password");
      const ip = viaTunnel.has(req) ? `relay:${viaTunnel.get(req).deviceId}` : req.socket.remoteAddress;
      const me = cur.s.user.username;
      let r;
      try {
        if (pathname === "/api/account/password") {
          if (typeof body.next !== "string") throw new HttpError(400, "Enter a new password");
          r = await auth.changePassword(me, body.password, body.next, ip);
        } else if (pathname === "/api/account/delete") {
          r = await auth.deleteOwnAccount(me, body.password, ip);
        } else {
          let target = "";
          try { target = decodeURIComponent(pathname.split("/")[3] || ""); } catch { /* bad %-escape: no such account */ }
          if (!/^[a-z0-9._-]{2,32}$/i.test(target)) throw new HttpError(404, "Not found");
          r = await auth.removeAccount(me, body.password, target, ip);
        }
      } catch (e) {
        if (e instanceof HttpError) throw e;
        const status = { WEAK_PASSWORD: 400, LAST_OWNER: 409, NOT_OWNER: 403, SELF: 400, NOT_FOUND: 404 }[e && e.code];
        if (status) throw new HttpError(status, e.message);
        throw e;
      }
      if (!r || !r.ok) {
        if (r && r.code === "LOCKED") {
          const sec = Math.max(1, Math.ceil((r.retryAfterMs || 1000) / 1000));
          return sendJson(res, 429, { error: "Too many attempts. Try again later.", retryAfterSec: sec }, { "Retry-After": String(sec) });
        }
        if (r && r.code === "BUSY") return sendJson(res, 503, { error: "Busy. Try again in a moment.", retryAfterSec: 1 }, { "Retry-After": "1" });
        return sendJson(res, 403, { error: "Wrong password" });
      }
      sweepStreams();
      // Your own password or account changed: this session is gone too.
      if (pathname.startsWith("/api/account/")) return sendJson(res, 200, { ok: true, signedOut: true }, { "Set-Cookie": helpers.clearCookieHeader({ secure }) });
      return sendJson(res, 200, { ok: true });
    }

    if (method === "GET" && pathname === "/api/sessions") {
      const list = auth.listSessions(cur.s.user.username).map((x) => ({
        id: x.id, device: x.device, ip: x.ip, created: x.created, lastSeen: x.lastSeen,
        current: !!(cur.s.session && x.id === cur.s.session.id),
      }));
      return sendJson(res, 200, list);
    }
    if (method === "POST" && pathname === "/api/sessions/revoke-others") {
      const revoked = auth.revokeAll(cur.s.user.username, cur.token);
      sweepStreams();
      return sendJson(res, 200, { revoked });
    }
    if (method === "DELETE" && (m = pathname.match(/^\/api\/sessions\/([^/]+)$/))) {
      if (!ID_RE.test(m[1]) || !auth.revokeSession(cur.s.user.username, m[1])) throw new HttpError(404, "Not found");
      sweepStreams();
      return sendJson(res, 200, { ok: true });
    }

    // The phone app's updates (lib/hub/appupdate.js). Signed-in sessions only, like every route below login.
    if (method === "GET" && pathname === "/api/app/version") {
      const v = appUpdates ? appUpdates.info() : null;
      return sendJson(res, 200, v ? Object.assign({ available: true }, v) : { available: false });
    }
    if (method === "GET" && pathname === "/api/app/apk") {
      const raw = query.get("part") || "";
      const p = appUpdates && /^\d{1,6}$/.test(raw) ? appUpdates.part(Number(raw)) : null;
      if (!p) throw new HttpError(404, "No such part");
      return sendJson(res, 200, p);
    }
    // ---- Questions agents asked the phone (lib/hub/local.js) ----
    // What agents on this computer ask is theirs to answer: owner accounts only, like the answer route below.
    if (pathname === "/api/questions" && method === "GET") {
      if (questions && cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can see what agents on this computer ask");
      return sendJson(res, 200, questions ? questions.pending() : []);
    }
    if ((m = pathname.match(/^\/api\/questions\/([0-9a-f]{16})\/answer$/)) && method === "POST") {
      if (!questions) throw new HttpError(404, "Not found");
      // An answer steers an agent running on this computer: owner accounts only.
      if (cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can answer agents on this computer");
      try { return sendJson(res, 200, questions.answer(m[1], body.answer)); } catch (e) { if (e.status) throw new HttpError(e.status, e.message); throw e; }
    }

    // ---- Calls from agents (lib/hub/calls.js). Answering steers an agent: owner accounts only.
    // An agent's line spoken by the computer's speech model: GET .../line/<n>?part=k, base64 parts.
    if ((m = pathname.match(/^\/api\/calls\/([0-9a-f]{16})\/line\/(\d{1,2})$/)) && method === "GET") {
      if (!calls) throw new HttpError(404, "Not found");
      if (cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can take calls from agents on this computer");
      req.socket.setTimeout(0);
      let r;
      try { r = await calls.line(m[1], Number(m[2]), parseInt(query.get("part") || "0", 10) || 0, 10000); }
      catch (e) { if (e.status) throw new HttpError(e.status, e.message); throw e; }
      if (!r) throw new HttpError(404, "No voice for this line: the phone speaks it");
      return sendJson(res, 200, r);
    }
    if (pathname === "/api/calls" && method === "GET") {
      if (calls && cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can take calls from agents on this computer");
      return sendJson(res, 200, calls ? { call: calls.current() } : { call: null });
    }
    // This phone takes real calls (on), or no longer (off). Only a paired phone, inside its tunnel: the key it sends is
    // what its calls are encrypted with.
    if ((m = pathname.match(/^\/api\/calls\/phone\/(on|off)$/)) && method === "POST") {
      if (!live || !viaTunnel.has(req)) throw new HttpError(404, "Not found");
      if (cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can take calls from this computer");
      const { deviceId } = viaTunnel.get(req);
      try {
        if (m[1] === "on" && hubSettings && typeof body.zone === "string" && hubSettings.phone().zone !== body.zone) {
          try { hubSettings.setPhone({ zone: body.zone }); } catch { /* a zone this computer does not know: the hours stay on its own clock */ }
        }
        return sendJson(res, 200, m[1] === "on" ? live.register(deviceId, { token: body.token, key: body.key }) : live.forget(deviceId));
      }
      catch (e) { if (e && e.status) throw new HttpError(e.status, e.message); throw e; }
    }
    // The person calls the computer. The answer is closed with this phone's key for calls; its native code connects with it.
    if (pathname === "/api/calls/phone/dial" && method === "POST") {
      if (!live || !viaTunnel.has(req)) throw new HttpError(404, "Not found");
      if (cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can call this computer");
      try { return sendJson(res, 200, live.dial(viaTunnel.get(req).deviceId)); }
      catch (e) { if (e && e.status) throw new HttpError(e.status, e.message); throw e; }
    }
    // Past calls and their audio (GET .../file/<name>?part=k, base64 parts): what was said to an agent, so owners only.
    if ((m = pathname.match(/^\/api\/calls\/(history|[0-9a-f]{16}\/file\/([a-z0-9.-]{1,24}))$/)) && method === "GET") {
      if (!calls) throw new HttpError(404, "Not found");
      if (cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can see calls from agents on this computer");
      if (m[1] === "history") return sendJson(res, 200, { calls: calls.history() });
      try { return sendJson(res, 200, calls.kept(m[1].slice(0, 16), m[2], parseInt(query.get("part") || "0", 10) || 0)); }
      catch (e) { if (e.status) throw new HttpError(e.status, e.message); throw e; }
    }
    if ((m = pathname.match(/^\/api\/calls\/([0-9a-f]{16})\/(answer|decline|reply|end|audio|cancel)$/)) && method === "POST") {
      if (!calls) throw new HttpError(404, "Not found");
      if (cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can take calls from agents on this computer");
      const [, id, act] = m;
      try {
        if (act === "answer") return sendJson(res, 200, calls.answer(id));
        if (act === "decline") return sendJson(res, 200, calls.decline(id, body.message));
        if (act === "reply") return sendJson(res, 200, calls.reply(id, body.text, body.via));
        if (act === "end") return sendJson(res, 200, calls.hangUp(id, body.files, body.user));
        if (act === "cancel") return sendJson(res, 200, calls.cancel(id));   // a scheduled call that has not rung yet
        return sendJson(res, 200, calls.audio(id, { name: body.name, offset: body.offset, data: body.data, last: body.last }));
      } catch (e) { if (e.status) throw new HttpError(e.status, e.message); throw e; }
    }

    // ---- Chat (lib/hub/chat.js) and the model server ----
    if (pathname === "/api/ai/status" && method === "GET") {
      return sendJson(res, 200, ai ? await ai.status() : { modelRef: null, running: false });
    }
    if (pathname === "/api/ai/stop" && method === "POST") {
      if (!ai) throw new HttpError(404, "Not found");
      return sendJson(res, 200, await ai.stop());
    }
    if (pathname === "/api/chats" || pathname.startsWith("/api/chats/")) {
      if (!chats) throw new HttpError(404, "Not found");
      const wrap = async (fn) => {
        try { return await fn(); } catch (e) { if (e && e.status) throw new HttpError(e.status, e.message); throw e; }
      };
      if (pathname === "/api/chats") {
        if (method === "GET") return sendJson(res, 200, chats.list());
        if (method === "POST") {
          if (body.model !== undefined && body.model !== null && typeof body.model !== "string") throw new HttpError(400, "model must be text");
          if (body.oneTime !== undefined && typeof body.oneTime !== "boolean") throw new HttpError(400, "oneTime must be true or false");
          if (body.ttlMinutes !== undefined && typeof body.ttlMinutes !== "number") throw new HttpError(400, "ttlMinutes must be a number");
          return sendJson(res, 201, await wrap(() => chats.create({ model: body.model, title: body.title, oneTime: body.oneTime === true, ttlMinutes: body.ttlMinutes })));
        }
      }
      const cm = pathname.match(/^\/api\/chats\/([0-9a-f]{16})(?:\/([a-z]+))?$/);
      if (!cm) throw new HttpError(404, "Not found");
      const cid = cm[1], act = cm[2];
      if (!act && method === "GET") return sendJson(res, 200, await wrap(() => chats.get(cid)));
      if (!act && method === "DELETE") return sendJson(res, 200, await wrap(() => chats.remove(cid)));
      if (!act && method === "PATCH") {
        if (body.system !== undefined) {
          const out = await wrap(() => chats.setSystem(cid, body.system));
          if (body.title === undefined) return sendJson(res, 200, out);
        }
        return sendJson(res, 200, await wrap(() => chats.rename(cid, body.title)));
      }
      if (act === "regenerate" && method === "POST") {
        if (body.model !== undefined && body.model !== null && typeof body.model !== "string") throw new HttpError(400, "model must be text");
        return sendJson(res, 200, await wrap(() => chats.regenerate(cid, { model: body.model })));
      }
      if (act === "send" && method === "POST") {
        if (typeof body.text !== "string") throw new HttpError(400, "text required");
        if (body.model !== undefined && body.model !== null && typeof body.model !== "string") throw new HttpError(400, "model must be text");
        return sendJson(res, 200, await wrap(() => chats.send(cid, body.text, { model: body.model })));
      }
      if (act === "stop" && method === "POST") {
        await wrap(() => chats.get(cid));
        const stopped = chats.stop(cid);
        // The phone's Stop also frees the GPU: unload the model server's weights.
        if (body.unload === true && ai && ai.unload) {
          const r = await ai.unload();
          return sendJson(res, 200, { ok: true, stopped, unloaded: !!r.server, model: r.model });
        }
        return sendJson(res, 200, { ok: true, stopped });
      }
      if (act === "events" && method === "GET") {
        await wrap(() => chats.get(cid));
        const n = parseInt(query.get("after") || req.headers["last-event-id"] || "0", 10);
        const after = Number.isFinite(n) && n > 0 ? n : 0;
        return openStream(req, res, cur, {
          after, source: chats,
          replay: () => chats.history(cid, after),
          filter: (ev) => ev.chatId === cid,
        });
      }
      throw new HttpError(404, "Not found");
    }
    // ---- MCP tools for the AI on the phone (lib/hub/ui/localai.js). The phone asks the person before each call;
    // calling runs a program's tool on this computer, so owner accounts only, like allowing an agent's MCP call.
    if (pathname === "/api/mcp-tools" || pathname === "/api/mcp-tools/call") {
      if (!mcpHub) throw new HttpError(404, "Not found");
      if (cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can use MCP tools on this computer");
      const mw = async (fn) => {
        try { return await fn(); } catch (e) { if (e && e.status) throw new HttpError(e.status, e.message); throw e; }
      };
      if (pathname === "/api/mcp-tools" && method === "GET") return sendJson(res, 200, { tools: await mw(() => mcpHub.phoneTools()) });
      if (pathname === "/api/mcp-tools/call" && method === "POST") {
        if (typeof body.server !== "string" || typeof body.tool !== "string" || body.tool.length > 128) throw new HttpError(400, "server and tool must be names");
        const a = body.args === undefined ? {} : body.args;
        if (!a || typeof a !== "object" || Array.isArray(a)) throw new HttpError(400, "args must be a JSON object");
        // No more than the phone's approval card shows in full (phoneagent.js describeMcp).
        if (JSON.stringify(a).length > 1500) throw new HttpError(413, "args are too long");
        return sendJson(res, 200, await mw(() => mcpHub.callTool(body.server, body.tool, a)));
      }
      throw new HttpError(404, "Not found");
    }
    // ---- The computer's model for the agent on the phone (lib/hub/phonechat.js). Owner accounts only: it uses this
    // computer's graphics card. Nothing is stored, and no tool runs here.
    if (pathname === "/api/phone-chat" || pathname.startsWith("/api/phone-chat/")) {
      if (!phoneChat) throw new HttpError(404, "Not found");
      if (cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can use this computer's model from the phone's agent");
      const who = cur.s.user.username;
      const pm = pathname.match(/^\/api\/phone-chat\/([0-9a-f]{16})(\/stop)?$/);
      try {
        if (pathname === "/api/phone-chat" && method === "GET") return sendJson(res, 200, await phoneChat.status());
        if (pathname === "/api/phone-chat" && method === "POST") return sendJson(res, 200, phoneChat.start(who, body.messages, body.maxTokens, { arc: body.arc, tools: body.tools }));
        if (pm && !pm[2] && method === "GET") return sendJson(res, 200, await phoneChat.read(who, pm[1], parseInt(query.get("after") || "0", 10), 1000 * (parseInt(query.get("wait") || "0", 10) || 0)));
        if (pm && pm[2] && method === "POST") return sendJson(res, 200, phoneChat.stop(who, pm[1]));
      } catch (e) { if (e && e.status) throw new HttpError(e.status, e.message); throw e; }
      throw new HttpError(404, "Not found");
    }
    // ---- "Check on your computer" for ArcProof programs from the phone (lib/hub/arcpcheck.js). Owner accounts only: it
    // starts the compiler here. It only checks; no program from the phone ever runs on this computer.
    if (pathname === "/api/arcproof-check") {
      if (!arcpCheck) throw new HttpError(404, "Not found");
      if (cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can check programs on this computer");
      if (method === "GET") return sendJson(res, 200, arcpCheck.status());
      if (method !== "POST") throw new HttpError(405, "Method not allowed");
      try { return sendJson(res, 200, await arcpCheck.check(body.source)); }
      catch (e) { if (e && e.status) throw new HttpError(e.status, e.message); throw e; }
    }
    // ---- MCP servers for agents. Anyone signed in can look; only an owner can switch one on (that spawns its command).
    if (pathname === "/api/mcp" || pathname.startsWith("/api/mcp/")) {
      if (!mcpHub) throw new HttpError(404, "Not found");
      const owner = cur.s.user.role === "owner";
      const mw = async (fn) => {
        try { return await fn(); } catch (e) { if (e && e.status) throw new HttpError(e.status, e.message); throw e; }
      };
      if (pathname === "/api/mcp" && method === "GET") return sendJson(res, 200, { servers: mcpHub.list(), canEdit: owner });
      // Adding a server from the store, by its id: the command is the catalogue's, never the phone's. The phone
      // sends back the command line it showed, and a catalogue that changed since is refused.
      if ((pathname === "/api/mcp/catalog" && method === "GET") || (pathname === "/api/mcp/install" && method === "POST")) {
        if (!owner) throw new HttpError(403, "Only an owner account can add MCP servers");
        if (method === "GET") return sendJson(res, 200, await mw(() => mcpHub.catalog()));
        if (typeof body.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(body.id)) throw new HttpError(400, "id must be a store server's id");
        if (body.argument !== undefined && body.argument !== null && (typeof body.argument !== "string" || body.argument.length > 200)) {
          throw new HttpError(400, "argument must be text");
        }
        if (typeof body.command !== "string" || body.command.length > 2000) throw new HttpError(400, "command must be the command line the list showed");
        return sendJson(res, 200, await mw(() => mcpHub.install(body.id, body.argument, body.command)));
      }
      const mm = pathname.match(/^\/api\/mcp\/([A-Za-z0-9._-]{1,64})(?:\/(tools|restart))?$/);
      if (!mm) throw new HttpError(404, "Not found");
      const [, name, act] = mm;
      if (act === "tools" && method === "GET") return sendJson(res, 200, await mw(() => mcpHub.tools(name)));
      if (!act && method === "DELETE") {
        if (!owner) throw new HttpError(403, "Only an owner account can remove MCP servers");
        return sendJson(res, 200, await mw(() => mcpHub.remove(name)));
      }
      if (method === "POST" && (!act || act === "restart")) {
        if (!owner) throw new HttpError(403, "Only an owner account can change MCP servers");
        if (act === "restart") return sendJson(res, 200, await mw(() => mcpHub.restart(name)));
        if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
        return sendJson(res, 200, await mw(() => mcpHub.setEnabled(name, body.enabled)));
      }
      throw new HttpError(404, "Not found");
    }
    // ---- Settings the hub remembers. Anyone signed in can look; only an owner can change what every chat and agent is told.
    if (pathname === "/api/settings") {
      if (!hubSettings) throw new HttpError(404, "Not found");
      const owner = cur.s.user.role === "owner";
      if (method === "GET") return sendJson(res, 200, { ...hubSettings.view(), canEdit: owner });
      if (method === "POST") {
        if (!owner) throw new HttpError(403, "Only an owner account can change settings");
        if (body.arc !== null && typeof body.arc !== "string") throw new HttpError(400, "arc must be an Arc's id, or null for none");
        try { return sendJson(res, 200, { ...hubSettings.setArc(body.arc), canEdit: true }); }
        catch (e) { if (e && e.status) throw new HttpError(e.status, e.message); throw e; }
      }
      throw new HttpError(404, "Not found");
    }
    // Calls and notification sounds from agents: mute, and the hours the phone may ring or make a sound.
    if (pathname === "/api/settings/phone") {
      if (!hubSettings) throw new HttpError(404, "Not found");
      const owner = cur.s.user.role === "owner";
      if (method === "GET") return sendJson(res, 200, { ...hubSettings.phone(), voices: hubSettings.voiceChoices(), canEdit: owner });
      if (method === "POST") {
        if (!owner) throw new HttpError(403, "Only an owner account can change settings");
        try { return sendJson(res, 200, { ...hubSettings.setPhone({ muted: body.muted, from: body.from, until: body.until, voice: body.voice }), canEdit: true }); }
        catch (e) { if (e && e.status) throw new HttpError(e.status, e.message); throw e; }
      }
      throw new HttpError(404, "Not found");
    }
    if (method === "GET" && pathname === "/api/models") {
      return sendJson(res, 200, (await (models ? models() : [])) || []);
    }
    if (method === "GET" && pathname === "/api/agents") return sendJson(res, 200, supervisor.list());
    // ---- The workspace: where an agent works when no folder is given, and where new projects go.
    if (method === "GET" && pathname === "/api/workspace") {
      const ws = config.workspace || null;
      let folders = [];
      if (ws) {
        try {
          folders = fs.readdirSync(ws, { withFileTypes: true })
            .filter((d) => d.isDirectory() && !d.name.startsWith("."))
            .map((d) => { let t = 0; try { t = fs.statSync(path.join(ws, d.name)).mtimeMs; } catch { /* gone */ } return { name: d.name, path: path.join(ws, d.name), t }; })
            .sort((a, b) => b.t - a.t).slice(0, 30).map(({ name, path: p }) => ({ name, path: p }));
        } catch { /* not created yet */ }
      }
      return sendJson(res, 200, { path: ws, folders, roots: config.roots || [] });
    }
    if (method === "POST" && pathname === "/api/agents") {
      if (!str(body.name, 100)) throw new HttpError(400, "name required");
      body.cwd = workspaceFolder(body.cwd);
      if (body.tier !== undefined && !TIERS.has(body.tier)) throw new HttpError(400, "tier must be light, standard or hard");
      if (body.task !== undefined && typeof body.task !== "string") throw new HttpError(400, "task must be text");
      const model = await installedModel(body.model);
      if (body.oneTime !== undefined && typeof body.oneTime !== "boolean") throw new HttpError(400, "oneTime must be true or false");
      if (body.ttlMinutes !== undefined && typeof body.ttlMinutes !== "number") throw new HttpError(400, "ttlMinutes must be a number");
      const a = await supervisor.create({ name: body.name, cwd: body.cwd, tier: body.tier || "standard", task: body.task, model, oneTime: body.oneTime === true, ttlMinutes: body.ttlMinutes });
      return sendJson(res, 201, a);
    }
    if (method === "GET" && pathname === "/api/events") {
      const isMine = (ev) => ["status", "approval", "approval_resolved", "turn_end", "error", "question", "question_resolved", "notice", "removed", "call", "call_say", "call_end"].includes(ev.type);
      // Questions and calls are owner-only (see /api/questions and /api/calls), so other accounts never see them.
      const owner = cur.s.user.role === "owner";
      return openStream(req, res, cur, { filter: isMine, source: [supervisor, owner && questions, owner && calls] });
    }
    if ((m = pathname.match(/^\/api\/agents\/([^/]+)(?:\/([a-z]+))?$/))) {
      const id = m[1], action = m[2];
      if (!action && method === "GET") return sendJson(res, 200, agentOr404(id));
      if (!action && method === "DELETE") {
        agentOr404(id);
        // Removing erases the agent's saved conversation for good, so it is not for a second account.
        if (cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can remove agents");
        await supervisor.remove(id);
        return sendJson(res, 200, { ok: true });
      }
      if (action === "events" && method === "GET") {
        agentOr404(id);
        const n = parseInt(query.get("after") || req.headers["last-event-id"] || "0", 10);
        const after = Number.isFinite(n) && n > 0 ? n : 0;
        return openStream(req, res, cur, {
          after,
          replay: () => supervisor.history(id, after),
          filter: (ev) => ev.agentId === id,
        });
      }
      if (method === "POST" && action) {
        if (["start", "stop", "wake", "approve", "model", "yolo", "queue", "unqueue", "team"].includes(action)) {
          const ag = agentOr404(id);
          // An agent in YOLO mode runs commands with nobody asked, which only an owner may switch on; so only an
          // owner may hand it work, or a second account could run commands on this computer through it.
          if (ag.yolo === true && ["start", "wake", "queue"].includes(action) && cur.s.user.role !== "owner") {
            throw new HttpError(403, "This agent is in YOLO mode; only an owner account can send it work");
          }
        }
        if (action === "team") {
          if (typeof body.on !== "boolean") throw new HttpError(400, "on must be true or false");
          return sendJson(res, 200, await supervisor.setTeam(id, body.on));
        }
        if (action === "queue") {
          if (!str(body.text, 20000)) throw new HttpError(400, "text required");
          return sendJson(res, 200, await supervisor.enqueue(id, body.text));
        }
        if (action === "unqueue") {
          if (body.index !== undefined && !Number.isInteger(body.index)) throw new HttpError(400, "index must be a whole number");
          return sendJson(res, 200, supervisor.unqueue(id, body.index));
        }
        if (action === "yolo") {
          // Runs commands with nobody asked: owner accounts only, and only ever for this one agent.
          if (cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can turn on YOLO mode");
          if (typeof body.on !== "boolean") throw new HttpError(400, "on must be true or false");
          return sendJson(res, 200, await supervisor.setYolo(id, body.on));
        }
        if (action === "model") return sendJson(res, 200, await supervisor.setModel(id, await installedModel(body.model)));
        if (action === "start") {
          if (body.task !== undefined && typeof body.task !== "string") throw new HttpError(400, "task must be text");
          return sendJson(res, 200, await supervisor.start(id, { task: body.task }));
        }
        if (action === "stop") return sendJson(res, 200, await supervisor.stop(id, { clearQueue: true }));
        if (action === "wake") {
          if (!str(body.text, 20000)) throw new HttpError(400, "text required");
          return sendJson(res, 200, await supervisor.wake(id, body.text));
        }
        if (action === "approve") {
          if (!str(body.approvalId, 200) || typeof body.allow !== "boolean") throw new HttpError(400, "approvalId and allow required");
          // Allowing a command, an MCP call or a write runs it on this computer as the person who owns it: owner
          // accounts only. Anyone signed in may still say no.
          if (body.allow && cur.s.user.role !== "owner") throw new HttpError(403, "Only an owner account can allow what an agent asks for");
          const ok = await supervisor.approve(id, body.approvalId, body.allow);
          if (!ok) throw new HttpError(404, "No such pending approval");
          return sendJson(res, 200, { ok: true });
        }
      }
    }
    throw new HttpError(404, "Not found");
  }

  function serveStatic(req, res, pathname) {
    const ent = Object.prototype.hasOwnProperty.call(STATIC, pathname) ? STATIC[pathname] : null;
    if (!ent || (req.method !== "GET" && req.method !== "HEAD")) {
      return sendJson(res, 404, { error: "Not found" });
    }
    fs.readFile(path.join(uiDir, ent[0]), (err, data) => {
      if (err) return sendJson(res, 404, { error: "Not found" });
      res.writeHead(200, { "Content-Type": ent[1], "Content-Length": data.length });
      res.end(req.method === "HEAD" ? undefined : data);
    });
  }

  function handler(req, res) {
    const raw = req.url || "";
    const isApi = raw === "/api" || raw.startsWith("/api/") || raw.startsWith("/api?");
    baseHeaders(res, isApi);
    if (!viaTunnel.has(req) && !config.allowRemote && !isPrivateAddress(remoteAddr(req))) {
      return sendJson(res, 403, { error: "Forbidden" });
    }
    if (!hostAllowed(req.headers.host, allowedHosts, config.allowRemote)) {
      return sendJson(res, 421, { error: "Misdirected request" });
    }
    if (!raw.startsWith("/")) return sendJson(res, 400, { error: "Bad request" });
    const q = raw.indexOf("?");
    const pathname = q === -1 ? raw : raw.slice(0, q);
    const query = new URLSearchParams(q === -1 ? "" : raw.slice(q + 1));

    // The LAN mailbox. It sits after the private-address gate and the Host
    // allowlist (so only LAN peers reach it) and before the session logic: it
    // authenticates with bearer tokens, never cookies, so there is no cookie
    // to ride and no CSRF to check. The Origin/CSRF rules of the web API do not
    // run here and still run for everything else. It carries ciphertext only.
    // A tunneled request (already inside the tunnel) can never reach it.
    if (pathname === "/api/tunnel" || pathname.startsWith("/api/tunnel/")) {
      res.removeHeader("Cross-Origin-Resource-Policy");
      if (!lanRelay || viaTunnel.has(req)) return sendJson(res, 404, { error: "Not found" });
      // The socket's own address, never a header: see the top of this file.
      lanRelay.handle(req, res, remoteAddr(req));
      return;
    }

    // The local API (lib/hub/local.js): this computer only (the socket's own loopback address, never a
    // tunnel), with the bearer token from <hub>/local-token. No cookie, so the CSRF rules do not apply.
    if (pathname === "/api/local" || pathname.startsWith("/api/local/")) {
      const L = require("./local");
      if (!local || viaTunnel.has(req) || !L.isLoopback(remoteAddr(req))) return sendJson(res, 404, { error: "Not found" });
      const m = /^Bearer (\S+)$/.exec(String(req.headers.authorization || ""));
      if (!m || !L.sameToken(m[1], local.token)) return sendJson(res, 401, { error: "Unauthorized" });
      local.api(req, res, pathname, query).catch((err) => {
        if (res.headersSent) return res.destroy();
        if (err && err.status) return sendJson(res, err.status, { error: err.message });
        if (err && (err.code === "NO_MODEL" || err.code === "MODEL_BUSY")) return sendJson(res, 409, { error: err.message });
        const e = mapError(err);
        sendJson(res, e.status, { error: e.message });
      });
      return;
    }

    if (!isApi) return serveStatic(req, res, pathname);
    api(req, res, pathname, query).catch((err) => {
      const e = mapError(err);
      if (res.headersSent) return res.destroy();
      if (e.status === 413) res.setHeader("Connection", "close");
      sendJson(res, e.status, Object.assign({ error: e.message }, e.extra));
    });
  }

  const server = tls ? require("node:https").createServer(tls, handler) : http.createServer(handler);
  if (live) server.on("upgrade", (req, socket, head) => live.upgrade(req, socket, head));   // the sound of a call
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 64;

  function listen({ port = 0, host = "0.0.0.0" } = {}) {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        const addr = server.address();
        const scheme = secure ? "https" : "http";
        const urls = [];
        if (host === "0.0.0.0" || host === "::") {
          for (const list of Object.values(os.networkInterfaces())) {
            for (const i of list || []) if (i.family === "IPv4" && !i.internal) urls.push(`${scheme}://${i.address}:${addr.port}`);
          }
          urls.push(`${scheme}://localhost:${addr.port}`);
        } else {
          urls.push(`${scheme}://${host.includes(":") ? `[${host}]` : host}:${addr.port}`);
        }
        resolve({ port: addr.port, host, urls });
      });
    });
  }

  function close() {
    if (lanRelay) lanRelay.close();
    return new Promise((resolve) => {
      for (const r of sseClients) r.end();
      server.close(() => resolve());
      if (server.closeAllConnections) server.closeAllConnections();
    });
  }

  // Feed a request that the tunnel has already decrypted and authenticated
  // (device id established by the handshake) through the same handler as the
  // socket. Every other check — Host, session, CSRF, lockout — still runs.
  function dispatchTunnel(req, res, ctx) {
    if (!ctx || typeof ctx.deviceId !== "string" || !ctx.deviceId) throw new Error("dispatchTunnel needs a deviceId");
    viaTunnel.set(req, Object.freeze({ deviceId: ctx.deviceId }));
    handler(req, res);
  }

  return { server, listen, close, dispatchTunnel, cookieName, lanRelay };
}

module.exports = { createHubServer, isPrivateAddress, hostAllowed, readJson, sendJson };
