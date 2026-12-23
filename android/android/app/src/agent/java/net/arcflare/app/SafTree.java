package net.arcflare.app;

import android.content.ContentResolver;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.webkit.MimeTypeMap;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * One folder the person picked, through Android's Storage Access Framework. Every address is built under the picked
 * tree, so Android itself refuses a document outside it; entries whose name or id does not belong to the folder they were
 * listed in are left out as well (PhonePath.childOk).
 */
final class SafTree implements FileWork.Tree {
    private final ContentResolver cr;
    final Uri tree;
    private final boolean writable;

    SafTree(ContentResolver cr, Uri tree, boolean writable) { this.cr = cr; this.tree = tree; this.writable = writable; }

    Uri uri(String doc) { return DocumentsContract.buildDocumentUriUsingTree(tree, doc); }

    @Override public String key() { return tree.toString(); }
    @Override public String root() { return DocumentsContract.getTreeDocumentId(tree); }
    @Override public boolean writable() { return writable; }

    @Override
    public List<FileWork.Doc> children(String doc) throws IOException {
        List<FileWork.Doc> out = new ArrayList<>();
        try (Cursor c = cr.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, doc),
                new String[] { Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE }, null, null, null)) {
            if (c == null) throw new IOException("the phone's storage did not answer");
            while (c.moveToNext()) {
                String id = c.getString(0), name = c.getString(1);
                if (!PhonePath.childOk(tree.getAuthority(), doc, id, name)) continue;
                if (out.size() >= FileWork.MAX_CHILDREN) throw new IOException("that folder holds too many files");
                boolean dir = Document.MIME_TYPE_DIR.equals(c.getString(2));
                out.add(new FileWork.Doc(id, name, dir, dir || c.isNull(3) ? 0 : c.getLong(3)));
            }
        }
        return out;
    }

    @Override
    public InputStream open(String doc) throws IOException {
        InputStream in = cr.openInputStream(uri(doc));
        if (in == null) throw new IOException("could not open the file");
        return in;
    }

    @Override
    public OutputStream replace(String doc) throws IOException {
        OutputStream out = cr.openOutputStream(uri(doc), "wt");
        if (out == null) throw new IOException("could not open the file");
        return out;
    }

    @Override
    public String create(String parent, String name, boolean dir) throws IOException {
        return id(DocumentsContract.createDocument(cr, uri(parent), dir ? Document.MIME_TYPE_DIR : mimeFor(name), name), "create " + name);
    }

    @Override
    public String rename(String doc, String name) throws IOException {
        // null: the storage app kept the document's id.
        Uri now = DocumentsContract.renameDocument(cr, uri(doc), name);
        return now == null ? doc : DocumentsContract.getDocumentId(now);
    }

    @Override
    public String move(String doc, String from, String to) throws IOException {
        long flags = 0;
        try (Cursor c = cr.query(uri(doc), new String[] { Document.COLUMN_FLAGS }, null, null, null)) {
            if (c != null && c.moveToFirst()) flags = c.getLong(0);
        }
        if ((flags & Document.FLAG_SUPPORTS_MOVE) == 0) return null;
        return id(DocumentsContract.moveDocument(cr, uri(doc), uri(from), uri(to)), "move the file");
    }

    @Override
    public void delete(String doc) throws IOException {
        if (!DocumentsContract.deleteDocument(cr, uri(doc))) throw new IOException("Android could not delete it");
    }

    private static String id(Uri made, String what) throws IOException {
        if (made == null) throw new IOException("Android could not " + what);
        return DocumentsContract.getDocumentId(made);
    }

    /** The picked folder's name, or the last part of its address when its storage is gone (a removed card). */
    String name() {
        Uri u = uri(root());
        try (Cursor c = cr.query(u, new String[] { Document.COLUMN_DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst() && c.getString(0) != null) return c.getString(0);
        } catch (RuntimeException e) {
            // It must still be listed, so it can be un-shared.
        }
        return u.getLastPathSegment();
    }

    /**
     * The MIME type for a new file. A MIME type that does not match the name's extension makes the storage provider
     * append another one (notes.md would become notes.md.txt), so the type is taken from the name.
     */
    static String mimeFor(String name) {
        int dot = name.lastIndexOf('.');
        String ext = dot < 0 ? "" : name.substring(dot + 1).toLowerCase(Locale.ROOT);
        String mime = ext.isEmpty() ? null : MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return mime != null ? mime : "application/octet-stream";
    }
}
