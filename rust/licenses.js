// The licences of everything inside the Rust program, which have to go along with it: node rust/licenses.js [more files] > file
// Stops at a library that has no licence text or one that we do not take (rule 6).
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const OK = ["MIT", "Apache-2.0", "ISC", "BSD-3-Clause", "Zlib", "0BSD", "Unlicense", "Unicode-3.0", "BSL-1.0", "CDLA-Permissive-2.0", "Apache-2.0 WITH LLVM-exception"];
const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, cwd: __dirname });

/** "(MIT OR Apache-2.0) AND ISC": of each AND part one choice must be fine. */
const allowed = (expr) => String(expr || "").split(" AND ").every((part) => part.replace(/[()]/g, "").split(/ OR |\//).some((l) => OK.includes(l.trim())));

function main() {
  const meta = JSON.parse(run("cargo", ["metadata", "--format-version", "1", "--locked"]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const used = new Set();
  // Without what is only there for tests.
  (function walk(id) {
    if (used.has(id)) return;
    used.add(id);
    for (const d of nodes.get(id).deps) if (d.dep_kinds.some((k) => k.kind !== "dev")) walk(d.pkg);
  })(meta.resolve.root);
  const texts = new Map(); // a text, and whose it is: many have the same one
  const out = ["ArcFlare's Rust version is under the MIT licence (https://github.com/Hakeperty/ArcFlare-Code/blob/main/LICENSE).\nIt contains the libraries below, each under its own licence."];
  const bad = [];
  for (const p of meta.packages.filter((q) => used.has(q.id) && q.id !== meta.resolve.root)) {
    const at = path.dirname(p.manifest_path);
    const files = fs.readdirSync(at).filter((f) => /^(licen[cs]e|copying|copyright|notice|unlicense)/i.test(f) && fs.statSync(path.join(at, f)).isFile());
    // The Boost licence does not ask for its text with a program that is built.
    if (!allowed(p.license) || (!files.length && p.license !== "BSL-1.0")) bad.push(`${p.name} ${p.version}: ${p.license || "no licence"}, ${files.length} licence files`);
    const who = `${p.name} ${p.version} (${p.license}) ${p.repository || ""}`.trim();
    for (const text of files.length ? files.map((f) => fs.readFileSync(path.join(at, f), "utf8").trim()) : [""]) texts.set(text, [...(texts.get(text) || []), who]);
  }
  if (bad.length) { console.error("not to be shipped:\n  " + bad.join("\n  ")); process.exit(1); }
  for (const [text, who] of texts) out.push(`${who.join("\n")}\n\n${text}`.trim());
  // Rust's own library.
  const std = path.join(run("rustc", ["--print", "sysroot"]).trim(), "share/doc/rust/COPYRIGHT-library.html");
  out.push(fs.readFileSync(std, "utf8").replace(/<style[^]*?<\/style>|<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/\n\s*\n\s*\n+/g, "\n\n").trim());
  for (const f of process.argv.slice(2)) out.push(fs.readFileSync(f, "utf8").trim());
  process.stdout.write(out.join("\n\n" + "-".repeat(80) + "\n\n") + "\n");
}

if (require.main === module) main();
module.exports = { allowed };
