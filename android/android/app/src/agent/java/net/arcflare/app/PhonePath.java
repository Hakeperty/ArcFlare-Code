package net.arcflare.app;

import java.util.ArrayList;
import java.util.List;

/**
 * Paths the agent's file tools accept inside a picked folder. Pure Java (no Android classes), so
 * android/test/phonepath.test.js compiles and runs it.
 */
final class PhonePath {
    static final int MAX_LENGTH = 1024;
    static final int MAX_SEGMENTS = 32;
    static final int MAX_NAME = 255;

    private PhonePath() { }

    /** The folder and file names of a path relative to the picked folder; an empty array for the folder itself; null if refused. */
    static String[] split(String path) {
        if (path == null || path.equals("") || path.equals("/") || path.equals(".")) return new String[0];
        if (path.length() > MAX_LENGTH) return null;
        List<String> names = new ArrayList<>();
        for (String piece : path.split("/")) {
            if (piece.isEmpty()) continue;   // leading, trailing and doubled slashes
            if (!plainName(piece)) return null;
            names.add(piece);
        }
        if (names.size() > MAX_SEGMENTS) return null;
        return names.toArray(new String[0]);
    }

    /**
     * Is this really an entry of the folder it was listed in? Android's own storage names a document by its path
     * ("primary:Notes/todo.txt"), so there the id must be the folder's id and the name, nothing else. Other storage apps
     * have ids of their own kind: Android and that app check them against the picked folder.
     */
    static boolean childOk(String authority, String folder, String doc, String name) {
        if (folder == null || doc == null || doc.isEmpty() || doc.equals(folder) || name == null || !plainName(name)) return false;
        if (name.indexOf('/') >= 0) return false;
        if (!"com.android.externalstorage.documents".equals(authority)) return true;
        return doc.equals(folder + (folder.endsWith(":") || folder.endsWith("/") ? "" : "/") + name);
    }

    private static boolean plainName(String name) {
        if (name.equals(".") || name.equals("..")) return false;
        if (name.length() > MAX_NAME) return false;
        if (!name.equals(name.trim())) return false;
        for (int i = 0; i < name.length(); i++) {
            char c = name.charAt(i);
            if (c == '\\' || c < 0x20 || c == 0x7F) return false;
        }
        return true;
    }
}
