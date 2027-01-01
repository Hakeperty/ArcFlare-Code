// The sandbox without Docker, on Linux: bubblewrap (bwrap), which Flatpak uses too.
//
// It gives the same limits as the container: no network card, none of your files but the work folder, none of your
// environment, no rights, and systemd holds it to 4 GB of memory and 512 processes. What differs is that the programs in
// it are this computer's own (/usr, only to read), and that Docker's filter of system calls is not there.

const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { McpServer } = require("../agent/mcp");
const { Mux } = require("./mux");
const { WORK } = require("./box");
const { findBrowser } = require("../mcp/browser");

const LIMITS = ["-p", "MemoryMax=4G", "-p", "MemorySwapMax=0", "-p", "TasksMax=512"];
const scope = (name, ...command) => ["--user", "--scope", "--quiet", "--collect", `--unit=${name}`, ...LIMITS, ...command];

/** The folder and name of a browser that is not in /usr, such as Playwright's. Only a folder that is a browser's own. */
function browserElsewhere(bin = findBrowser()) {
  try {
    const real = fs.realpathSync(bin), dir = path.dirname(real);
    const holdsHome = !path.relative(dir, fs.realpathSync(os.homedir())).startsWith("..");
    return !real.startsWith("/usr/") && !holdsHome && fs.existsSync(path.join(dir, "resources.pak")) ? { dir, name: path.basename(real) } : null;
  } catch { return null; }
}

/** What bwrap is told. `io` is a folder with the socket of the way out. */
function bubbleArgs({ work, input, io, env, files, lib, node = process.execPath, chrome = browserElsewhere() }) {
  const system = ["/bin", "/sbin", "/lib", "/lib64"].flatMap((d) => {
    const st = fs.lstatSync(d, { throwIfNoEntry: false });
    return !st ? [] : st.isSymbolicLink() ? ["--symlink", fs.readlinkSync(d), d] : ["--ro-bind", d, d];
  });
  return ["--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv",
    "--ro-bind", "/usr", "/usr", ...system,
    // Of /etc only what programs need to start: how libraries are found, which fonts and certificates there are.
    ...["ld.so.cache", "alternatives", "fonts", "ssl/openssl.cnf", "ssl/certs", "ca-certificates"].flatMap((f) => ["--ro-bind-try", `/etc/${f}`, `/etc/${f}`]),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--ro-bind", node, "/box/node", ...files.flatMap((f) => ["--ro-bind", path.join(lib, f), `/box/lib/${f}`]),
    "--ro-bind", io, "/io", "--bind", work, WORK, ...(input ? ["--ro-bind", input, "/input"] : []),
    ...(chrome ? ["--ro-bind", chrome.dir, "/box/chrome", "--setenv", "ARCFLARE_CHROME", `/box/chrome/${chrome.name}`] : []), "--chdir", WORK,
    ...Object.entries({ ...env, PATH: "/usr/local/bin:/usr/bin:/bin:/box" }).flatMap(([k, v]) => ["--setenv", k, v]),
    "/bin/sh", "-c", "/box/node /box/lib/sandbox/relay.js /io/way </dev/null >/dev/null 2>&1 & exec /box/node /box/lib/sandbox/box.js"];
}

/** Why it cannot be used here, or null. It is tried, and the limits are read back: some systems forbid the one or ignore the other. */
function problem() {
  const has = (p) => spawnSync("which", [p], { stdio: "ignore" }).status === 0;
  const missing = [["bwrap", "bubblewrap"], ["systemd-run", "systemd"], ["openssl", "openssl"], ["git", "git"]].filter(([p]) => !has(p)).map(([, name]) => name);
  if (missing.length) return `${missing.join(" and ")} is not installed`;
  const r = spawnSync("systemd-run", scope(`arcflare-try-${crypto.randomBytes(4).toString("hex")}`,
    "sh", "-c", 'cd "/sys/fs/cgroup$(sed -n s/^0:://p /proc/self/cgroup)" && cat memory.max pids.max && exec bwrap --unshare-all --unshare-user --disable-userns --ro-bind / / true'),
  { encoding: "utf8", timeout: 20000 });
  if (r.status !== 0) return `it does not work here: ${(r.stderr || "no reason given").trim().split("\n").pop()}`;
  return r.stdout === `${4 * 1024 ** 3}\n512\n` ? null : "systemd does not limit its memory and processes here";
}

/** Start one. Returns what open() in index.js needs: the tools' server, and close(), after which nothing in it runs. */
async function open({ work, input, env, files, lib, onOpen }) {
  const name = `arcflare-sandbox-${crypto.randomBytes(4).toString("hex")}`;
  const io = fs.mkdtempSync(path.join(os.tmpdir(), "arcflare-io-"));
  const door = net.createServer();
  const box = new McpServer("sandbox", { command: "systemd-run", args: scope(name, "bwrap", ...bubbleArgs({ work, input, io, env, files, lib })) });
  let late = null;
  const close = () => {
    clearTimeout(late);
    door.close();
    spawnSync("systemctl", ["--user", "kill", "--signal=KILL", `${name}.scope`], { stdio: "ignore" });
    spawnSync("systemctl", ["--user", "stop", `${name}.scope`], { stdio: "ignore" });   // returns when all of it has ended
    box.stop();
    fs.rmSync(io, { recursive: true, force: true });
  };
  try {
    await new Promise((resolve, reject) => { door.once("error", reject); door.listen(path.join(io, "way"), resolve); });
    const out = new Promise((resolve, reject) => {
      late = setTimeout(() => reject(new Error("the sandbox's way out did not start")), 30000);
      door.once("connection", (way) => {   // the relay comes first, before the model can do anything, and nobody after it
        clearTimeout(late);
        door.close();
        way.on("error", () => {});
        new Mux({ input: way, output: way, onOpen });
        resolve();
      });
    });
    await Promise.all([box.start(60000), out]);
  } catch (e) { close(); throw e; }
  return { name, box, close };
}

module.exports = { open, problem, bubbleArgs, browserElsewhere };
