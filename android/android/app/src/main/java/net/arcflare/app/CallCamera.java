package net.arcflare.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Matrix;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.view.Surface;
import android.view.TextureView;

import java.io.ByteArrayOutputStream;
import java.util.Collections;

/**
 * The camera of a real call (CallActivity): shows its picture in a view and sends one picture a second to the computer
 * (LiveCall.show) while something moves, and one in three seconds otherwise. It runs only while the call's screen is in front. Nothing is stored on the phone.
 */
final class CallCamera implements TextureView.SurfaceTextureListener {

    // What the camera makes, and what is sent of it. The screen stays upright while the camera is on, so width and height swap.
    private static final int WIDE = 640, HIGH = 480, EVERY_MS = 1000, STILL_MS = 2500, MAX = 60_000;

    private final CameraManager cameras;
    private final TextureView view;
    private final LiveCall call;
    private final Runnable failed;
    private final Handler main;
    private final HandlerThread thread = new HandlerThread("arcflare-call-camera");
    private final Handler work;
    private CameraDevice device;
    private boolean front, closed;
    private int opening; // the number of the newest open(): an older camera that comes late is closed
    private int[] before; // the last sent picture, tiny
    private long sentAt;
    private final Runnable picture = this::send;

    /** failed runs on the main thread when the camera cannot be used or another app takes it. */
    CallCamera(Activity a, TextureView view, LiveCall call, Runnable failed) {
        cameras = (CameraManager) a.getSystemService(Context.CAMERA_SERVICE);
        this.view = view;
        this.call = call;
        this.failed = failed;
        main = new Handler(a.getMainLooper());
        thread.start();
        work = new Handler(thread.getLooper());
        view.setSurfaceTextureListener(this); // the view is new, so this opens the camera when it is on the screen
    }

    void flip() {
        front = !front;
        open();
    }

    void close() {
        if (closed) return;
        closed = true;
        release();
        view.setSurfaceTextureListener(null);
        work.post(() -> call.show(new byte[0]));
        thread.quitSafely();
    }

    private void release() {
        main.removeCallbacks(picture);
        if (device != null) { device.close(); device = null; }
    }

    private void fail() {
        if (!closed) failed.run();
    }

    private String find() throws CameraAccessException {
        String any = null;
        for (String id : cameras.getCameraIdList()) {
            Integer f = cameras.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING);
            if (f != null && f == (front ? CameraCharacteristics.LENS_FACING_FRONT : CameraCharacteristics.LENS_FACING_BACK)) return id;
            any = id;
        }
        front = !front; // this phone has only the other one
        return any;
    }

    @SuppressLint("MissingPermission") // CallActivity asks for it first; without it this ends in fail()
    private void open() {
        release();
        int mine = ++opening;
        try {
            String id = find();
            if (id == null) { fail(); return; }
            cameras.openCamera(id, new CameraDevice.StateCallback() {
                @Override
                public void onOpened(CameraDevice d) {
                    if (closed || mine != opening) { d.close(); return; }
                    device = d;
                    start(d);
                }

                @Override
                public void onDisconnected(CameraDevice d) { gone(d); }

                @Override
                public void onError(CameraDevice d, int error) { gone(d); }

                private void gone(CameraDevice d) {
                    d.close();
                    if (mine == opening) { device = null; fail(); }
                }
            }, main);
        } catch (CameraAccessException | RuntimeException e) { // no permission, in use, or switched off for all apps
            fail();
        }
    }

    @SuppressWarnings("deprecation") // the newer call needs Android 9, this app runs on 8
    private void start(CameraDevice d) {
        try {
            SurfaceTexture t = view.getSurfaceTexture();
            if (t == null) return; // onSurfaceTextureAvailable opens it again
            t.setDefaultBufferSize(WIDE, HIGH);
            Surface s = new Surface(t);
            CaptureRequest.Builder b = d.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            b.addTarget(s);
            b.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            d.createCaptureSession(Collections.singletonList(s), new CameraCaptureSession.StateCallback() {
                @Override
                public void onConfigured(CameraCaptureSession c) {
                    if (d != device) return;
                    try {
                        c.setRepeatingRequest(b.build(), null, main);
                        main.removeCallbacks(picture);
                        main.postDelayed(picture, 500); // the first ones are dark
                    } catch (CameraAccessException | RuntimeException e) { fail(); }
                }

                @Override
                public void onConfigureFailed(CameraCaptureSession c) { fail(); }
            }, main);
        } catch (CameraAccessException | RuntimeException e) {
            fail();
        }
    }

    private void send() {
        if (closed || device == null) return;
        main.postDelayed(picture, EVERY_MS);
        Bitmap b = view.getBitmap(HIGH, WIDE);
        if (b == null) return;
        int[] tiny = new int[16 * 16];
        Bitmap.createScaledBitmap(b, 16, 16, true).getPixels(tiny, 0, 16, 0, 0, 16, 16);
        long now = SystemClock.elapsedRealtime();
        if (before != null && now - sentAt < STILL_MS && same(before, tiny)) return;
        before = tiny;
        sentAt = now;
        boolean mirrored = front; // Android shows the front camera like a mirror; the model has to read what is written there
        work.removeCallbacksAndMessages(null); // a slow network gets the newest picture, not all of them
        work.post(() -> {
            Bitmap p = b;
            if (mirrored) {
                Matrix m = new Matrix();
                m.setScale(-1, 1);
                p = Bitmap.createBitmap(b, 0, 0, b.getWidth(), b.getHeight(), m, false);
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            for (int q = 75; q > 0; q -= 25) { // one message holds 64 KB at most
                out.reset();
                p.compress(Bitmap.CompressFormat.JPEG, q, out);
                if (out.size() <= MAX) { call.show(out.toByteArray()); return; }
            }
        });
    }

    private static boolean same(int[] a, int[] b) {
        int sum = 0;
        for (int i = 0; i < a.length; i++) sum += Math.abs((a[i] >> 8 & 255) - (b[i] >> 8 & 255)); // green is most of the brightness
        return sum < a.length * 6;
    }

    @Override
    public void onSurfaceTextureAvailable(SurfaceTexture t, int w, int h) { open(); }

    @Override
    public void onSurfaceTextureSizeChanged(SurfaceTexture t, int w, int h) { }

    @Override
    public boolean onSurfaceTextureDestroyed(SurfaceTexture t) { release(); return true; }

    @Override
    public void onSurfaceTextureUpdated(SurfaceTexture t) { }
}
