// `arcflare rust`: the Rust version of the CLI, to try beside this one (see rust/README.md). Each release has it for five
// systems, built by .github/workflows/rust-build.yml. It goes into ~/.arcflare/rust, and changes nothing about `arcflare` itself.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { getJson, download } = require("./download");
const { assetDigest } = require("./engine-install");

const { version: VERSION } = require("../package.json");
const API = "https://api.github.com/repos/Hakeperty/ArcFlare-Code";
const LICENSES = "arcflare-rust-licenses.txt";

const dir = (home = process.env.ARCFLARE_HOME || path.join(os.homedir(), ".arcflare")) => path.join(home, "rust");
const program = (home) => path.join(dir(home), "arcflare" + (process.platform === "win32" ? ".exe" : ""));

/** The release's file for a machine, or null when there is none. Windows on ARM runs the x64 one itself. */
function assetName(platform = process.platform, arch = process.arch) {
  if (platform === "win32") return "arcflare-rust-win32-x64.exe";
  return ["linux", "darwin"].includes(platform) && ["x64", "arm64"].includes(arch) ? `arcflare-rust-${platform}-${arch}` : null;
}

/** Download the Rust version of this release and check that it runs. Returns the program's path. */
async function install({ home, api = API, version = VERSION, onStep = () => {}, onProgress } = {}) {
  const name = assetName();
  if (!name) throw new Error(`there is no Rust version for ${process.platform} ${process.arch} yet`);
  onStep(`finding the Rust version of ${version}`);
  const rel = await getJson(`${api}/releases/tags/v${version}`).catch((e) => {
    if (e.status === 404) return { assets: [] };
    throw e;
  });
  const assets = [name, LICENSES].map((n) => (rel.assets || []).find((a) => a.name === n));
  if (assets.includes(undefined)) throw new Error(`release ${version} has no Rust version for this machine. It is added some time after a release comes out: https://github.com/Hakeperty/ArcFlare-Code/releases/tag/v${version} shows whether it is there`);
  const without = assets.find((a) => !assetDigest(a));
  if (without) throw new Error(`GitHub gives no checksum for ${without.name}, so it is not installed`);
  // In a folder of its own until it has started once, so that the one from before stays when this one does not work.
  const fresh = path.join(dir(home), "new"), exe = path.join(fresh, path.basename(program(home)));
  for (const [asset, to] of [[assets[0], exe], [assets[1], path.join(fresh, LICENSES)]]) {
    onStep(`downloading ${asset.name}`);
    await download(asset.browser_download_url, to, { size: asset.size, sha256: assetDigest(asset), onProgress });
  }
  if (process.platform !== "win32") fs.chmodSync(exe, 0o755);
  // Where it finds the rest of ArcFlare, for the commands that it does not have itself.
  fs.writeFileSync(path.join(fresh, "node.json"), JSON.stringify({ node: process.execPath, script: path.join(__dirname, "..", "bin", "arcflare.js") }) + "\n");
  onStep("checking it runs");
  const r = spawnSync(exe, ["--version"], { encoding: "utf8", timeout: 30000, windowsHide: true });
  if (r.status !== 0) throw new Error(`it does not start here: ${String(r.stderr || r.error || `exit ${r.status}`).trim()}`);
  // The program first: when Windows refuses that, nothing has changed.
  unlessRunning(() => fs.renameSync(exe, program(home)));
  for (const f of [LICENSES, "node.json"]) fs.renameSync(path.join(fresh, f), path.join(dir(home), f));
  fs.rmSync(fresh, { recursive: true, force: true });
  return program(home);
}

/** Windows does not replace or delete a program that is running. */
function unlessRunning(change) {
  try { change(); } catch (e) {
    throw ["EPERM", "EBUSY", "EACCES"].includes(e.code) ? new Error("the Rust version cannot be changed right now. If it is still running, close it, and run this again") : e;
  }
}

function remove(home) {
  unlessRunning(() => fs.rmSync(program(home), { force: true }));
  fs.rmSync(dir(home), { recursive: true, force: true });
}

module.exports = { assetName, install, remove, program, LICENSES };
