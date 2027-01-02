package net.arcflare.app;

import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.media.ToneGenerator;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.os.VibrationAttributes;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Arrays;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * One real call from the person's own computer: the line (CallLine), its sound, and where it stands. CallPush starts it,
 * LiveCallService rings and keeps it alive, CallActivity shows it. It rings only once the computer answered on the line,
 * so a stray or repeated wake-up rings nothing.
 */
final class LiveCall implements CallLine.Listener {

    static final String DECLINED = "declined";
    static final int RINGING = 0, TALKING = 1, ENDED = 2;
    private static final int MIC_RATE = 16000, VOICE_RATE = 24000;
    private static final int LOST_MS = 30_000; // the computer waits 35 s for a phone that lost the line
    private static final int WEAK_MS = 3_000;

    /** The call that rings or is under way, or null. */
    static volatile LiveCall current;
    /** The newest call that the person made: when it ends before its screen is there, the screen says why. */
    static volatile LiveCall made;

    /** The person called the computer, and not the other way round. */
    final boolean dialed;
    /** It is not taken yet: the computer starts its model. */
    volatile boolean dialing;

    final String from;
    final boolean emergency;
    volatile int state = RINGING;
    volatile String why = "";
    volatile long answeredAt, endedAt;
    volatile boolean speaker, muted;
    /** The model can see, so the screen offers the camera. */
    volatile boolean video;

    private final Context ctx;
    private final byte[] key;
    private final String[] urls;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final LinkedBlockingQueue<byte[]> voice = new LinkedBlockingQueue<>();
    private final LinkedBlockingQueue<byte[]> mic = new LinkedBlockingQueue<>(500); // 10 s, for a line that is away
    private volatile CallLine line;
    private volatile int got; // messages with the computer's voice: after a break it goes on from here
    private volatile Runnable changed;
    private volatile boolean flush;
    private volatile float loud;

    private LiveCall(Context ctx, byte[] key, JSONObject o, boolean dialed) throws JSONException {
        this.dialed = dialing = dialed;
        this.ctx = ctx;
        this.key = key;
        String name = o.optString("from", "Your computer");
        from = name.length() > 60 ? name.substring(0, 60) : name;
        emergency = "emergency".equals(o.optString("kind"));
        JSONArray u = o.getJSONArray("urls");
        urls = new String[u.length()];
        for (int i = 0; i < urls.length; i++) urls[i] = u.getString(i);
    }

    /** A wake-up arrived. Blocks (on the push service's thread) until the computer answered or cannot be reached. */
    static void take(Context ctx, byte[] key, String data) {
        LiveCall c;
        synchronized (LiveCall.class) {
            if (current != null) return; // the computer makes one call at a time: this is the same wake-up again
            try { c = new LiveCall(ctx, key, new JSONObject(CallLine.openPush(key, data)), false); }
            catch (GeneralSecurityException | JSONException | RuntimeException e) { return; } // not from the paired computer
            current = c;
        }
        if (!c.connect()) { c.finish("the computer could not be reached"); return; }
        try {
            ctx.startForegroundService(new Intent(ctx, LiveCallService.class));
        } catch (RuntimeException e) { // Android did not let it start: without the service nothing would ring
            c.finish("Android did not allow the call");
        }
    }

    /** The person calls the computer. data: what the computer gave the app for it. The line is made in the background. */
    static void dial(Context ctx, byte[] key, String data) throws GeneralSecurityException, JSONException {
        LiveCall c = new LiveCall(ctx, key, new JSONObject(CallLine.openPush(key, data)), true);
        synchronized (LiveCall.class) {
            if (current != null) throw new IllegalStateException("There is a call already.");
            current = made = c;
        }
        c.state = TALKING; // the microphone is on from the start, as in any call one makes
        try {
            ctx.startForegroundService(new Intent(ctx, LiveCallService.class));
        } catch (RuntimeException e) {
            c.finish("Android did not allow the call");
            throw new IllegalStateException("Android did not allow the call.");
        }
        new Thread(() -> { if (!c.connect()) c.finish("the computer could not be reached"); }, "arcflare-call-dial").start();
    }

    /** What the screen and the notification do when something changed. Runs on the main thread. */
    void onChange(Runnable r) { changed = r; }

    private void tell() {
        main.post(() -> {
            Runnable r = changed;
            if (r != null) r.run();
            LiveCallService.update(ctx);
        });
    }

    // ---- the line ----

    private boolean connect() {
        for (String u : urls) {
            try {
                // The home network answers at once or not at all.
                CallLine l = new CallLine(u, key, u.startsWith("ws:") ? 1500 : 8000);
                l.send('j', state == TALKING ? ("{\"t\":\"answer\",\"got\":" + got + "}").getBytes(StandardCharsets.UTF_8) : say("ringing"));
                line = l; // the microphone goes on here, after the computer knows who it is
                if (state == ENDED) { l.send('j', say("end")); l.close(); return true; }
                l.listen(this);
                return true;
            } catch (IOException | GeneralSecurityException | RuntimeException e) { /* the next address */ }
        }
        return false;
    }

