package net.arcflare.app;

import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

import java.util.Locale;

/**
 * The screen of a real call (LiveCall). It is the one screen that Android may show over a locked phone, so it holds only
 * the call: who calls, answer, decline, mute, speaker, hang up. Nothing of the app itself (MainActivity, which can run
 * commands on the computer) can be reached from it.
 */
public class CallActivity extends AppCompatActivity {

    private final Handler main = new Handler(Looper.getMainLooper());
    private LiveCall call;
    private TextView status;
    private Button yes, no, mute, speaker;
    private PowerManager.WakeLock near;
    private boolean answerNow; // opened with the notification's Answer button
    private final Runnable tick = this::show;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true); }
        else getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        call = LiveCall.current;
        if (call == null) { finish(); return; }

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setBackgroundColor(Color.rgb(18, 18, 20));
        box.setPadding(dp(24), dp(96), dp(24), dp(64));
        box.addView(text(call.from, 32));
        status = text("", 18);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        box.addView(status);
        box.addView(new View(this), new LinearLayout.LayoutParams(1, 0, 1));
        mute = button("Mute", Color.rgb(58, 58, 62));
        speaker = button("Speaker", Color.rgb(58, 58, 62));
        no = button("Decline", Color.rgb(190, 40, 40));
        yes = button("Answer", Color.rgb(30, 125, 60));
        box.addView(row(mute, speaker));
        box.addView(row(no, yes));
        setContentView(box);

        yes.setOnClickListener((v) -> answer());
        no.setOnClickListener((v) -> call.hangUp());
        mute.setOnClickListener((v) -> { call.muted = !call.muted; show(); });
        speaker.setOnClickListener((v) -> { call.setSpeaker(!call.speaker); show(); });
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

    private void answer() {
        // Asked for when calls are switched on (CallPlugin.liveOn); it can be taken away later in Android's settings.
        if (LiveCallService.mayHear(this)) call.answer();
        else { call.hangUp(); status.setText("Allow the microphone for ArcFlare in Android's settings to take calls."); }
    }

    private void show() {
        main.removeCallbacks(tick);
        if (isFinishing()) return;
        boolean up = call.state == LiveCall.TALKING;
        if (near != null) {
            boolean ear = up && !call.speaker;
            if (ear && !near.isHeld()) near.acquire(20 * 60_000L);
            if (!ear && near.isHeld()) near.release();
        }
        if (call.state == LiveCall.ENDED) {
            if (LiveCallService.mayHear(this)) status.setText("Call ended: " + call.why);
            for (Button b : new Button[] { yes, no, mute, speaker }) b.setVisibility(View.INVISIBLE);
            main.postDelayed(this::finish, 2500);
            return;
        }
        yes.setVisibility(up ? View.GONE : View.VISIBLE);
        no.setText(up ? "Hang up" : "Decline");
        mute.setVisibility(up ? View.VISIBLE : View.INVISIBLE);
        speaker.setVisibility(up ? View.VISIBLE : View.INVISIBLE);
        mute.setText(call.muted ? "Unmute" : "Mute");
        speaker.setText(call.speaker ? "Earpiece" : "Speaker");
        if (up) {
            long s = (SystemClock.elapsedRealtime() - call.answeredAt) / 1000;
            status.setText(String.format(Locale.ROOT, "%d:%02d", s / 60, s % 60));
            main.postDelayed(tick, 1000);
        } else status.setText(call.emergency ? "Emergency call from your computer" : "Your computer is calling");
    }

    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }

    private TextView text(String s, int size) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(size);
        t.setTextColor(Color.WHITE);
        t.setGravity(Gravity.CENTER);
        t.setPadding(0, 0, 0, dp(12));
        return t;
    }

    private Button button(String s, int color) {
        Button b = new Button(this);
        b.setText(s);
        b.setAllCaps(false);
        b.setTextSize(18);
        b.setTextColor(Color.WHITE);
        b.setBackgroundTintList(ColorStateList.valueOf(color));
        return b;
    }

    private LinearLayout row(Button... buttons) {
        LinearLayout r = new LinearLayout(this);
        for (Button b : buttons) {
            LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(0, dp(72), 1);
            p.setMargins(dp(8), dp(8), dp(8), dp(8));
            r.addView(b, p);
        }
        r.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return r;
    }

    @Override
    protected void onDestroy() {
        main.removeCallbacksAndMessages(null);
        if (near != null && near.isHeld()) near.release();
        if (call != null) call.onChange(null);
        super.onDestroy();
    }
}
