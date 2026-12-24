// Writes the phone Arcs' instructions and the short ArcProof guide into lib/hub/ui/phonearcs.js, from the files they come from.
// Run it after changing one of those: node test/_phonearcs-texts.js. phonearcs.test.js fails until it was.
const fs = require("node:fs");
const path = require("node:path");
const repo = path.join(__dirname, "..");
const { parse } = require("../lib/modelfile");
const FILES = { "arc-pocket": "arc-pocket", arc: "phone/arc", "arc-think": "phone/arc-think", "arc-code": "phone/arc-code" };
const read = (...p) => fs.readFileSync(path.join(repo, ...p), "utf8").replaceAll("\r\n", "\n");
const js = (s) => s.split("\n").map((l, i, a) => JSON.stringify(l + (i < a.length - 1 ? "\n" : ""))).join(" +\n    ");
const block = () => "  // texts:start\n  var TEXT = {\n" +
  Object.entries(FILES).map(([id, f]) => `    ${JSON.stringify(id)}: ${js(parse(read("lib", "arcs", f + ".Modelfile")).system.trim())},`).join("\n") +
  `\n  };\n  var GUIDE = ${js(read("lib", "arcproof", "phone.md").trim())};\n  // texts:end`;
const UI = path.join(repo, "lib", "hub", "ui", "phonearcs.js");
const put = (s) => s.replace(/ {2}\/\/ texts:start[\s\S]*\/\/ texts:end/, () => block());
module.exports = { put, UI, FILES };
if (require.main === module) fs.writeFileSync(UI, put(fs.readFileSync(UI, "utf8")));