    private static byte[] say(String t) {
        return ("{\"t\":\"" + t + "\"}").getBytes(StandardCharsets.UTF_8);
    }

    @Override
    public void message(char type, byte[] data) {
        if (type == 'a' || type == 'f') got++;
        if (type == 'a' && state == TALKING) voice.add(data);
        else if (type == 'f') { voice.clear(); flush = true; }
        else if (type == 'j') {
            try {
                JSONObject o = new JSONObject(new String(data, StandardCharsets.UTF_8));
                if ("end".equals(o.optString("t"))) finish(o.optString("why"));
                else if ("up".equals(o.optString("t"))) {
                    if (dialing) {
                        dialing = false;
                        answeredAt = SystemClock.elapsedRealtime();
                        pulse(ctx, 25, 160);
                        beep(ToneGenerator.TONE_PROP_BEEP, 80, 35);
                        tell();
                    }
                } else if (!video && ("video".equals(o.optString("t")) || o.optBoolean("video"))) { video = true; tell(); }
            } catch (JSONException e) { /* a newer computer may say things this app does not know */ }
        }
    }

    @Override
    public void closed() {
        if (state == ENDED) return;
        long end = SystemClock.elapsedRealtime() + LOST_MS;
        while (state != ENDED && SystemClock.elapsedRealtime() < end) {
            if (connect()) return;
            SystemClock.sleep(500);
        }
        finish("the connection was lost");
    }

    private void later(String t, Runnable then) { // the network may not be used on the main thread
        new Thread(() -> {
            try { CallLine l = line; if (l != null) l.send('j', say(t)); } catch (IOException e) { /* closed() sees to it */ }
            then.run();
        }, "arcflare-call-say").start();
    }

    /** Nothing arrives from the computer, or the line is being made again. */
    boolean weak() {
        CallLine l = line;
        return state == TALKING && !dialing && l != null && (l.isClosed() || l.silentMs() > WEAK_MS);
    }

    // ---- what the person does ----

    void answer() {
        synchronized (this) {
            if (state != RINGING) return;
            state = TALKING;
            answeredAt = SystemClock.elapsedRealtime();
        }
        pulse(ctx, 25, 160);
        beep(ToneGenerator.TONE_PROP_BEEP, 80, 35);
        later("answer", () -> { });
        tell();
    }

    void hangUp() {
        if (state == ENDED) return;
        boolean ringing = state == RINGING;
        finish(ringing ? DECLINED : "you hung up", ringing ? "decline" : "end");
    }

    void finish(String reason) {
        finish(reason, null);
    }

    private void finish(String reason, String sendType) {
        CallLine l;
        boolean wasAnswered;
        synchronized (this) {
            if (state == ENDED) return;
            wasAnswered = answeredAt != 0;
            why = reason; // before the state: the screen reads both
            endedAt = SystemClock.elapsedRealtime();
            state = ENDED;
            l = line;
            line = null;
        }
        if (l != null) {
            if (sendType != null) {
                new Thread(() -> {
                    try { l.send('j', say(sendType)); } catch (IOException e) { /* the call is already over locally */ }
                    finally { l.close(); }
                }, "arcflare-call-end").start();
            } else {
                l.close();
            }
        }
        current = null;
        endFeedback(reason, wasAnswered);
        tell();
    }

    private void endFeedback(String reason, boolean wasAnswered) {
        if (DECLINED.equals(reason)) {
            pulse(ctx, 35, 180);
        } else if (wasAnswered) {
            pulse(ctx, 40, 200);
            beep("you hung up".equals(reason) ? ToneGenerator.TONE_PROP_BEEP2 : ToneGenerator.TONE_SUP_PIP, 180, 45);
        } else if (dialed && !"you hung up".equals(reason)) {
            pulse(ctx, 60, 220);
            beep(ToneGenerator.TONE_SUP_BUSY, 350, 45);
        } else if ("you hung up".equals(reason)) {
            pulse(ctx, 35, 180);
        }
    }

