// Runs inside the sandbox: a web proxy on 127.0.0.1 whose other end is the
// computer, through this process's stdin and stdout. The browser, curl, git,
// pip and npm in the sandbox are pointed at it. It decides nothing: whether a
// site may be reached is settled on the other side (index.js).

const http = require("http");
const { Mux } = require("./mux");

const PORT = 3128;

/** A proxy server over `mux`: CONNECT for https, whole addresses for http. */
function createRelay(mux) {
  const server = http.createServer((req, res) => {
    let u;
    try { u = new URL(req.url); } catch { u = null; }
    if (!u || u.protocol !== "http:") { res.writeHead(400); return res.end("not a proxy request\n"); }
    mux.open({ host: u.hostname, port: Number(u.port) || 80 }).then((stream) => {
      const headers = { ...req.headers, host: u.host, connection: "close" };
      delete headers["proxy-connection"];
      const out = http.request({ method: req.method, path: u.pathname + u.search, headers, createConnection: () => stream }, (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      out.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      req.pipe(out);
    }, (e) => { res.writeHead(403, { "Content-Type": "text/plain" }); res.end(`${e.message}\n`); });
  });
  server.on("connect", (req, socket, head) => {
    const m = /^(.+):(\d+)$/.exec(req.url);
    socket.on("error", () => {});
    if (!m) return socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    mux.open({ host: m[1].replace(/^\[|\]$/g, ""), port: Number(m[2]) }).then((stream) => {
      stream.on("error", () => socket.destroy());
      socket.on("close", () => stream.destroy());
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) stream.write(head);
      socket.pipe(stream).pipe(socket);
    }, (e) => socket.end(`HTTP/1.1 403 Forbidden\r\nX-Reason: ${e.message.replace(/[^ -~]/g, " ")}\r\n\r\n`));
  });
  return server;
}

if (require.main === module) {
  const mux = new Mux({ input: process.stdin, output: process.stdout });
  process.stdin.on("end", () => process.exit(0));
  createRelay(mux).listen(PORT, "127.0.0.1", () => process.stderr.write("ready\n"));
}

module.exports = { createRelay, PORT };
