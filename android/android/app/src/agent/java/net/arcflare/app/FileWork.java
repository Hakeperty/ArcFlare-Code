package net.arcflare.app;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.Reader;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * The agent's work on files inside one picked folder (a Tree): look, search, read, write, make, move, copy, delete, undo.
 * Pure Java, so android/test/filework.test.js compiles and runs it against ordinary folders; PhoneFilesPlugin gives it the
 * folders Android granted. Every path goes through PhonePath, names are found by walking down from the picked folder, and
 * every change is written to the ChangeLog before it happens.
 */
final class FileWork {
    static final int MAX_LIST = 200;                       // entries one listing gives back
    static final int MAX_CHILDREN = 10000;                 // entries of one folder looked at
    static final int MAX_READ = 64 * 1024;                 // characters one read gives back
    static final long MAX_SKIP = 8L * 1024 * 1024;         // characters a read may start after
    static final int MAX_TEXT = 256 * 1024;                // bytes of a file that may be written or edited
    static final int MAX_HITS = 40, MAX_SEEN = 5000, MAX_DEPTH = 20, SEARCH_BYTES = 1024 * 1024;
    static final long SEARCH_MS = 20000;
    static final int MAX_ITEMS = 500;                      // files and folders one copy or delete may hold
    static final long MAX_BYTES = 200L * 1024 * 1024;

    /** Something the agent may not or cannot do; the message is for the model and the person. */
    static final class Refused extends Exception {
        Refused(String message) { super(message); }
    }

    static final class Doc {
        final String id, name;
        final boolean dir;
        final long size;
        Doc(String id, String name, boolean dir, long size) { this.id = id; this.name = name; this.dir = dir; this.size = size; }
    }

    /** A picked folder. Ids are the storage provider's; nothing here ever builds one. */
    interface Tree {
        String key();
        String root();
        boolean writable();
        List<Doc> children(String doc) throws IOException;
        InputStream open(String doc) throws IOException;
        /** Empties the file and writes it anew. */
        OutputStream replace(String doc) throws IOException;
        /** The new document's id. The provider may have changed its name. */
        String create(String parent, String name, boolean dir) throws IOException;
        String rename(String doc, String name) throws IOException;
        /** The moved document's id, or null when the provider cannot move. */
        String move(String doc, String from, String to) throws IOException;
        void delete(String doc) throws IOException;
    }

    interface Trees { Tree get(String key); }

    private final ChangeLog log;
    volatile boolean stop;

    FileWork(ChangeLog log) { this.log = log; }

    // ---------------------------------------------------------------- finding

    /** A document and the folder it is in (null for the picked folder itself). */
    private static final class At {
        Doc doc;
        Doc parent;
        String name;
    }

    private static String[] split(String path) throws Refused {
        String[] names = PhonePath.split(path);
        if (names == null) throw new Refused("that path is not allowed: use names inside the shared folder, like notes/todo.txt");
        return names;
    }

    private static Doc root(Tree t) { return new Doc(t.root(), "", true, 0); }

    /** The one entry with exactly this name, or null. Two of the same name (some cloud storage allows it) are refused. */
    private static Doc child(Tree t, Doc dir, String name) throws IOException, Refused {
        Doc hit = null;
        for (Doc d : t.children(dir.id)) {
            if (!name.equals(d.name)) continue;
            if (hit != null) throw new Refused("two items there are called " + name + ", so it is not clear which one is meant");
            hit = d;
        }
        return hit;
    }

    /** An entry whose name differs only in capitals: Android's storage treats those as the same file. */
    private static Doc sameButCapitals(Tree t, Doc dir, String name) throws IOException {
        for (Doc d : t.children(dir.id)) if (!name.equals(d.name) && name.equalsIgnoreCase(d.name)) return d;
        return null;
    }

    /** Walks to a path. doc is null when only the last name is missing. */
    private static At walk(Tree t, String[] names) throws IOException, Refused {
        At at = new At();
        at.doc = root(t);
        for (int i = 0; i < names.length; i++) {
            Doc dir = at.doc;
            if (!dir.dir) throw new Refused(names[i - 1] + " is a file, not a folder");
            at.parent = dir;
            at.name = names[i];
            at.doc = child(t, dir, names[i]);
            if (at.doc != null) continue;
            if (i < names.length - 1) throw new Refused("there is no folder " + join(names, i + 1));
        }
        return at;
    }

