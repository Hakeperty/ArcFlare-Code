package net.arcflare.app;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Properties;

/**
 * What the agent changed, with everything needed to undo it, and the bin for deleted files. One folder per change in this
 * app's private storage: meta.properties and the old contents as b0, b1, ... Pure Java, so android/test/filework.test.js
 * runs it. The oldest changes go when there are more than MAX_CHANGES or MAX_BYTES of them; the page says so.
 */
final class ChangeLog {
    static final int MAX_CHANGES = 100;
    static final long MAX_BYTES = 300L * 1024 * 1024;

    static final class Entry {
        final String id;
        final File dir;
        final Properties p = new Properties();

        Entry(String id, File dir) { this.id = id; this.dir = dir; }

        String get(String key) { return p.getProperty(key, ""); }
        Entry set(String key, String value) { p.setProperty(key, value == null ? "" : value); return this; }
        File blob(int n) { return new File(dir, "b" + n); }

        /** Written to a second file first, so a phone that dies here leaves the old one or the new one, never half. */
        void save() throws IOException {
            File tmp = new File(dir, "meta.tmp");
            try (FileOutputStream f = new FileOutputStream(tmp); Writer w = new OutputStreamWriter(f, StandardCharsets.UTF_8)) {
                p.store(w, null);
                w.flush();
                f.getFD().sync();
            }
            if (!tmp.renameTo(new File(dir, "meta.properties"))) throw new IOException("could not keep the undo information");
        }
    }

    private final File root;

    ChangeLog(File root) { this.root = root; }

    /** A new, empty change. It is listed only after save(). */
    Entry begin(String kind, long now) throws IOException {
        long last = 0;
        String[] have = root.list();
        if (have != null) for (String n : have) if (n.matches("\\d{12}")) last = Math.max(last, Long.parseLong(n));
        String id = String.format(java.util.Locale.ROOT, "%012d", last + 1);
        File dir = new File(root, id);
        if (!dir.mkdirs()) throw new IOException("no room to keep the undo information");
        return new Entry(id, dir).set("kind", kind).set("at", String.valueOf(now));
    }

    /** One change, or null. The id comes from the page, so only the digits begin() makes are accepted. */
    Entry find(String id) {
        if (id == null || !id.matches("\\d{12}")) return null;
        Entry e = new Entry(id, new File(root, id));
        try (InputStreamReader r = new InputStreamReader(new FileInputStream(new File(e.dir, "meta.properties")), StandardCharsets.UTF_8)) {
            e.p.load(r);
        } catch (IOException | IllegalArgumentException x) {
            return null;
        }
        return e;
    }

    /** Every change that can still be undone, newest first. */
    List<Entry> list() {
        List<Entry> out = new ArrayList<>();
        String[] names = root.list();
        if (names == null) return out;
        List<String> ids = new ArrayList<>();
        Collections.addAll(ids, names);
        Collections.sort(ids, Collections.reverseOrder());
        for (String id : ids) { Entry e = find(id); if (e != null) out.add(e); }
        return out;
    }

    void drop(Entry e) { wipe(e.dir); }

    void clear() { wipe(root); }

    /** Makes room: the oldest changes go first, never `keep`. */
    void trim(Entry keep) {
        List<Entry> all = list();
        long bytes = 0;
        int n = 0;
        for (Entry e : all) {
            long size = size(e.dir);
            n++;
            bytes += size;
            if (!e.id.equals(keep.id) && (n > MAX_CHANGES || bytes > MAX_BYTES)) { drop(e); bytes -= size; }
        }
    }

    private static long size(File dir) {
        long n = 0;
        File[] files = dir.listFiles();
        if (files != null) for (File f : files) n += f.length();
        return n;
    }

    private static void wipe(File f) {
        File[] files = f.listFiles();
        if (files != null) for (File x : files) wipe(x);
        f.delete();
    }
}
