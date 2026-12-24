"use strict";
// BEHAVIOUR test of the agent's file work: FileWork.java, ChangeLog.java and PhonePath.java are pure Java, so this
// compiles the REAL sources with javac and runs them on ordinary folders. Only SafTree and PhoneFilesPlugin (which hand
// FileWork the folders Android granted) need a phone. Skipped (loudly) when no JDK is installed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const SRC = path.join(__dirname, "..", "android", "app", "src", "agent", "java", "net", "arcflare", "app");
const jdk = spawnSync("javac", ["-version"], { encoding: "utf8" });
const opts = { skip: !jdk.error && jdk.status === 0 ? false : "no JDK (javac) installed: FileWork.java was NOT executed" };

// A folder on this computer as a FileWork.Tree. `fail` breaks one operation, the way a full card or a storage app might.
const PROBE = `package net.arcflare.app;
import java.io.*; import java.nio.charset.StandardCharsets; import java.nio.file.*; import java.util.*;
public class Probe {
  static String fail = "";
  static class Dir implements FileWork.Tree {
    final File top; final boolean w; Dir(File top, boolean w) { this.top = top; this.w = w; }
    public String key() { return top.getName(); } public String root() { return top.getPath(); } public boolean writable() { return w; }
    public List<FileWork.Doc> children(String d) throws IOException { File[] fs = new File(d).listFiles(); if (fs == null) throw new IOException("cannot list"); List<FileWork.Doc> o = new ArrayList<>();
      for (File f : fs) { o.add(new FileWork.Doc(f.getPath(), f.getName(), f.isDirectory(), f.isDirectory() ? 0 : f.length())); if (f.getName().equals("twice.txt")) o.add(new FileWork.Doc(f.getPath() + "#2", "twice.txt", false, 1)); } return o; }
    public InputStream open(String d) throws IOException { return new FileInputStream(d); }
    public OutputStream replace(String d) throws IOException { if (fail.equals("short") && new File(d).getPath().startsWith(top.getPath())) return new FileOutputStream(d) { int n; public void write(byte[] b, int o, int l) throws IOException { super.write(b, o, Math.max(0, l - 1)); } public void write(byte[] b) throws IOException { write(b, 0, b.length); } }; return new FileOutputStream(d); }
    public String create(String p, String n, boolean dir) throws IOException { File f = new File(p, n.replace(':', '_')); if (f.exists()) throw new IOException("exists"); if (dir ? !f.mkdir() : !f.createNewFile()) throw new IOException("no"); return f.getPath(); }
    public String rename(String d, String n) throws IOException { File t = new File(new File(d).getParent(), n); if (!new File(d).renameTo(t)) throw new IOException("no"); return t.getPath(); }
    public String move(String d, String a, String b) throws IOException { if (fail.equals("nomove")) return null; File t = new File(b, new File(d).getName()); if (!new File(d).renameTo(t)) throw new IOException("no"); return t.getPath(); }
    public void delete(String d) throws IOException { if (fail.equals("delete")) throw new IOException("busy"); rm(new File(d)); }
  }
  static void rm(File f) { File[] x = f.listFiles(); if (x != null) for (File y : x) rm(y); f.delete(); }
  static String js(Object v) {
    if (v == null) return "null"; if (v instanceof Boolean || v instanceof Number) return v.toString();
    if (v instanceof Map) { StringJoiner j = new StringJoiner(",", "{", "}"); for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) j.add(js(e.getKey()) + ":" + js(e.getValue())); return j.toString(); }
    if (v instanceof List) { StringJoiner j = new StringJoiner(",", "[", "]"); for (Object x : (List<?>) v) j.add(js(x)); return j.toString(); }
    StringBuilder s = new StringBuilder("\\""); for (char c : v.toString().toCharArray()) s.append(c < 32 || c > 126 || c == '"' || c == '\\\\' ? String.format("\\\\u%04x", (int) c) : "" + c); return s.append('"').toString();
  }
  public static void main(String[] argv) throws Exception {
    File base = new File(argv[0]); FileWork w = new FileWork(new ChangeLog(new File(base, "log")));
    FileWork.Trees trees = k -> k.equals("Gone") ? null : new Dir(new File(base, k), !k.equals("Locked"));
    BufferedReader r = new BufferedReader(new InputStreamReader(System.in, "UTF-8")); String l;
    while ((l = r.readLine()) != null) {
      String[] a = l.split(" ", -1); for (int i = 1; i < a.length; i++) a[i] = a[i].equals("~") ? null : new String(Base64.getDecoder().decode(a[i]), "UTF-8");
      Object o;
      try { FileWork.Tree t = a.length > 1 ? trees.get(a[1]) : null;
        switch (a[0]) {
          case "list": o = w.list(t, a[2]); break; case "read": o = w.read(t, a[2], Long.parseLong(a[3])); break; case "stat": o = w.stat(t, a[2]); break;
          case "find": o = w.find(t, a[2], a[3], a[4]); break; case "write": o = w.write(t, a[2], a[3], a[4]); break; case "mkdir": o = w.mkdir(t, a[2]); break;
          case "move": o = w.move(t, a[2], trees.get(a[3]), a[4]); break; case "copy": o = w.copy(t, a[2], trees.get(a[3]), a[4]); break;
          case "remove": o = w.delete(t, a[2]); break; case "undo": o = w.undo(trees, a[1]); break; case "changes": o = w.changes(); break; case "clear": w.forgetChanges(); o = null; break;
          case "fail": fail = a[1]; o = null; break;
          case "poke": Files.write(new File(base, a[1]).toPath(), a[2].getBytes(StandardCharsets.UTF_8)); o = null; break;
          case "child": o = PhonePath.childOk(a[1], a[2], a[3], a[4]); break; case "match": o = FileWork.matches(a[1], a[2]); break;
          default: throw new Error(a[0]); }
      } catch (FileWork.Refused e) { o = FileWork.map("refused", e.getMessage()); } catch (IOException e) { o = FileWork.map("failed", e.getMessage()); }
      System.out.println(js(o)); System.out.flush();
    } } }
`;