    private static Doc must(Tree t, String[] names) throws IOException, Refused {
        At at = walk(t, names);
        if (at.doc != null) return at.doc;
        Doc near = sameButCapitals(t, at.parent, at.name);
        throw new Refused("there is no " + join(names, names.length) + (near == null ? "" : "; there is " + near.name));
    }

    private static String join(String[] names, int n) { return String.join("/", Arrays.copyOf(names, n)); }

    private static void mayWrite(Tree t) throws Refused {
        if (!t.writable()) throw new Refused("that folder is shared for reading only");
    }

    /** The place for something new: its folder must exist and the name must be free. */
    private static At free(Tree t, String[] names) throws IOException, Refused {
        if (names.length == 0) throw new Refused("a name is missing");
        At at = walk(t, names);
        if (at.doc != null) throw new Refused("there is already a " + (at.doc.dir ? "folder" : "file") + " " + join(names, names.length));
        Doc near = sameButCapitals(t, at.parent, at.name);
        if (near != null) throw new Refused("there is already " + near.name + ", which differs only in capital letters");
        return at;
    }

    // ---------------------------------------------------------------- looking

    /** { entries: [{ name, dir, size }], truncated }, folders first. */
    Map<String, Object> list(Tree t, String path) throws IOException, Refused {
        Doc dir = must(t, split(path));
        if (!dir.dir) throw new Refused("that is a file, not a folder");
        List<Doc> all = sorted(t.children(dir.id));
        List<Object> out = new ArrayList<>();
        for (Doc d : all) {
            if (out.size() >= MAX_LIST) break;
            out.add(map("name", d.name, "dir", d.dir, "size", d.size));
        }
        return map("entries", out, "truncated", all.size() > MAX_LIST);
    }

    private static List<Doc> sorted(List<Doc> in) {
        List<Doc> all = new ArrayList<>(in);
        Collections.sort(all, (a, b) -> a.dir != b.dir ? (a.dir ? -1 : 1) : a.name.compareToIgnoreCase(b.name));
        return all;
    }

    /** { text, start, more }: up to MAX_READ characters from character `start` on. */
    Map<String, Object> read(Tree t, String path, long start) throws IOException, Refused {
        Doc f = must(t, split(path));
        if (f.dir) throw new Refused("that is a folder, not a file");
        if (start < 0 || start > MAX_SKIP) throw new Refused("start is too far into the file");
        try (Reader r = new InputStreamReader(t.open(f.id), StandardCharsets.UTF_8)) {
            char[] buf = new char[MAX_READ];
            long at = 0;
            while (at < start) {
                int n = r.read(buf, 0, (int) Math.min(buf.length, start - at));
                if (n < 0) throw new Refused("start=" + start + " is past the end; the file has " + at + " characters");
                noZero(buf, n);
                at += n;
            }
            int n = 0, got;
            while (n < buf.length && (got = r.read(buf, n, buf.length - n)) != -1) n += got;
            noZero(buf, n);
            boolean more = n == buf.length && r.read() != -1;
            return map("text", new String(buf, 0, n), "start", start, "more", more);
        }
    }

    private static void noZero(char[] buf, int n) throws Refused {
        for (int i = 0; i < n; i++) if (buf[i] == 0) throw new Refused("that is not a text file");
    }

    /**
     * What is at a path now, for the card the person sees before a change: { exists, dir, size, items, sha, text, why }.
     * A file up to MAX_TEXT that is UTF-8 text has its whole text and its sha; otherwise `why` says what it is instead.
     */
    Map<String, Object> stat(Tree t, String path) throws IOException, Refused {
        Doc d = walk(t, split(path)).doc;
        if (d == null) return map("exists", false, "writable", t.writable());
        Map<String, Object> r = map("exists", true, "writable", t.writable(), "dir", d.dir, "size", d.size);
        if (d.dir) {
            Count c = new Count();
            try { count(t, d, c, 0); } catch (Refused e) { c.items = -1; }
            r.put("items", c.items);
            return r;
        }
        byte[] data = bytes(t, d.id, MAX_TEXT);
        if (data == null) { r.put("why", "it is larger than 256 KB"); return r; }
        String text = utf8(data);
        if (text == null) { r.put("why", "it is not a text file"); return r; }
        r.put("size", (long) data.length);
        r.put("sha", sha(data));
        r.put("text", text);
        return r;
    }

