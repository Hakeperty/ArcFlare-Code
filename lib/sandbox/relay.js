// Runs inside the sandbox: a web proxy on 127.0.0.1 whose other end is the
// computer, through this process's stdin and stdout. The browser, curl, git,
// pip and npm in the sandbox are pointed at it. It decides nothing: whether a
// site may be reached is settled on the other side (index.js).
//
// It opens the encryption of https itself, with certificates it makes here, and
// hands over plain requests. The computer encrypts them again and checks the
// real site's certificate. That way the computer knows which site each request
// is for. In a tunnel it could only know which server it goes to, and large
// hosts serve many sites from one server. The key made here is good for
// nothing outside this container.

const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const tls = require("tls");
const { execFileSync } = require("child_process");
const { Mux } = require("./mux");

const PORT = 3128;
const CA = "/tmp/arcflare-ca/ca.pem";   // the programs in the sandbox are told to trust it (index.js, runArgs)

/** A certificate for each name that is asked for, signed by an authority made at the start. */
function certificates(dir = path.dirname(CA)) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const at = (f) => path.join(dir, f);
  const openssl = (...args) => execFileSync("openssl", args, { stdio: "pipe" });
  const newKey = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  openssl("req", "-x509", ...newKey, "-keyout", at("ca.key"), "-out", at("ca.pem"), "-days", "30", "-subj", "/CN=ArcFlare sandbox",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign");
  const made = new Map();
  return (name) => {
    if (!/^[a-z0-9.-]{1,253}$/i.test(name)) throw new Error("not a name");
    if (!made.has(name)) {
      const ext = at("ext"), csr = at("csr"), key = at("leaf.key");
      fs.writeFileSync(ext, `subjectAltName=DNS:${name}\nextendedKeyUsage=serverAuth\n`);
      openssl("req", "-new", ...newKey, "-keyout", key, "-out", csr, "-subj", "/CN=site");
      const cert = openssl("x509", "-req", "-in", csr, "-CA", at("ca.pem"), "-CAkey", at("ca.key"), "-set_serial", String(Date.now()) + made.size, "-days", "30", "-extfile", ext);
      made.set(name, tls.createSecureContext({ key: fs.readFileSync(key), cert }));
    }
    return made.get(name);
  };
}

/** A proxy server over `mux`. `contextFor(name)` gives the certificate for an https site. */
function createRelay(mux, contextFor) {
  const pass = (req, res, { host, port, path: where }) => {
    mux.open({ host, port }).then((stream) => {
      const headers = { ...req.headers, connection: "close" };
      for (const h of ["proxy-connection", "expect"]) delete headers[h];
      const out = http.request({ method: req.method, path: where, headers, createConnection: () => stream }, (r) => {
        try { res.writeHead(r.statusCode, r.headers); } catch { return res.destroy(); }
        r.pipe(res);
      });
      out.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      req.pipe(out);
    }, (e) => { res.writeHead(403, { "Content-Type": "text/plain" }); res.end(`${e.message}\n`); }).catch(() => res.destroy());
  };

  const server = http.createServer((req, res) => {
    let u;
    try { u = new URL(req.url); } catch { u = null; }
    if (!u || u.protocol !== "http:") { res.writeHead(400); return res.end("not a proxy request\n"); }
    pass(req, res, { host: u.hostname, port: Number(u.port) || 80, path: u.pathname + u.search });
  });

  const secure = https.createServer({
    SNICallback: (name, done) => { try { done(null, contextFor(name)); } catch (e) { done(e); } },
  }, (req, res) => pass(req, res, { host: String(req.socket.servername), port: 443, path: req.url }));
  secure.on("tlsClientError", () => {});

  server.on("connect", (req, socket, head) => {
    const m = /^(.+):(\d+)$/.exec(req.url);
    socket.on("error", () => {});
    if (!m) return socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    // Asked once before the encryption starts, so that a refusal can be said in words.
    mux.open({ host: m[1], port: Number(m[2]) }).then((stream) => {
      stream.destroy();
      if (m[2] !== "443") throw new Error("a tunnel is only for https");
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) socket.unshift(head);
      secure.emit("connection", socket);
    }).catch((e) => socket.end(`HTTP/1.1 403 Forbidden\r\nX-Reason: ${e.message.replace(/[^ -~]/g, " ")}\r\n\r\n`));
  });
  return server;
}

if (require.main === module) {
  // With an argument (bubble.js) the way out is a socket, and connecting to it says ready. Otherwise it is stdin and stdout.
  const way = process.argv[2] ? new (require("net").Socket)() : null;
  const input = way || process.stdin;
  for (const ev of ["end", "error"]) input.on(ev, () => process.exit(0));
  const mux = new Mux({ input, output: way || process.stdout });
  createRelay(mux, certificates()).listen(PORT, "127.0.0.1", () => { if (way) way.connect(process.argv[2]); else process.stderr.write("ready\n"); });
}

module.exports = { createRelay, certificates, PORT, CA };
