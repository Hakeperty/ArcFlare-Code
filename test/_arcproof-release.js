// A stand-in for GitHub's releases of ArcProof, for the tests. Its compiler is a script, so it runs on Linux and macOS only.
const crypto = require("crypto");
const http = require("http");

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
/** Says "proven", unless the program returns `a` where it should return `b`, as the wrong one in lib/arcproof-install.js does. */
const compiler = (mark = "") => Buffer.from(`#!${process.execPath}
const text = require("fs").readFileSync(process.argv[3], "utf8"); // ${mark}
const proven = text.includes("return b;");
console.log(JSON.stringify({ proven, problems: [] }));
process.exit(proven ? 0 : 1);
`);
const TEXTS = { "guide.md": "GUIDE\n", LICENSE: "Free to use.\n", "skills/arcproof/SKILL.md": "---\nname: arcproof\ndescription: x\n---\nSKILL\n", "library/math.arcp": "// math\n" };

/**
 * { api, set, asked, close }. set({ version, program, texts, name, json, assets, status, body }) says what the newest release is:
 * `json` changes the texts file, `assets` the list of files, and `body` is sent instead of GitHub's answer.
 */
async function fakeRelease({ name }) {
  let now = { status: 404 };
  const asked = [];
  const s = http.createServer((q, res) => {
    asked.push(q.url);
    const file = now.files && now.files[q.url.slice(1)];
    if (file) return now.slow ? res.write(file.subarray(0, 10)) : res.end(file);
    res.statusCode = q.url === "/releases/latest" ? now.status || 200 : 404;
    res.end(now.body ?? JSON.stringify({ tag_name: now.tag, assets: now.assets }));
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const api = `http://127.0.0.1:${s.address().port}`;
  function set({ version = "0.1.0", program = compiler(version), texts = TEXTS, json = (j) => j, assets = (a) => a, ...rest } = {}) {
    const made = json({ format: 1, version, compilers: { [name]: sha(program) }, files: texts });
    const files = { [name]: program, "arcproof-texts.json": Buffer.from(typeof made === "string" ? made : JSON.stringify(made)) };
    now = { files, tag: `v${version}`, ...rest,
      assets: assets(Object.entries(files).map(([n, b]) => ({ name: n, size: b.length, digest: `sha256:${sha(b)}`, browser_download_url: `${api}/${n}` }))) };
  }
  return { api, set, asked, none: () => { now = { status: 404 }; }, close: () => { s.closeAllConnections(); s.close(); } };
}

module.exports = { fakeRelease, compiler, TEXTS };