let out;
function build() {
  if (out) return out;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filework-"));
  const pkg = path.join(dir, "src", "net", "arcflare", "app");
  fs.mkdirSync(pkg, { recursive: true });
  const files = ["PhonePath.java", "ChangeLog.java", "FileWork.java"];
  for (const f of files) fs.copyFileSync(path.join(SRC, f), path.join(pkg, f));
  fs.writeFileSync(path.join(pkg, "Probe.java"), PROBE);
  const classes = path.join(dir, "out");
  const c = spawnSync("javac", ["-encoding", "UTF-8", "--release", "17", "-d", classes, ...files.concat("Probe.java").map((f) => path.join(pkg, f))], { encoding: "utf8" });
  assert.equal(c.status, 0, "javac failed: " + c.stderr);
  return (out = classes);
}

/** Two shared folders, Notes (writable) and Locked (reading only), in a fresh place on disk. */
function place(files) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "filework-run-"));
  for (const d of ["Notes", "Locked", "Second"]) fs.mkdirSync(path.join(base, d));
  for (const [p, text] of Object.entries(files || {})) { fs.mkdirSync(path.dirname(path.join(base, p)), { recursive: true }); fs.writeFileSync(path.join(base, p), text); }
  const enc = (a) => (a === null ? "~" : Buffer.from(String(a)).toString("base64"));
  return {
    base,
    text: (p) => fs.readFileSync(path.join(base, p), "utf8"),
    has: (p) => fs.existsSync(path.join(base, p)),
    /** Runs commands in one go; each is [name, ...arguments]. Returns their answers. */
    run(...cmds) {
      const r = spawnSync("java", ["-Dfile.encoding=UTF-8", "-Dsun.jnu.encoding=UTF-8", "-cp", build(), "net.arcflare.app.Probe", base],
        { input: cmds.map(([n, ...a]) => [n, ...a.map(enc)].join(" ") + "\n").join(""), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C.UTF-8" } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    },
  };
}
const last = (answers) => answers[answers.length - 1];
const sha = (s) => require("node:crypto").createHash("sha256").update(s).digest("hex");

test("list: folders first, then names in order; a path outside the folder is refused", opts, () => {
  const p = place({ "Notes/b.txt": "bb", "Notes/a.txt": "a", "Notes/zoo/x.txt": "", "secret.txt": "no" });
  const [l, up, up2, back, none, file] = p.run(["list", "Notes", ""], ["list", "Notes", ".."], ["read", "Notes", "../secret.txt", 0], ["read", "Notes", "zoo\\..\\..\\secret.txt", 0], ["list", "Notes", "nope"], ["list", "Notes", "a.txt"]);
  assert.deepEqual(l, { entries: [{ name: "zoo", dir: true, size: 0 }, { name: "a.txt", dir: false, size: 1 }, { name: "b.txt", dir: false, size: 2 }], truncated: false });
  for (const x of [up, up2, back]) assert.match(x.refused, /path is not allowed/);
  assert.equal(none.refused, "there is no nope");
  assert.equal(file.refused, "that is a file, not a folder");
});

test("no operation reaches outside the shared folder, by any spelling of the way out, and nothing there changes", opts, () => {
  const ways = ["..", "../secret.txt", "../Second/s.txt", "zoo/../../secret.txt", "./../secret.txt", "/../secret.txt", "//..//secret.txt", "zoo/..", "..\\secret.txt", "zoo\\..\\..\\secret.txt", ".. /secret.txt", "../secret.txt\u0000.txt"];
  const p = place({ "Notes/a.txt": "a", "Notes/zoo/x.txt": "", "Second/s.txt": "s", "secret.txt": "no" });
  const before = fs.readdirSync(p.base).filter((n) => n !== "log").sort();
  const cmds = ways.flatMap((w) => [
    ["list", "Notes", w], ["read", "Notes", w, 0], ["stat", "Notes", w], ["find", "Notes", w, null, "no"], ["write", "Notes", w, "x", ""], ["write", "Notes", w, "x", sha("no")], ["mkdir", "Notes", w], ["remove", "Notes", w],
    ["move", "Notes", w, "Notes", "b.txt"], ["move", "Notes", "a.txt", "Notes", w], ["move", "Notes", "a.txt", "Second", w], ["copy", "Notes", w, "Notes", "b.txt"], ["copy", "Notes", "a.txt", "Notes", w],
  ]);
  p.run(...cmds).forEach((r, i) => assert.match(r.refused || "", /path is not allowed/, JSON.stringify(cmds[i])));
  // An absolute path is a path inside the folder, never one of the phone's.
  const abs = path.join(p.base, "secret.txt");
  const [r, w, made] = p.run(["read", "Notes", abs, 0], ["write", "Notes", abs, "x", ""], ["write", "Notes", "/new.txt", "x", ""]);
  assert.match(r.refused, /^there is no /);
  assert.match(w.refused, /^there is no /);
  assert.equal(made.created, true);
  assert.equal(p.text("Notes/new.txt"), "x");
  assert.deepEqual(fs.readdirSync(p.base).filter((n) => n !== "log").sort(), before);
  assert.deepEqual([p.text("secret.txt"), p.text("Second/s.txt"), p.text("Notes/a.txt")], ["no", "s", "a"]);
});

test("read: any part of a long file, past the 64 KB of one read, and never a binary file", opts, () => {
  const long = Array.from({ length: 30000 }, (_, i) => "line " + i + " \u00e9").join("\n");
  const p = place({ "Notes/long.txt": long, "Notes/pic.png": Buffer.from([137, 80, 78, 71, 0, 1, 2]) });
  const [a, b, end, past, bin, near] = p.run(["read", "Notes", "long.txt", 0], ["read", "Notes", "long.txt", 200000], ["read", "Notes", "long.txt", long.length - 5], ["read", "Notes", "long.txt", long.length + 9], ["read", "Notes", "pic.png", 0], ["read", "Notes", "LONG.txt", 0]);
  assert.equal(a.text, long.slice(0, 65536));
  assert.equal(a.more, true);
  assert.equal(b.text, long.slice(200000, 265536));
  assert.deepEqual(end, { text: long.slice(-5), start: long.length - 5, more: false });
  assert.match(past.refused, new RegExp("past the end; the file has " + long.length + " characters"));
  assert.equal(bin.refused, "that is not a text file");
  assert.equal(near.refused, "there is no LONG.txt; there is long.txt");
});

test("find: by name with and without *, by text with the line, and in one subfolder only", opts, () => {
  const p = place({ "Notes/todo.txt": "Buy milk\nCall Anna\nmilk again", "Notes/work/plan.md": "Anna leads", "Notes/work/Todo old.txt": "x", "Notes/x.bin": Buffer.from([0, 65, 110, 110, 97]) });
  const [n, star, t, both, sub, none] = p.run(["find", "Notes", "", "todo", null], ["find", "Notes", "", "*.md", null], ["find", "Notes", "", null, "ANNA"], ["find", "Notes", "", "*.txt", "milk"], ["find", "Notes", "work", "o", ""], ["find", "Notes", "", " ", null]);
  assert.deepEqual(n.hits.map((h) => h.path), ["work/Todo old.txt", "todo.txt"]);
  assert.deepEqual(star.hits.map((h) => h.path), ["work/plan.md"]);
  assert.deepEqual(t.hits.map((h) => [h.path, h.line, h.text]), [["work/plan.md", 1, "Anna leads"], ["todo.txt", 2, "Call Anna"]]);
  assert.deepEqual(both.hits.map((h) => h.line), [1, 3]);
  assert.deepEqual(sub.hits.map((h) => h.path), ["work/Todo old.txt"]);
  assert.match(none.refused, /say what to look for/);
  assert.equal(t.more, false);
  assert.deepEqual(p.run(["match", "a*b*c", "aXbYc"], ["match", "a*b", "ab"], ["match", "a*a", "a"], ["match", "*", "x"], ["match", "a*b*b", "aXb"]), [true, true, false, true, false]);
});

test("find stops at its limit and says that there is more", opts, () => {
  const p = place(Object.fromEntries(Array.from({ length: 60 }, (_, i) => ["Notes/n" + i + ".txt", "hit"])));
  const [r] = p.run(["find", "Notes", "", null, "hit"]);
  assert.equal(r.hits.length, 40);
  assert.equal(r.more, true);
});

test("write: a new file only where nothing is, an old one only as the person saw it; both can be undone", opts, () => {
  const p = place({ "Notes/a.txt": "old", "Notes/Case.txt": "c" });
  const [s, made, again, caps, nodir, blind, stale, ok, list] = p.run(["stat", "Notes", "a.txt"], ["write", "Notes", "new.txt", "hi \u{1F600}", ""], ["write", "Notes", "new.txt", "x", ""], ["write", "Notes", "case.TXT", "x", ""],
    ["write", "Notes", "no/such.txt", "x", ""], ["write", "Notes", "a.txt", "x", ""], ["write", "Notes", "a.txt", "x", sha("other")], ["write", "Notes", "a.txt", "newer", sha("old")], ["changes"]);
  assert.deepEqual(s, { exists: true, writable: true, dir: false, size: 3, sha: sha("old"), text: "old" });
  assert.equal(made.created, true);
  assert.match(again.refused, /already a file new\.txt/);
  assert.match(caps.refused, /already Case\.txt, which differs only in capital letters/);
  assert.equal(nodir.refused, "there is no folder no");
  assert.match(blind.refused, /already a file/);
  assert.match(stale.refused, /changed since it was shown/);
  assert.equal(ok.created, false);
  assert.deepEqual(list.map((c) => [c.kind, c.path]), [["edit", "a.txt"], ["new", "new.txt"]], "refused writes leave nothing behind");
  assert.equal(p.text("Notes/new.txt"), "hi \u{1F600}");
  p.run(["undo", ok.change], ["undo", made.change]);
  assert.equal(p.text("Notes/a.txt"), "old");
  assert.equal(p.has("Notes/new.txt"), false);
  assert.match(last(p.run(["undo", ok.change])).refused, /not kept any more/);
});

test("undo never overwrites what the person did since", opts, () => {
  const p = place({ "Notes/a.txt": "old", "Notes/d.txt": "d" });
  const [e, n, d, f] = p.run(["write", "Notes", "a.txt", "agent", sha("old")], ["write", "Notes", "n.txt", "agent", ""], ["remove", "Notes", "d.txt"], ["mkdir", "Notes", "box"]);
  const r = p.run(["poke", "Notes/a.txt", "mine"], ["poke", "Notes/n.txt", "mine"], ["poke", "Notes/d.txt", "mine"], ["poke", "Notes/box/in.txt", "mine"], ["undo", e.change], ["undo", n.change], ["undo", d.change], ["undo", f.change], ["changes"]);
  assert.match(r[4].refused, /changed since/);
  assert.match(r[5].refused, /changed since/);
  assert.match(r[6].refused, /already a file d\.txt/);
  assert.match(r[7].refused, /not empty any more/);
  assert.equal(r[8].length, 4, "a refused undo keeps the change");
  for (const x of ["a.txt", "n.txt", "d.txt", "box/in.txt"]) assert.equal(p.text("Notes/" + x), "mine");
});

test("a write the storage does not keep is an error, and the old text is put back", opts, () => {
  const p = place({ "Notes/a.txt": "old text" });
  const r = p.run(["fail", "short"], ["write", "Notes", "n.txt", "new text", ""], ["changes"], ["write", "Notes", "a.txt", "new text", sha("old text")], ["fail", ""], ["changes"]);
  assert.match(r[1].failed, /did not keep the whole file/);
  assert.equal(p.has("Notes/n.txt"), false, "no half file is left");
  assert.deepEqual(r[2], []);
  assert.match(r[3].failed, /did not keep the whole file/);
  // The storage is still broken when the old text is put back, so the change stays listed and its undo works later.
  assert.equal(r[5].length, 1);
  p.run(["undo", r[5][0].id]);
  assert.equal(p.text("Notes/a.txt"), "old text");
});

test("delete keeps a full copy of a file or a folder, and undo puts it back", opts, () => {
  const pic = Buffer.from([0, 1, 2, 255, 0]);
  const p = place({ "Notes/box/a.txt": "a", "Notes/box/in/b.bin": pic, "Notes/one.txt": "1" });
  fs.mkdirSync(path.join(p.base, "Notes/box/empty"));
  const [root, d, one] = p.run(["remove", "Notes", ""], ["remove", "Notes", "box"], ["remove", "Notes", "one.txt"]);
  assert.match(root.refused, /shared folder itself/);
  assert.equal(d.items, 5);
  assert.equal(p.has("Notes/box") || p.has("Notes/one.txt"), false);
  p.run(["undo", d.change], ["undo", one.change]);
  assert.equal(p.text("Notes/box/a.txt") + p.text("Notes/one.txt"), "a1");
  assert.deepEqual(fs.readFileSync(path.join(p.base, "Notes/box/in/b.bin")), pic);
  assert.ok(p.has("Notes/box/empty"));
});

test("a delete that fails leaves the file, and no entry in the bin", opts, () => {
  const p = place({ "Notes/a.txt": "a" });
  const r = p.run(["fail", "delete"], ["remove", "Notes", "a.txt"], ["changes"]);
  assert.equal(r[1].failed, "busy");
  assert.deepEqual(r[2], []);
  assert.equal(p.text("Notes/a.txt"), "a");
});

test("move: rename, into a folder, into another shared folder, with and without the storage's own move; undo each", opts, () => {
  for (const mode of ["", "nomove"]) {
    const p = place({ "Notes/a.txt": "a", "Notes/b.txt": "b", "Notes/in/x.txt": "x" });
    const r = p.run(["fail", mode], ["move", "Notes", "a.txt", "Notes", "A.txt"], ["move", "Notes", "b.txt", "Notes", "in/b.txt"], ["move", "Notes", "in", "Second", "out"], ["move", "Notes", "A.txt", "Notes", "nope/a.txt"]);
    assert.equal(r[1].path, "A.txt");
    assert.equal(r[4].refused, "there is no folder nope");
    assert.equal(p.text("Second/out/b.txt") + p.text("Second/out/x.txt") + p.text("Notes/A.txt"), "bxa");
    assert.equal(p.has("Notes/in"), false);
    const u = p.run(["fail", mode], ["undo", r[3].change], ["undo", r[2].change], ["undo", r[1].change], ["changes"]);
    assert.deepEqual(u[4], []);
    assert.equal(p.text("Notes/a.txt") + p.text("Notes/b.txt") + p.text("Notes/in/x.txt"), "abx");
    assert.equal(p.has("Second/out"), false);
  }
});

test("move and copy never replace anything, and a folder cannot go into itself", opts, () => {
  const p = place({ "Notes/a.txt": "a", "Notes/b.txt": "b", "Notes/box/c.txt": "c" });
  const r = p.run(["move", "Notes", "a.txt", "Notes", "b.txt"], ["copy", "Notes", "a.txt", "Notes", "b.txt"], ["move", "Notes", "box", "Notes", "box/box"], ["copy", "Notes", "box", "Notes", "box/again"], ["move", "Notes", "", "Second", "all"], ["changes"]);
  assert.match(r[0].refused, /already a file b\.txt/);
  assert.match(r[1].refused, /already a file b\.txt/);
  assert.match(r[2].refused, /cannot go inside itself/);
  assert.match(r[3].refused, /cannot go inside itself/);
  assert.match(r[4].refused, /shared folder itself/);
  assert.deepEqual(r[5], []);
  assert.equal(p.text("Notes/b.txt"), "b");
});

test("copy: a whole folder, and its undo removes only an untouched copy", opts, () => {
  const p = place({ "Notes/box/c.txt": "c", "Notes/box/in/d.txt": "d" });
  const [c, d] = p.run(["copy", "Notes", "box", "Second", "box"], ["copy", "Notes", "box/c.txt", "Notes", "c2.txt"]);
  assert.equal(p.text("Second/box/in/d.txt"), "d");
  const r = p.run(["poke", "Second/box/in/d.txt", "mine"], ["undo", c.change], ["undo", d.change]);
  assert.match(r[1].refused, /changed since/);
  assert.equal(p.text("Second/box/in/d.txt"), "mine");
  assert.equal(p.has("Notes/c2.txt"), false);
});

test("a folder shared for reading only is read, and never changed", opts, () => {
  const p = place({ "Locked/a.txt": "a", "Notes/b.txt": "b" });
  const r = p.run(["read", "Locked", "a.txt", 0], ["write", "Locked", "n.txt", "x", ""], ["write", "Locked", "a.txt", "x", sha("a")], ["mkdir", "Locked", "d"], ["remove", "Locked", "a.txt"], ["move", "Locked", "a.txt", "Notes", "a.txt"], ["move", "Notes", "b.txt", "Locked", "b.txt"], ["copy", "Notes", "b.txt", "Locked", "b.txt"], ["copy", "Locked", "a.txt", "Notes", "a.txt"]);
  assert.equal(r[0].text, "a");
  for (const x of r.slice(1, 8)) assert.match(x.refused, /reading only/);
  assert.equal(r[8].path, "a.txt", "copying out of it is only reading");
  assert.deepEqual(fs.readdirSync(path.join(p.base, "Locked")), ["a.txt"]);
});

test("stat: a file that is not UTF-8 text, or too large, gives no text to edit; a folder says how much it holds", opts, () => {
  const p = place({ "Notes/latin.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9]), "Notes/big.txt": "x".repeat(300000), "Notes/box/a": "1", "Notes/box/b": "2" });
  const [latin, big, box, none] = p.run(["stat", "Notes", "latin.txt"], ["stat", "Notes", "big.txt"], ["stat", "Notes", "box"], ["stat", "Notes", "nope.txt"]);
  assert.equal(latin.why, "it is not a text file");
  assert.equal(big.why, "it is larger than 256 KB");
  assert.equal(latin.text === undefined && big.sha === undefined, true);
  assert.equal(box.items, 3);
  assert.deepEqual(none, { exists: false, writable: true });
});

test("two items of the same name (cloud storage allows it) are never guessed between", opts, () => {
  const p = place({ "Notes/twice.txt": "x" });
  for (const r of p.run(["read", "Notes", "twice.txt", 0], ["remove", "Notes", "twice.txt"], ["stat", "Notes", "twice.txt"])) assert.match(r.refused, /two items there are called twice\.txt/);
});

test("too much at once is refused before anything is touched", opts, () => {
  const p = place(Object.fromEntries(Array.from({ length: 501 }, (_, i) => ["Notes/box/f" + i, ""])));
  const r = p.run(["remove", "Notes", "box"], ["copy", "Notes", "box", "Second", "box"], ["changes"]);
  assert.match(r[0].refused, /too much at once/);
  assert.match(r[1].refused, /too much at once/);
  assert.deepEqual(r[2], []);
  assert.equal(p.has("Second/box"), false);
  assert.equal(fs.readdirSync(path.join(p.base, "Notes/box")).length, 501);
});

test("the change list keeps the newest hundred, refuses ids that are not its own, and can be emptied", opts, () => {
  const p = place({});
  const r = p.run(...Array.from({ length: 105 }, (_, i) => ["write", "Notes", "f" + i, "x", ""]), ["changes"], ["undo", "../../Notes"], ["undo", ""], ["clear"], ["changes"]);
  assert.equal(r[105].length, 100);
  assert.equal(r[105][0].path, "f104");
  assert.match(r[106].refused, /not kept/);
  assert.match(r[107].refused, /not kept/);
  assert.deepEqual(r[109], []);
  assert.ok(p.has("Notes/f0"), "emptying the list does not touch the files");
});

test("the name the storage really gave a new file is the one reported and undone", opts, () => {
  const p = place({});
  const [w] = p.run(["write", "Notes", "a:b.txt", "x", ""]);
  assert.equal(w.name, "a_b.txt");
  p.run(["undo", w.change]);
  assert.deepEqual(fs.readdirSync(path.join(p.base, "Notes")), []);
});

test("an entry whose id does not belong to its folder is left out (Android's own storage)", opts, () => {
  const S = "com.android.externalstorage.documents";
  const ok = [[S, "primary:Notes", "primary:Notes/a.txt", "a.txt"], [S, "primary:", "primary:a.txt", "a.txt"], ["com.example.cloud", "root9", "xyz", "a.txt"]];
  const bad = [[S, "primary:Notes", "primary:Notes/../DCIM", "DCIM"], [S, "primary:Notes", "primary:Other/a.txt", "a.txt"], [S, "primary:Notes", "primary:Notes/b.txt", "a.txt"], [S, "primary:Notes", "primary:Notes", "Notes"],
    ["com.example.cloud", "root9", "", "a.txt"], ["com.example.cloud", "root9", "root9", "a.txt"], ["com.example.cloud", "root9", "xyz", ".."], ["com.example.cloud", "root9", "xyz", "a/b"], ["com.example.cloud", "root9", "xyz", "a\u0000b"]];
  const r = place({}).run(...ok.concat(bad).map((c) => ["child", ...c]));
  assert.deepEqual(r, ok.map(() => true).concat(bad.map(() => false)));
});