    /** The bytes of a file, or null when there are more than `max`. */
    private static byte[] bytes(Tree t, String doc, int max) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (InputStream in = t.open(doc)) {
            byte[] buf = new byte[32 * 1024];
            int n;
            while ((n = in.read(buf)) != -1) {
                if (out.size() + n > max) return null;
                out.write(buf, 0, n);
            }
        }
        return out.toByteArray();
    }

    /** The text of these bytes, or null when they are not exactly UTF-8 text: editing them would damage the file. */
    private static String utf8(byte[] data) {
        for (byte b : data) if (b == 0) return null;
        try { return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(data)).toString(); }
        catch (CharacterCodingException e) { return null; }
    }

    // -------------------------------------------------------------- searching

    /**
     * Files and folders whose name holds `name` ("*" stands for anything), or the lines of text files that hold `text`,
     * capitals ignored: { hits: [{ path, dir, size, line, text }], more }. `more`: a limit or Stop ended the search.
     */
    Map<String, Object> find(Tree t, String path, String name, String text) throws IOException, Refused {
        stop = false;
        String[] names = split(path);
        Doc dir = must(t, names);
        if (!dir.dir) throw new Refused("that is a file, not a folder");
        String n = name == null ? "" : name.trim().toLowerCase(Locale.ROOT), x = text == null ? "" : text.trim().toLowerCase(Locale.ROOT);
        if (n.isEmpty() && x.isEmpty()) throw new Refused("say what to look for: a name or a text");
        Search s = new Search();
        s.tree = t;
        s.name = n;
        s.text = x;
        s.until = System.currentTimeMillis() + SEARCH_MS;
        search(s, dir, join(names, names.length), 0);
        return map("hits", s.hits, "more", s.cut);
    }

    private static final class Search {
        Tree tree;
        String name, text;
        long until;
        int seen;
        boolean cut;
        final List<Object> hits = new ArrayList<>();
    }

    private void search(Search s, Doc dir, String at, int depth) throws IOException {
        if (depth > MAX_DEPTH) { s.cut = true; return; }
        List<Doc> children;
        try { children = sorted(s.tree.children(dir.id)); }
        catch (IOException e) { if (depth == 0) throw e; s.cut = true; return; }   // one folder that cannot be read does not end the search
        for (Doc d : children) {
            if (stop || s.hits.size() >= MAX_HITS || ++s.seen > MAX_SEEN || System.currentTimeMillis() > s.until) { s.cut = true; return; }
            String p = at.isEmpty() ? d.name : at + "/" + d.name;
            boolean named = s.name.isEmpty() || matches(s.name, d.name.toLowerCase(Locale.ROOT));
            if (named && s.text.isEmpty()) s.hits.add(map("path", p, "dir", d.dir, "size", d.size));
            else if (named && !d.dir) lines(s, d, p);
            if (d.dir) search(s, d, p, depth + 1);
            if (s.cut) return;
        }
    }

    /** Up to three matching lines of one text file. */
    private static void lines(Search s, Doc d, String path) {
        byte[] data;
        try { data = bytes(s.tree, d.id, SEARCH_BYTES); } catch (IOException e) { return; }
        if (data == null) return;
        for (byte b : data) if (b == 0) return;
        String[] lines = new String(data, StandardCharsets.UTF_8).split("\r\n|\n|\r", -1);
        int found = 0;
        for (int i = 0; i < lines.length && found < 3 && s.hits.size() < MAX_HITS; i++) {
            int at = lines[i].toLowerCase(Locale.ROOT).indexOf(s.text);
            if (at < 0) continue;
            int from = Math.max(0, Math.min(at, lines[i].length()) - 60);
            s.hits.add(map("path", path, "dir", false, "size", d.size, "line", i + 1, "text", lines[i].substring(from, Math.min(lines[i].length(), from + 160)).trim()));
            found++;
        }
    }

    /** Is `want` part of `name`? With "*" the whole name must fit the pattern. */
    static boolean matches(String want, String name) {
        if (want.indexOf('*') < 0) return name.contains(want);
        String[] parts = want.split("\\*", -1);
        String first = parts[0], last = parts[parts.length - 1];
        if (name.length() < first.length() + last.length() || !name.startsWith(first) || !name.endsWith(last)) return false;
        int at = first.length(), end = name.length() - last.length();
        for (int i = 1; i < parts.length - 1; i++) {
            int hit = name.indexOf(parts[i], at);
            if (hit < 0 || hit + parts[i].length() > end) return false;
            at = hit + parts[i].length();
        }
        return true;
    }

    // --------------------------------------------------------------- changing

    /**
     * Writes a text file. base: "" for a file that must not exist yet, else the sha the person was shown: a file that
     * changed since is refused. { created, name, bytes, change }.
     */
    Map<String, Object> write(Tree t, String path, String content, String base) throws IOException, Refused {
        mayWrite(t);
        if (content == null || base == null) throw new Refused("nothing to write");
        byte[] data = content.getBytes(StandardCharsets.UTF_8);
        if (data.length > MAX_TEXT) throw new Refused("too large: at most 256 KB");
        String[] names = split(path);
        if (base.isEmpty()) {
            At at = free(t, names);
            ChangeLog.Entry e = begin("new", t, path);
            String id = null;
            try {
                id = t.create(at.parent.id, at.name, false);
                put(t, id, data);
            } catch (IOException | RuntimeException x) {
                if (id != null) try { t.delete(id); } catch (IOException | RuntimeException ignored) { /* told below */ }
                log.drop(e);
                throw x;
            }
            String real = nameOf(t, at.parent, id, at.name);
            done(e.set("path", sibling(names, real)).set("after", sha(data)));
            return map("created", true, "name", real, "bytes", data.length, "change", e.id);
        }
        Doc f = must(t, names);
        if (f.dir) throw new Refused("that is a folder");
        byte[] old = bytes(t, f.id, MAX_TEXT);
        if (old == null || !sha(old).equals(base)) throw new Refused("the file changed since it was shown; read it again");
        ChangeLog.Entry e = begin("edit", t, path);
        try (OutputStream out = new FileOutputStream(e.blob(0))) { out.write(old); }
        e.save();   // the old text is safe before the file is touched
        try {
            put(t, f.id, data);
        } catch (IOException | RuntimeException x) {
            try { put(t, f.id, old); log.drop(e); } catch (IOException | RuntimeException again) { /* the old text stays in the change list */ }
            throw x;
        }
        done(e.set("after", sha(data)));
        return map("created", false, "name", f.name, "bytes", data.length, "change", e.id);
    }

    /** Writes and reads back: a full card or a storage app that drops data must not look like success. */
    private static void put(Tree t, String doc, byte[] data) throws IOException {
        try (OutputStream out = t.replace(doc)) { out.write(data); }
        byte[] now = bytes(t, doc, Math.max(data.length, 1));
        if (now == null || !Arrays.equals(now, data)) throw new IOException("the phone's storage did not keep the whole file");
    }

    /** { name, change } */
    Map<String, Object> mkdir(Tree t, String path) throws IOException, Refused {
        mayWrite(t);
        String[] names = split(path);
        At at = free(t, names);
        ChangeLog.Entry e = begin("folder", t, path);
        String id;
        try { id = t.create(at.parent.id, at.name, true); } catch (IOException | RuntimeException x) { log.drop(e); throw x; }
        String real = nameOf(t, at.parent, id, at.name);
        done(e.set("path", sibling(names, real)));
        return map("name", real, "change", e.id);
    }

    /** Moves or renames, also into another shared folder. { path, change } */
    Map<String, Object> move(Tree t, String path, Tree t2, String to) throws IOException, Refused {
        ChangeLog.Entry e = begin("move", t, path).set("tree2", t2.key());
        String now;
        try { now = moveNow(t, path, t2, to); } catch (IOException | Refused | RuntimeException x) { log.drop(e); throw x; }
        done(e.set("path2", now));
        return map("path", now, "change", e.id);
    }

    private String moveNow(Tree t, String path, Tree t2, String to) throws IOException, Refused {
        mayWrite(t);
        mayWrite(t2);
        String[] a = split(path), b = split(to);
        if (a.length == 0) throw new Refused("the shared folder itself cannot be moved");
        boolean same = t.key().equals(t2.key());
        At from = walk(t, a);
        if (from.doc == null) must(t, a);   // says what is missing
        if (same) notInto(a, b);
        String name = b.length == 0 ? "" : b[b.length - 1];
        boolean stay = same && a.length == b.length && join(a, a.length - 1).equals(join(b, b.length - 1));
        if (stay && name.equalsIgnoreCase(a[a.length - 1]) && !name.equals(a[a.length - 1])) {
            // Only the capitals change: the name is not free, because it is this file's own.
            return sibling(b, nameOf(t, from.parent, t.rename(from.doc.id, name), name));
        }
        At at = free(t2, b);
        if (stay) return sibling(b, nameOf(t, from.parent, t.rename(from.doc.id, name), name));
        if (same && name.equals(from.doc.name)) {
            String id = t.move(from.doc.id, from.parent.id, at.parent.id);
            if (id != null) return sibling(b, nameOf(t, at.parent, id, name));
        }
        String real = copyNow(t, from.doc, t2, at);
        try { t.delete(from.doc.id); }
        // The copy stays: the old one may be half gone by now.
        catch (IOException | RuntimeException x) { throw new IOException("it was copied to " + sibling(b, real) + ", but the old one could not be deleted: " + x.getMessage()); }
        return sibling(b, real);
    }

    private static void notInto(String[] a, String[] b) throws Refused {
        if (b.length > a.length && join(b, a.length).equals(join(a, a.length))) throw new Refused("a folder cannot go inside itself");
    }

    /** { path, change } */
    Map<String, Object> copy(Tree t, String path, Tree t2, String to) throws IOException, Refused {
        mayWrite(t2);
        String[] a = split(path), b = split(to);
        if (a.length == 0) throw new Refused("the shared folder itself cannot be copied");
        Doc d = must(t, a);
        if (t.key().equals(t2.key())) notInto(a, b);
        At at = free(t2, b);
        ChangeLog.Entry e = begin("copy", t2, to);
        String real;
        try { real = copyNow(t, d, t2, at); } catch (IOException | Refused | RuntimeException x) { log.drop(e); throw x; }
        String[] made = b.clone();
        made[made.length - 1] = real;
        done(e.set("path", join(made, made.length)).set("after", digest(t2, must(t2, made))));
        return map("path", join(made, made.length), "change", e.id);
    }

    /** Copies one file or a whole folder and compares the copy; a copy that failed half-way is removed. The new name. */
    private String copyNow(Tree t, Doc d, Tree t2, At at) throws IOException, Refused {
        count(t, d, new Count(), 0);   // refuses what is too large before anything is written
        String id = null;
        try {
            id = t2.create(at.parent.id, at.name, d.dir);
            fill(t, d, t2, id);
            Doc made = new Doc(id, at.name, d.dir, d.size);
            if (!digest(t, d).equals(digest(t2, made))) throw new IOException("the copy is not the same as the original");
        } catch (IOException | RuntimeException x) {
            if (id != null) try { t2.delete(id); } catch (IOException | RuntimeException ignored) { /* told below */ }
            throw x;
        }
        return nameOf(t2, at.parent, id, at.name);
    }

    private static void fill(Tree t, Doc d, Tree t2, String id) throws IOException {
        if (!d.dir) {
            try (InputStream in = t.open(d.id); OutputStream out = t2.replace(id)) { pour(in, out); }
            return;
        }
        for (Doc c : t.children(d.id)) fill(t, c, t2, t2.create(id, c.name, c.dir));
    }

    private static void pour(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
    }

    private static final class Count { int items; long bytes; }

    private static void count(Tree t, Doc d, Count c, int depth) throws IOException, Refused {
        c.items++;
        c.bytes += d.size;
        if (c.items > MAX_ITEMS || c.bytes > MAX_BYTES || depth > MAX_DEPTH) throw new Refused("that is too much at once: at most " + MAX_ITEMS + " files and 200 MB");
        if (d.dir) for (Doc x : t.children(d.id)) count(t, x, c, depth + 1);
    }

    /** Puts a file or folder in the bin (a full copy in this app's own storage), then deletes it. { items, change } */
    Map<String, Object> delete(Tree t, String path) throws IOException, Refused {
        mayWrite(t);
        String[] names = split(path);
        if (names.length == 0) throw new Refused("the shared folder itself cannot be deleted");
        Doc d = must(t, names);
        Count c = new Count();
        count(t, d, c, 0);
        ChangeLog.Entry e = begin("delete", t, path);
        try {
            int[] n = { 0 };
            keep(t, d, "", e, n);
            e.set("items", String.valueOf(n[0])).set("after", digest(t, d)).save();
            if (!binDigest(e).equals(e.get("after"))) throw new IOException("the bin could not keep a full copy, so nothing was deleted");
        } catch (IOException | RuntimeException x) {
            log.drop(e);
            throw x;
        }
        try { t.delete(d.id); }
        catch (IOException | RuntimeException x) {
            // Only forget the copy when everything is still in its place: a folder may be half gone.
            boolean whole;
            try { Doc now = walk(t, names).doc; whole = now != null && digest(t, now).equals(e.get("after")); } catch (IOException | Refused | RuntimeException y) { whole = false; }
            if (whole) log.drop(e);
            throw x;
        }
        log.trim(e);
        return map("items", c.items, "change", e.id);
    }

    private static void keep(Tree t, Doc d, String at, ChangeLog.Entry e, int[] n) throws IOException {
        int i = n[0]++;
        e.set("i" + i, (d.dir ? "d" : "f") + at);
        if (!d.dir) {
            try (InputStream in = t.open(d.id); OutputStream out = new FileOutputStream(e.blob(i))) { pour(in, out); }
            return;
        }
        for (Doc c : t.children(d.id)) keep(t, c, at + "/" + c.name, e, n);
    }

    // ----------------------------------------------------------------- undoing

    /** The changes that can be undone, newest first: { id, at, kind, tree, path, tree2, path2 }. */
    List<Object> changes() {
        List<Object> out = new ArrayList<>();
        for (ChangeLog.Entry e : log.list()) {
            out.add(map("id", e.id, "at", Long.parseLong("0" + e.get("at")), "kind", e.get("kind"), "tree", e.get("tree"), "path", e.get("path"),
                "tree2", e.get("tree2"), "path2", e.get("path2")));
        }
        return out;
    }

    void forgetChanges() { log.clear(); }

    /** Takes one change back. Refused when the file changed since, or its place is taken: nothing is overwritten. { path } */
    Map<String, Object> undo(Trees trees, String change) throws IOException, Refused {
        ChangeLog.Entry e = log.find(change);
        if (e == null) throw new Refused("that change is not kept any more");
        Tree t = trees.get(e.get("tree"));
        if (t == null) throw new Refused("share the folder again first");
        mayWrite(t);
        String path = e.get("path"), after = e.get("after");
        String[] names = split(path);
        switch (e.get("kind")) {
            case "new":
            case "copy": {
                Doc d = must(t, names);
                if (!digest(t, d).equals(after)) throw new Refused("it was changed since, so it was not removed");
                t.delete(d.id);
                break;
            }
            case "edit": {
                Doc d = must(t, names);
                byte[] now = bytes(t, d.id, MAX_TEXT);
                // No `after`: the app stopped in the middle of that change, so whatever is there now is not the person's.
                if (!after.isEmpty() && (now == null || !sha(now).equals(after))) throw new Refused("the file was changed since, so the old text was not put back");
                byte[] old;
                try (InputStream in = new FileInputStream(e.blob(0))) { ByteArrayOutputStream b = new ByteArrayOutputStream(); pour(in, b); old = b.toByteArray(); }
                put(t, d.id, old);
                break;
            }
            case "folder": {
                Doc d = must(t, names);
                if (!d.dir || !t.children(d.id).isEmpty()) throw new Refused("the folder is not empty any more, so it was not removed");
                t.delete(d.id);
                break;
            }
            case "move": {
                Tree t2 = trees.get(e.get("tree2"));
                if (t2 == null) throw new Refused("share the folder again first");
                path = moveNow(t2, e.get("path2"), t, path);
                break;
            }
            case "delete": {
                At at = free(t, names);
                path = sibling(names, restore(t, at, e));
                break;
            }
            default: throw new Refused("that change is not kept any more");
        }
        log.drop(e);
        return map("path", path);
    }

    private String restore(Tree t, At at, ChangeLog.Entry e) throws IOException, Refused {
        int n = Integer.parseInt(e.get("items"));
        Map<String, String> made = new LinkedHashMap<>();
        String top = null;
        try {
            for (int i = 0; i < n; i++) {
                String item = e.get("i" + i), rel = item.substring(1);
                boolean dir = item.charAt(0) == 'd';
                int cut = rel.lastIndexOf('/');
                String id = i == 0 ? t.create(at.parent.id, at.name, dir) : t.create(made.get(rel.substring(0, cut)), rel.substring(cut + 1), dir);
                if (i == 0) top = id;
                made.put(rel, id);
                if (!dir) try (InputStream in = new FileInputStream(e.blob(i)); OutputStream out = t.replace(id)) { pour(in, out); }
            }
            if (!digest(t, new Doc(top, at.name, e.get("i0").charAt(0) == 'd', 0)).equals(e.get("after"))) throw new IOException("the phone's storage did not keep the whole file");
        } catch (IOException | RuntimeException x) {
            if (top != null) try { t.delete(top); } catch (IOException | RuntimeException ignored) { /* the bin still has it */ }
            throw x;
        }
        return nameOf(t, at.parent, top, at.name);
    }

    // ----------------------------------------------------------------- helpers

    private ChangeLog.Entry begin(String kind, Tree t, String path) throws IOException {
        return log.begin(kind, System.currentTimeMillis()).set("tree", t.key()).set("path", path);
    }

    private void done(ChangeLog.Entry e) throws IOException {
        e.save();
        log.trim(e);
    }

    /** The name a new document really got: a storage provider may change it. */
    private static String nameOf(Tree t, Doc parent, String id, String asked) throws IOException {
        for (Doc d : t.children(parent.id)) if (d.id.equals(id)) return d.name;
        return asked;
    }

    private static String sibling(String[] names, String name) {
        String[] n = names.clone();
        n[n.length - 1] = name;
        return join(n, n.length);
    }

    /** A fingerprint of a file's bytes, or of everything in a folder with its names. */
    private static String digest(Tree t, Doc d) throws IOException {
        if (!d.dir) {
            MessageDigest m = sha256();
            try (InputStream in = t.open(d.id)) { feed(m, in); }
            return hex(m);
        }
        List<String> parts = new ArrayList<>();
        for (Doc c : t.children(d.id)) parts.add(part(c.name, digest(t, c)));
        return folder(parts);
    }

    private static String binDigest(ChangeLog.Entry e) throws IOException {
        int n = Integer.parseInt(e.get("items"));
        Map<String, List<String>> inside = new LinkedHashMap<>();
        for (int i = 0; i < n; i++) inside.put(e.get("i" + i).substring(1), new ArrayList<>());
        String last = "";
        for (int i = n - 1; i >= 0; i--) {   // children come after their folder, so backwards every folder is complete
            String item = e.get("i" + i), rel = item.substring(1);
            if (item.charAt(0) == 'd') last = folder(inside.get(rel));
            else {
                MessageDigest m = sha256();
                try (InputStream in = new FileInputStream(e.blob(i))) { feed(m, in); }
                last = hex(m);
            }
            int cut = rel.lastIndexOf('/');
            if (cut >= 0) inside.get(rel.substring(0, cut)).add(part(rel.substring(cut + 1), last));
        }
        return last;
    }

    private static String part(String name, String digest) { return name + "\0" + digest; }

    private static String folder(List<String> parts) {
        Collections.sort(parts);
        MessageDigest m = sha256();
        m.update("folder\0".getBytes(StandardCharsets.UTF_8));
        for (String p : parts) m.update((p + "\0").getBytes(StandardCharsets.UTF_8));
        return hex(m);
    }

    private static void feed(MessageDigest m, InputStream in) throws IOException {
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) != -1) m.update(buf, 0, n);
    }

    private static MessageDigest sha256() {
        try { return MessageDigest.getInstance("SHA-256"); } catch (NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }

    static String sha(byte[] data) { MessageDigest m = sha256(); m.update(data); return hex(m); }

    private static String hex(MessageDigest m) {
        StringBuilder s = new StringBuilder(64);
        for (byte x : m.digest()) s.append(String.format(Locale.ROOT, "%02x", x));
        return s.toString();
    }

    static Map<String, Object> map(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        return m;
    }
}
