package net.arcflare.app;

import android.Manifest;
import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Outline;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.Locale;

/**
 * The screen of a real call (LiveCall). It is the one screen that Android may show over a locked phone, so it holds only
 * the call: who calls, answer, decline, mute, speaker, camera, hang up. Nothing of the app itself (MainActivity, which can run
 * commands on the computer) can be reached from it.
 */
public class CallActivity extends Activity {

    private final Handler main = new Handler(Looper.getMainLooper());
    private LiveCall call;
    private TextView status;
    private CallViews.Round yes, no, mute, speaker, video, flip;
    private CallViews.Face face;
    private FrameLayout stage; // where the camera's picture is
    private CallCamera camera;
    private String note = ""; // why there is no camera
    private PowerManager.WakeLock near;
    private boolean asked; // for the camera, in this call
    private boolean answerNow; // opened with the notification's Answer button
    private final Runnable tick = this::show;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true); }
        else getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT); // as phone apps do; CallCamera counts on it
        call = LiveCall.current;
        LiveCall made = LiveCall.made;
        LiveCall.made = null;
        if (call == null && made != null && SystemClock.elapsedRealtime() - made.endedAt < 10_000) call = made;
        if (call == null) { finish(); return; }

        LinearLayout box = column();
        GradientDrawable night = new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, new int[] { CallViews.BACK, CallViews.BACK, Color.rgb(38, 27, 6) });
        box.setBackground(night);
        box.setFitsSystemWindows(true); // the screen is drawn behind the phone's own bars
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);

        LinearLayout who = column();
        who.setPadding(dp(24), dp(28), dp(24), dp(12));
        TextView name = text(call.from, 30, CallViews.INK);
        name.setMaxLines(2);
        name.setEllipsize(TextUtils.TruncateAt.END);
        who.addView(name);
        status = text("", 16, call.emergency ? CallViews.AMBER : CallViews.SOFT);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        who.addView(status);
        box.addView(who);

        stage = new FrameLayout(this);
        face = new CallViews.Face(this, call, picture());
        stage.addView(face);
        box.addView(stage, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));

        mute = new CallViews.Round(this, 60, CallViews.PLAIN, 'm', "Mute");
        speaker = new CallViews.Round(this, 60, CallViews.PLAIN, 's', "Speaker");
        video = new CallViews.Round(this, 60, CallViews.PLAIN, 'v', "Camera");
        flip = new CallViews.Round(this, 60, CallViews.PLAIN, 'f', "Flip");
        no = new CallViews.Round(this, 72, CallViews.RED, 'h', "Decline");
        yes = new CallViews.Round(this, 72, CallViews.GREEN, 'a', "Answer");
        box.addView(row(mute, speaker, video, flip));
        box.addView(row(no, yes));
        setContentView(box);

        yes.setOnClickListener((v) -> { tap(v, false); answer(); });
        no.setOnClickListener((v) -> { tap(v, true); call.hangUp(); });
        mute.setOnClickListener((v) -> { tap(v, false); call.muted = !call.muted; show(); });
        speaker.setOnClickListener((v) -> { tap(v, false); call.setSpeaker(!call.speaker); show(); });
        video.setOnClickListener((v) -> { tap(v, false); if (camera == null) askCamera(); else cameraOff(); });
        flip.setOnClickListener((v) -> { tap(v, false); if (camera != null) camera.flip(); });
        // Held to the ear, the screen goes off, so that a cheek presses nothing.
        PowerManager pm = getSystemService(PowerManager.class);
        if (pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) near = pm.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "arcflare:call");
        call.onChange(this::show);
        answerNow = LiveCallService.ANSWER.equals(getIntent().getAction());
        show();
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Not before this screen is in front: until then Android refuses the microphone.
        if (answerNow) { answerNow = false; answer(); }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        answerNow = call != null && LiveCallService.ANSWER.equals(intent.getAction());
    }

    private static void tap(View v, boolean end) {
        v.performHapticFeedback(end ? (Build.VERSION.SDK_INT >= 30 ? HapticFeedbackConstants.REJECT : HapticFeedbackConstants.LONG_PRESS) : HapticFeedbackConstants.VIRTUAL_KEY);
    }

    private void answer() {
        // Asked for when calls are switched on (CallPlugin.liveOn); it can be taken away later in Android's settings.
        if (LiveCallService.mayHear(this)) call.answer();
        else { call.hangUp(); status.setText("Allow the microphone for ArcFlare in Android's settings to take calls."); }
    }

    // ---- the camera: on only after a tap in this call, and only while this screen is in front ----

    private void askCamera() {
        note = "";
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) { cameraOn(); return; }
        if (getSystemService(KeyguardManager.class).isKeyguardLocked()) note = "Unlock the phone, then turn the camera on.";
        else if (asked && !shouldShowRequestPermissionRationale(Manifest.permission.CAMERA)) note = "Allow the camera for ArcFlare in Android's settings.";
        else { asked = true; requestPermissions(new String[] { Manifest.permission.CAMERA }, 1); }
        show();
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] names, int[] results) {
        super.onRequestPermissionsResult(code, names, results);
        if (results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED) cameraOn();
    }

    private void cameraOn() {
        if (camera != null || call.state != LiveCall.TALKING) return;
        TextureView t = new TextureView(this);
        t.setContentDescription("What your camera shows");
        // As large as fits, three wide and four high: all that is sent is seen here.
        int w = Math.min(stage.getWidth() - dp(32), stage.getHeight() * 3 / 4);
        t.setOutlineProvider(new ViewOutlineProvider() {
            @Override
            public void getOutline(View v, Outline o) { o.setRoundRect(0, 0, v.getWidth(), v.getHeight(), dp(24)); }
        });
        t.setClipToOutline(true);
        face.setVisibility(View.GONE);
        stage.addView(t, new FrameLayout.LayoutParams(w, w * 4 / 3, Gravity.CENTER));
        camera = new CallCamera(this, t, call, () -> { note = "The camera could not be used."; cameraOff(); });
        if (!call.speaker) call.setSpeaker(true); // the phone is in front of the person now, not at the ear
        show();
    }

    private void cameraOff() {
        if (camera == null) return;
        camera.close();
        camera = null;
        stage.removeViewAt(1);
        face.setVisibility(View.VISIBLE);
        show();
    }

    @Override
    protected void onStop() {
        cameraOff();
        super.onStop();
    }

    private void show() {
        main.removeCallbacks(tick);
        if (isFinishing()) return;
        face.invalidate();
        boolean up = call.state == LiveCall.TALKING;
        if (near != null) {
            boolean ear = up && !call.speaker;
            if (ear && !near.isHeld()) near.acquire(20 * 60_000L);
            if (!ear && near.isHeld()) near.release();
        }
        if (call.state == LiveCall.ENDED) {
            if (camera != null) { cameraOff(); return; } // comes back here
            if (LiveCallService.mayHear(this)) status.setText("Call ended: " + call.why);
            for (CallViews.Round b : new CallViews.Round[] { yes, no, mute, speaker, video, flip }) b.setVisibility(View.INVISIBLE);
            main.postDelayed(this::finish, call.answeredAt == 0 && call.dialed ? 6000 : 2500); // why it failed takes longer to read
            return;
        }
        yes.setVisibility(up ? View.GONE : View.VISIBLE);
        no.set('h', up ? "Hang up" : "Decline", false);
        mute.setVisibility(up ? View.VISIBLE : View.INVISIBLE);
        speaker.setVisibility(up ? View.VISIBLE : View.INVISIBLE);
        video.setVisibility(up && call.video ? View.VISIBLE : View.GONE);
        flip.setVisibility(camera != null ? View.VISIBLE : View.GONE);
        video.set('v', "Camera", camera != null);
        mute.set(call.muted ? 'x' : 'm', "Mute", call.muted);
        speaker.set('s', "Speaker", call.speaker);
        if (up && call.dialing) status.setText("Calling your computer");
        else if (up) {
            long s = (SystemClock.elapsedRealtime() - call.answeredAt) / 1000;
            status.setText(String.format(Locale.ROOT, "%d:%02d", s / 60, s % 60) + (call.muted ? "   Muted" : "") + (call.weak() ? "\nWeak connection" : note.isEmpty() ? "" : "\n" + note));
            main.postDelayed(tick, 1000);
        } else status.setText(call.emergency ? "Emergency call from your computer" : "Your computer is calling");
    }

    /** The app's panda. */
    Drawable picture() { return getDrawable(R.mipmap.ic_launcher_foreground); }

    private int dp(int n) { return CallViews.dp(this, n); }

    private LinearLayout column() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        l.setGravity(Gravity.CENTER_HORIZONTAL);
        return l;
    }

    private TextView text(String s, int size, int color) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(size);
        t.setTextColor(color);
        t.setGravity(Gravity.CENTER);
        t.setPadding(0, 0, 0, dp(6));
        return t;
    }

    private LinearLayout row(CallViews.Round... buttons) {
        LinearLayout r = new LinearLayout(this);
        r.setPadding(dp(16), dp(8), dp(16), dp(20));
        for (CallViews.Round b : buttons) r.addView(b, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        return r;
    }

    @Override
    protected void onDestroy() {
        main.removeCallbacksAndMessages(null);
        if (near != null && near.isHeld()) near.release();
        if (camera != null) camera.close();
        if (call != null) call.onChange(null);
        super.onDestroy();
    }
}
