package net.arcflare.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.UriPermission;
import android.net.Uri;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Files for the on-phone agent (agent build only), in folders the person picked with Android's folder picker; no storage
 * permission. FileWork does the work and keeps every change, so it can be undone; this class connects it to Android.
 *
 *   folders()                              -> { folders: [{ id, name, write }] }
 *   pickFolder({ write })                  -> { id, name, write }, or { cancelled: true }; write false asks for reading only
 *   readOnly({ id }), forget({ id })       -> gives writing, or the whole folder, back to Android
 *   list({ id, path }), read({ id, path, start }), stat({ id, path }), find({ id, path, name, text }), stopFind()
 *   write({ id, path, content, base })     -> base: "" for a new file, else the sha stat() gave
 *   mkdir({ id, path }), move({ id, path, id2, to }), copy({ id, path, id2, to }), remove({ id, path })
 *   changes(), undo({ change }), forgetChanges()
 *
 * Paths are relative to the picked folder and split on "/" (PhonePath.java). The page shows each change and asks first.
 */
@CapacitorPlugin(name = "PhoneFiles")
public class PhoneFilesPlugin extends Plugin {

    private static final int READ = Intent.FLAG_GRANT_READ_URI_PERMISSION, WRITE = Intent.FLAG_GRANT_WRITE_URI_PERMISSION;

    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private FileWork work;

    private interface Job { Map<String, Object> run() throws Exception; }

    @Override
    public void load() { work = new FileWork(new ChangeLog(new File(getContext().getFilesDir(), "agent-changes"))); }

    @Override
    protected void handleOnDestroy() { work.stop = true; io.shutdown(); }   // not shutdownNow: a write in progress must end

    private ContentResolver cr() { return getContext().getContentResolver(); }

    /** The picked folder with this id, or null: only folders Android still lists as granted to this app. */
    private SafTree tree(String id) {
        if (id == null) return null;
        for (UriPermission p : cr().getPersistedUriPermissions()) {
            if (p.isReadPermission() && p.getUri().toString().equals(id)) return new SafTree(cr(), p.getUri(), p.isWritePermission());
        }
        return null;
    }

    private SafTree need(PluginCall call, String key) throws FileWork.Refused {
        SafTree t = tree(call.getString(key));
        if (t == null) throw new FileWork.Refused("that folder is not shared with ArcFlare Agent");
        return t;
    }

    /** File work on its own thread. Every failure is told to the page: an exception here would close the app. */
    private void on(PluginCall call, String what, Job job) {
        io.execute(() -> {
            try { call.resolve((JSObject) json(job.run())); }
            catch (FileWork.Refused e) { call.reject(e.getMessage()); }
            catch (Throwable e) { call.reject("could not " + what + ": " + (e.getMessage() == null ? e.toString() : e.getMessage())); }
        });
    }