    private static void pulse(Context ctx, long ms, int amp) {
        try {
            Vibrator v = null;
            if (Build.VERSION.SDK_INT >= 31) {
                VibratorManager vm = ctx.getSystemService(VibratorManager.class);
                if (vm != null) v = vm.getDefaultVibrator();
            } else {
                v = ctx.getSystemService(Vibrator.class);
            }
            if (v == null || !v.hasVibrator()) return;
            VibrationEffect e = VibrationEffect.createOneShot(ms, amp);
            if (Build.VERSION.SDK_INT >= 33) v.vibrate(e, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_TOUCH));
            else v.vibrate(e, new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION).build());
        } catch (RuntimeException ignored) { /* no vibrator or policy refused */ }
    }

    private static void beep(int tone, int ms, int vol) {
        Thread t = new Thread(() -> {
            ToneGenerator tg = null;
            try {
                tg = new ToneGenerator(AudioManager.STREAM_VOICE_CALL, vol);
                tg.startTone(tone, ms);
                Thread.sleep(ms + 80);
            } catch (InterruptedException | RuntimeException ignored) { /* no audio device */ }
            finally { if (tg != null) tg.release(); }
        }, "arcflare-call-tone");
        t.setDaemon(true);
        t.start();
    }

    void setSpeaker(boolean on) {
        speaker = on;
        route(ctx.getSystemService(AudioManager.class));
    }

    /** What the camera shows now (JPEG), or nothing when it was switched off. Not on the main thread. */
    void show(byte[] jpeg) {
        CallLine l = line;
        try { if (l != null && state == TALKING) l.send('v', jpeg); } catch (IOException e) { /* the next picture comes soon */ }
    }

    // ---- sound ----

    /** LiveCallService calls this once, when the call is answered and the microphone may be used. */
    void startSound() {
        new Thread(this::hear, "arcflare-call-mic").start();
        new Thread(this::sendMic, "arcflare-call-send").start();
        new Thread(this::speak, "arcflare-call-voice").start();
    }

    // shortcut: earpiece or loudspeaker only, add a choice for Bluetooth headsets when someone asks for it.
    private void route(AudioManager am) {
        if (Build.VERSION.SDK_INT >= 31) {
            int want = speaker ? AudioDeviceInfo.TYPE_BUILTIN_SPEAKER : AudioDeviceInfo.TYPE_BUILTIN_EARPIECE;
            for (AudioDeviceInfo d : am.getAvailableCommunicationDevices()) if (d.getType() == want) { am.setCommunicationDevice(d); return; }
        } else am.setSpeakerphoneOn(speaker);
    }

    /** The microphone, in pieces of 20 ms. VOICE_COMMUNICATION takes the computer's own voice out of it. */
    private void hear() {
        AudioRecord rec = null;
        try {
            int min = AudioRecord.getMinBufferSize(MIC_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            rec = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, MIC_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, MIC_RATE * 2)); // 1 s: nothing is lost while a picture goes out
            rec.startRecording();
            byte[] b = new byte[640];
            while (state == TALKING) {
                int n = rec.read(b, 0, b.length);
                if (n <= 0) { finish("the microphone stopped"); return; }
                if (muted) Arrays.fill(b, (byte) 0);
                byte[] piece = Arrays.copyOf(b, n & ~1);
                while (!mic.offer(piece)) mic.poll(); // the oldest goes when the line is away for long
            }
        } catch (RuntimeException e) { // no permission, or another app holds it
            finish("the microphone could not be used");
        } finally {
            if (rec != null) rec.release();
        }
    }

    private void sendMic() {
        byte[] b = null;
        try {
            while (state == TALKING) {
                if (b == null) b = mic.poll(50, TimeUnit.MILLISECONDS);
                CallLine l = line;
                if (b == null) continue;
                if (l == null || l.isClosed()) { Thread.sleep(50); continue; }
                try { l.send('a', b); b = null; } catch (IOException e) { l.close(); } // closed() connects again, and this piece goes first
            }
        } catch (InterruptedException e) { /* the call is over */ }
    }

    /** How loud the computer's voice is now, 0 to 1, for the screen. */
    float loud() { return loud; }

    private static float loudness(byte[] pcm) {
        double sum = 0;
        for (int i = 0; i + 1 < pcm.length; i += 2) { double s = (short) (pcm[i] & 255 | pcm[i + 1] << 8) / 32768.0; sum += s * s; }
        return (float) Math.min(1, 5 * Math.sqrt(2 * sum / pcm.length));
    }

    private void speak() {
        AudioManager am = ctx.getSystemService(AudioManager.class);
        AudioTrack t = null;
        AudioAttributes talk = new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
        AudioFocusRequest quiet = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT).setAudioAttributes(talk).build();
        try {
            am.requestAudioFocus(quiet); // music stops for the call and goes on after it
            am.setMode(AudioManager.MODE_IN_COMMUNICATION);
            route(am);
            AudioFormat f = new AudioFormat.Builder().setSampleRate(VOICE_RATE).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build();
            int min = AudioTrack.getMinBufferSize(VOICE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
            t = new AudioTrack(talk, f, Math.max(min, VOICE_RATE / 5), AudioTrack.MODE_STREAM, AudioManager.AUDIO_SESSION_ID_GENERATE); // 100 ms at least
            t.play();
            if (dialing) {
                ToneGenerator tone = new ToneGenerator(AudioManager.STREAM_VOICE_CALL, 50);
                tone.startTone(ToneGenerator.TONE_SUP_RINGTONE);
                while (dialing && state == TALKING) Thread.sleep(50);
                tone.release();
            }
            while (state == TALKING) {
                byte[] b = voice.poll(50, TimeUnit.MILLISECONDS);
                if (flush) { flush = false; t.pause(); t.flush(); t.play(); }
                loud = b == null ? 0 : loudness(b);
                if (b != null) t.write(b, 0, b.length);
            }
        } catch (InterruptedException | RuntimeException e) {
            finish("the sound could not be played");
        } finally {
            if (t != null) t.release();
            if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice(); else am.setSpeakerphoneOn(false);
            am.setMode(AudioManager.MODE_NORMAL);
            am.abandonAudioFocusRequest(quiet);
        }
    }
}
