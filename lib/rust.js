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
  if (assets.includes(undefined)) throw new Error(`release ${version} has no Rust version for this machine. It is built after a release comes out, so try again in an hour`);
  const exe = program(home);
  for (const [asset, to] of [[assets[1], path.join(dir(home), LICENSES)], [assets[0], exe]]) {
    const sha256 = assetDigest(asset);
    if (!sha256) throw new Error(`GitHub gives no checksum for ${asset.name}, so it is not installed`);
    onStep(`downloading ${asset.name}`);
    await download(asset.browser_download_url, to, { size: asset.size, sha256, onProgress });
  }
  if (process.platform !== "win32") fs.chmodSync(exe, 0o755);
  // Where it finds the rest of ArcFlare, for the commands that it does not have itself.
  fs.writeFileSync(path.join(dir(home), "node.json"), JSON.stringify({ node: process.execPath, script: path.join(__dirname, "..", "bin", "arcflare.js") }) + "\n");
  onStep("checking it runs");
  const r = spawnSync(exe, ["--version"], { encoding: "utf8", timeout: 30000, windowsHide: true });
  if (r.status !== 0) throw new Error(`it does not start here: ${String(r.stderr || r.error || `exit ${r.status}`).trim()}`);
  return exe;
}

const remove = (home) => fs.rmSync(dir(home), { recursive: true, force: true });

module.exports = { assetName, install, remove, program, LICENSES };