    private static Object json(Object v) {
        if (v instanceof Map) {
            JSObject o = new JSObject();
            for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) o.put((String) e.getKey(), json(e.getValue()));
            return o;
        }
        if (v instanceof List) {
            JSArray a = new JSArray();
            for (Object x : (List<?>) v) a.put(json(x));
            return a;
        }
        return v;
    }

    private static Map<String, Object> summary(SafTree t) { return FileWork.map("id", t.key(), "name", t.name(), "write", t.writable()); }

    // ---------------------------------------------------------------- folders

    @PluginMethod
    public void folders(PluginCall call) {
        on(call, "list the folders", () -> {
            List<Object> all = new java.util.ArrayList<>();
            for (UriPermission p : cr().getPersistedUriPermissions()) {
                if (p.isReadPermission()) all.add(summary(new SafTree(cr(), p.getUri(), p.isWritePermission())));
            }
            return FileWork.map("folders", all);
        });
    }

    @PluginMethod
    public void pickFolder(PluginCall call) {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).addFlags(READ | WRITE | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        try { startActivityForResult(call, i, "picked"); }
        catch (RuntimeException e) { call.reject("this phone has no folder picker: " + e.getMessage()); }
    }

    @ActivityCallback
    private void picked(PluginCall call, ActivityResult result) {
        if (call == null) return;   // the app was restarted while the picker was open
        Uri uri = result.getResultCode() == Activity.RESULT_OK && result.getData() != null ? result.getData().getData() : null;
        boolean write = Boolean.TRUE.equals(call.getBoolean("write", true));
        on(call, "read the folder", () -> {
            if (uri == null) return FileWork.map("cancelled", true);
            // Reading only: writing is never kept, and given back if this folder had it before.
            try {
                cr().takePersistableUriPermission(uri, write ? READ | WRITE : READ);
                if (!write && tree(uri.toString()) != null && tree(uri.toString()).writable()) cr().releasePersistableUriPermission(uri, WRITE);
            } catch (SecurityException e) {
                throw new FileWork.Refused("Android did not grant that folder" + (write ? " for writing" : ""));
            }
            SafTree t = tree(uri.toString());
            if (t == null) throw new FileWork.Refused("Android did not keep that folder; it may be holding too many already");
            return summary(t);
        });
    }

    @PluginMethod
    public void readOnly(PluginCall call) {
        on(call, "change the folder", () -> {
            SafTree t = need(call, "id");
            if (t.writable()) cr().releasePersistableUriPermission(t.tree, WRITE);
            return FileWork.map();
        });
    }

    @PluginMethod
    public void forget(PluginCall call) {
        on(call, "forget the folder", () -> {
            SafTree t = tree(call.getString("id"));
            if (t != null) cr().releasePersistableUriPermission(t.tree, t.writable() ? READ | WRITE : READ);
            return FileWork.map();
        });
    }

    // ---------------------------------------------------------------- looking

    @PluginMethod
    public void list(PluginCall call) { on(call, "list the folder", () -> work.list(need(call, "id"), call.getString("path"))); }

    @PluginMethod
    public void read(PluginCall call) { on(call, "read the file", () -> work.read(need(call, "id"), call.getString("path"), call.getInt("start", 0))); }

    @PluginMethod
    public void stat(PluginCall call) { on(call, "look at the file", () -> work.stat(need(call, "id"), call.getString("path"))); }

    @PluginMethod
    public void find(PluginCall call) {
        on(call, "search the folder", () -> work.find(need(call, "id"), call.getString("path"), call.getString("name"), call.getString("text")));
    }

    @PluginMethod
    public void stopFind(PluginCall call) { work.stop = true; call.resolve(); }

    // --------------------------------------------------------------- changing

    @PluginMethod
    public void write(PluginCall call) {
        on(call, "write the file", () -> work.write(need(call, "id"), call.getString("path"), call.getString("content"), call.getString("base")));
    }

    @PluginMethod
    public void mkdir(PluginCall call) { on(call, "make the folder", () -> work.mkdir(need(call, "id"), call.getString("path"))); }

    @PluginMethod
    public void move(PluginCall call) {
        on(call, "move it", () -> work.move(need(call, "id"), call.getString("path"), need(call, "id2"), call.getString("to")));
    }

    @PluginMethod
    public void copy(PluginCall call) {
        on(call, "copy it", () -> work.copy(need(call, "id"), call.getString("path"), need(call, "id2"), call.getString("to")));
    }

    @PluginMethod
    public void remove(PluginCall call) { on(call, "delete it", () -> work.delete(need(call, "id"), call.getString("path"))); }

    @PluginMethod
    public void changes(PluginCall call) { on(call, "read the list of changes", () -> FileWork.map("changes", work.changes())); }

    @PluginMethod
    public void undo(PluginCall call) { on(call, "undo it", () -> work.undo(this::tree, call.getString("change"))); }

    @PluginMethod
    public void forgetChanges(PluginCall call) { on(call, "empty the bin", () -> { work.forgetChanges(); return FileWork.map(); }); }
}
