package net.arcflare.app;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaPlayer;
import android.media.MediaRecorder;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.provider.Settings;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;

import androidx.activity.result.ActivityResult;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.lifecycle.Lifecycle;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.BiConsumer;
import java.util.function.Consumer;

/**
 * Calls from agents on the computer (call_phone, lib/hub/calls.js). The hub's event reaches the app over the tunnel;
 * this plugin rings, speaks the agent's line, listens, and records.
 *
 * One microphone stream (AudioRecord, 16 kHz) feeds three things at the same time: the recording of the whole call
 * (conversation.wav), the recording of the current answer (answer-N.wav), and, on Android 13+, the speech recogniser
 * (EXTRA_AUDIO_SOURCE). Before Android 13 the recogniser needs the microphone itself, so nothing is recorded.
 * Recordings live in the app's cache until the page has uploaded them to the computer, then clear() deletes them.
 *
 *   ringtone()                 -> { title }                   pickRingtone() -> { title }   (Android's ringtone picker)
 *   ring({ title, seconds })   rings with the chosen ringtone and shows a call notification; stopRing()
 *   start()                    asks for the microphone, starts recording -> { recording }
 *   speak({ text })            resolves when the line has been said with the phone's own voice
 *   writeLine({ data, append }), playLine()   an agent line spoken by the computer's speech model (base64 .wav
 *                              parts from the hub), played on the speaker; playLine resolves when it has finished
 *   listen({ seconds })        -> { text } ("" when nothing was understood)
 *   stop()                     -> { files: [{ name, size }] }
 *   read({ name, offset, length }) -> { data (base64) }      clear()
 *
 * Real calls, which also ring while the app is closed (LiveCall, lib/hub/livecall.js), only need switching on here:
 *   liveState() -> { available, on, fullScreen }   liveOn() -> { token, key }   liveOff()   liveFullScreen()
 *   liveCall({ data })   calls the computer
 */
@CapacitorPlugin(
    name = "Call",
    permissions = { @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }) }
)
public class CallPlugin extends Plugin {

    private static final String PREFS = "arcflare-call";
    private static final String CHANNEL = "arcflare-calls";
    private static final int NOTE_ID = 1000; // outside NotifierPlugin's 0..999
    private static final int MAX_READ = 48 * 1024;

    private final Handler main = new Handler(Looper.getMainLooper());
    private TextToSpeech tts;
    private boolean ttsReady;
    private final Map<String, PluginCall> speaking = new HashMap<>();
    private Ringtone ringing;
    private final Runnable ringStop = this::stopRinging;

    private AudioRecord rec;
    private Thread loop;
    private volatile boolean running;
    private volatile MuLawWav convo;
    private volatile MuLawWav answer;
    private volatile OutputStream pipe;
    // Written by begin() (plugin thread) and listen() (main thread), read by stop() (plugin thread): copy-on-write is safe for all.
    private final List<String> files = new CopyOnWriteArrayList<>();
    // The answer counter and the call's number are shared by begin() (plugin thread) and listen() (main thread): this
    // lock guards both, so a listen settled after the next call began never touches that call's answers.
    private final Object answerLock = new Object();
    private int answers;
    private int callNo;
    // Main thread only: settles the listen() in progress with "" and lets its recogniser go. null when none is.
    private Runnable endListen;
    // Main thread only: stops the agent's line still playing (playLine) and settles it. null when none is.
    private Runnable endLine;

    @Override
    public void load() {
        tts = new TextToSpeech(getContext(), (status) -> ttsReady = status == TextToSpeech.SUCCESS);
        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override public void onStart(String id) { }
            @Override public void onDone(String id) { finishSpeaking(id, null); }
            @Override public void onError(String id) { finishSpeaking(id, "the phone could not say the line"); }
            // tts.stop() at hang-up, and a newer line (QUEUE_FLUSH), end a line with onStop only: settle it too.
            @Override public void onStop(String id, boolean interrupted) { finishSpeaking(id, null); }
        });
    }

    @Override
    protected void handleOnDestroy() {
        stopRinging();
        stopRecording();
        // On the main thread here: let a listen's recogniser (a bound service) and a playing line go with the app.
        if (endListen != null) endListen.run();
        if (endLine != null) endLine.run();
        if (tts != null) tts.shutdown();
    }

    private File dir() {
        File d = new File(getContext().getCacheDir(), "calls");
        d.mkdirs();
        return d;
    }

    // ---- ringtone ----

    // Two tones: "check" (routine calls) and "emergency". Until one is chosen, emergency uses the phone's alarm sound.
    private static boolean emergency(String kind) { return "emergency".equals(kind); }

    private Uri ringtoneUri(String kind) { return tone(getContext(), kind); }

    /** The ringtone chosen for this kind of call; LiveCallService rings with it too. */
    static Uri tone(Context ctx, String kind) {
        String s = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(emergency(kind) ? "ringtone_emergency" : "ringtone", null);
        return s != null ? Uri.parse(s) : RingtoneManager.getDefaultUri(emergency(kind) ? RingtoneManager.TYPE_ALARM : RingtoneManager.TYPE_RINGTONE);
    }

    private String title(Uri uri) {
        Ringtone r = uri == null ? null : RingtoneManager.getRingtone(getContext(), uri);
        return r != null ? r.getTitle(getContext()) : "Silent";
    }

    @PluginMethod
    public void ringtone(PluginCall call) {
        JSObject r = new JSObject();
        r.put("title", title(ringtoneUri(call.getString("kind"))));
        call.resolve(r);
    }

    @PluginMethod
    public void pickRingtone(PluginCall call) {
        Intent i = new Intent(RingtoneManager.ACTION_RINGTONE_PICKER)
            .putExtra(RingtoneManager.EXTRA_RINGTONE_TYPE, RingtoneManager.TYPE_ALL)
            .putExtra(RingtoneManager.EXTRA_RINGTONE_SHOW_DEFAULT, true)
            .putExtra(RingtoneManager.EXTRA_RINGTONE_SHOW_SILENT, false)
            .putExtra(RingtoneManager.EXTRA_RINGTONE_TITLE, emergency(call.getString("kind")) ? "Tone for emergency calls" : "Tone for check-in calls")
            .putExtra(RingtoneManager.EXTRA_RINGTONE_EXISTING_URI, ringtoneUri(call.getString("kind")));
        startActivityForResult(call, i, "picked");
    }

    @ActivityCallback
    private void picked(PluginCall call, ActivityResult result) {
        if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            Uri uri = result.getData().getParcelableExtra(RingtoneManager.EXTRA_RINGTONE_PICKED_URI);
            if (uri != null) getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(emergency(call.getString("kind")) ? "ringtone_emergency" : "ringtone", uri.toString()).apply();
        }
        ringtone(call);
    }

    @PluginMethod
    public void ring(PluginCall call) {
        Context ctx = getContext();
        int seconds = Math.max(1, Math.min(60, call.getInt("seconds", 45)));
        String who = clip(call.getString("title", "Your computer is calling"), 80);
        String kind = call.getString("kind");
        main.post(() -> {
            stopRinging();
            ringing = RingtoneManager.getRingtone(ctx, ringtoneUri(kind));
            if (ringing != null) {
                ringing.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
                if (Build.VERSION.SDK_INT >= 28) ringing.setLooping(true);
                ringing.play();
            }
            main.postDelayed(ringStop, seconds * 1000L);
        });
        // The notification is how a call reaches someone with the app in the background: a tap opens it.
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            if (nm.getNotificationChannel(CHANNEL) == null) {
                NotificationChannel ch = new NotificationChannel(CHANNEL, "Calls from agents", NotificationManager.IMPORTANCE_HIGH);
                ch.setSound(null, null); // the ringtone above is the sound
                nm.createNotificationChannel(ch);
            }
        }
        Intent open = new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(MainActivity.FOR_CALL, true); // turns the screen on for this call; the app is never shown over the lock screen
        PendingIntent tap = PendingIntent.getActivity(ctx, 1, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(who)
            .setContentText("Tap to answer in ArcFlare")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(tap)
            .setAutoCancel(true)
            .setTimeoutAfter(seconds * 1000L)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE);
        // Rings over the lock screen. Android 14+ lets the person turn this off: then the heads-up notification above.
        if (Build.VERSION.SDK_INT < 34 || nm.canUseFullScreenIntent()) b.setFullScreenIntent(tap, true);
        try { NotificationManagerCompat.from(ctx).notify(NOTE_ID, b.build()); } catch (SecurityException e) { /* notifications off: it still rings */ }
        call.resolve();
    }

    @PluginMethod
    public void stopRing(PluginCall call) {
        main.post(this::stopRinging);
        call.resolve();
    }

    private void stopRinging() {
        main.removeCallbacks(ringStop);
        if (ringing != null) { ringing.stop(); ringing = null; }
        NotificationManagerCompat.from(getContext()).cancel(NOTE_ID);
    }

    // ---- real calls (LiveCall): they also ring while the app is closed ----

    private boolean canPush() {
        return FirebaseApp.initializeApp(getContext()) != null; // null in a build without google-services.json
    }

    @PluginMethod
    public void liveState(PluginCall call) {
        NotificationManager nm = getContext().getSystemService(NotificationManager.class);
        JSObject r = new JSObject();
        r.put("available", canPush());
        r.put("on", CallPush.key(getContext()) != null);
        r.put("fullScreen", Build.VERSION.SDK_INT < 34 || nm.canUseFullScreenIntent());
        call.resolve(r);
    }

    /** Asks for the microphone, then resolves { token, key } for the page to hand to the paired computer. */
    @PluginMethod
    public void liveOn(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) { requestPermissionForAlias("microphone", call, "afterLiveMic"); return; }
        if (!canPush()) { call.reject("This build of the app cannot receive calls while it is closed."); return; }
        FirebaseMessaging.getInstance().getToken().addOnCompleteListener((t) -> {
            if (!t.isSuccessful()) { call.reject("Google's push service did not answer. Calls need Google Play services and an internet connection."); return; }
            JSObject r = new JSObject();
            r.put("token", t.getResult());
            r.put("key", CallPush.on(getContext()));
            call.resolve(r);
        });
    }

    @PermissionCallback
    private void afterLiveMic(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) { call.reject("The microphone is off for ArcFlare. Allow it in Android's settings to take calls."); return; }
        liveOn(call);
    }

    @PluginMethod
    public void liveOff(PluginCall call) {
        boolean was = CallPush.key(getContext()) != null;
        CallPush.off(getContext()); // from here on a wake-up cannot be opened, whether or not Google is told
        if (was && canPush()) FirebaseMessaging.getInstance().deleteToken();
        call.resolve();
    }

    /** The person calls the computer. data: what the computer answered to the page, closed with this phone's key. */
    @PluginMethod
    public void liveCall(PluginCall call) {
        byte[] key = CallPush.key(getContext());
        if (key == null || getPermissionState("microphone") != PermissionState.GRANTED) { call.reject("Switch on Calls from your computer and allow the microphone first."); return; }
        try {
            LiveCall.dial(getContext().getApplicationContext(), key, call.getString("data", ""));
            getActivity().startActivity(new Intent(getContext(), CallActivity.class));
            call.resolve();
        } catch (Exception e) {
            call.reject(e instanceof IllegalStateException ? e.getMessage() : "The call could not be started.");
        }
    }

    /** Android 14+: the setting that lets a call fill the screen of a locked phone. */
    @PluginMethod
    public void liveFullScreen(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 34) {
            getActivity().startActivity(new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + getContext().getPackageName())));
        }
        call.resolve();
    }

    // ---- the call ----

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) { requestPermissionForAlias("microphone", call, "afterMic"); return; }
        begin(call);
    }

    @PermissionCallback
    private void afterMic(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) { call.reject("The microphone is off for ArcFlare. Allow it in Android's settings to take calls."); return; }
        begin(call);
    }

    private void begin(PluginCall call) {
        stopRecording();
        clearFiles();
        synchronized (answerLock) { callNo++; files.clear(); answers = 0; }
        boolean recording = false;
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                int min = AudioRecord.getMinBufferSize(MuLawWav.RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                rec = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, MuLawWav.RATE, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, Math.max(min, MuLawWav.RATE));
                convo = new MuLawWav(new File(dir(), "conversation.wav"));
                files.add("conversation.wav");
                rec.startRecording();
                running = true;
                loop = new Thread(this::pump, "arcflare-call-audio");
                loop.start();
                recording = true;
            } catch (Exception e) {
                stopRecording();
            }
        }
        // Keeps the microphone alive when the person leaves the app mid-call. Android 14 refuses to start it from the
        // background, so only while the app is on screen; CallService also catches a refusal.
        if (getActivity() != null && getActivity().getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.STARTED)) {
            try { getContext().startService(new Intent(getContext(), CallService.class)); } catch (RuntimeException e) { /* the call goes on without it */ }
        }
        JSObject r = new JSObject();
        r.put("recording", recording);
        call.resolve(r);
    }

    /** The one microphone stream, copied to every listener. */
    private void pump() {
        short[] buf = new short[MuLawWav.RATE / 10];
        byte[] le = new byte[buf.length * 2];
        while (running) {
            int n = rec.read(buf, 0, buf.length);
            if (n < 0) break; // an AudioRecord error (the microphone was taken away): it would only repeat
            if (n == 0) continue;
            MuLawWav c = convo;
            if (c == null) break;
            try { c.write(buf, n); } catch (IOException e) { running = false; }
            MuLawWav a = answer;
            if (a != null) try { a.write(buf, n); } catch (IOException e) { answer = null; }
            OutputStream p = pipe;
            if (p != null) {
                for (int i = 0; i < n; i++) { le[2 * i] = (byte) buf[i]; le[2 * i + 1] = (byte) (buf[i] >> 8); }
                try { p.write(le, 0, n * 2); } catch (IOException e) {
                    if (pipe == p) pipe = null;
                    try { p.close(); } catch (IOException x) { /* the recogniser sees the end either way */ }
                }
            }
        }
    }

    @PluginMethod
    public void speak(PluginCall call) {
        String text = clip(call.getString("text", ""), 1000);
        if (!ttsReady) { call.reject("This phone has no text-to-speech voice. Install one in Android's settings."); return; }
        String id = "say-" + System.nanoTime();
        call.setKeepAlive(true);
        synchronized (speaking) { speaking.put(id, call); }
        if (tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, id) != TextToSpeech.SUCCESS) finishSpeaking(id, "the phone could not say the line");
    }

    private void finishSpeaking(String id, String error) {
        PluginCall c;
        synchronized (speaking) { c = speaking.remove(id); }
        if (c == null) return;
        c.setKeepAlive(false);
        if (error != null) c.reject(error); else c.resolve();
    }

    private File lineFile() { return new File(getContext().getCacheDir(), "call-line.wav"); }

    @PluginMethod
    public void writeLine(PluginCall call) {
        byte[] b;
        try { b = Base64.decode(call.getString("data", ""), Base64.DEFAULT); } catch (IllegalArgumentException e) { call.reject("bad data"); return; }
        boolean append = call.getBoolean("append", false);
        if (append && lineFile().length() + b.length > 32L * 1024 * 1024) { call.reject("line too long"); return; }
        try (FileOutputStream out = new FileOutputStream(lineFile(), append)) {
            out.write(b);
            call.resolve();
        } catch (IOException e) {
            call.reject("could not keep the line");
        }
    }

    @PluginMethod
    public void playLine(PluginCall call) {
        call.setKeepAlive(true);
        main.post(() -> {
            if (endLine != null) endLine.run(); // a newer line replaces the one still playing, which resolves
            MediaPlayer mp = new MediaPlayer();
            final boolean[] done = { false };
            final Runnable[] stopIt = { null };
            Consumer<String> finish = (error) -> {
                if (done[0]) return;
                done[0] = true;
                if (endLine == stopIt[0]) endLine = null;
                mp.release(); // stops it too when it is still playing
                call.setKeepAlive(false);
                if (error != null) call.reject(error); else call.resolve();
            };
            stopIt[0] = () -> finish.accept(null);
            endLine = stopIt[0];
            try {
                mp.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build());
                mp.setDataSource(lineFile().getPath());
                mp.setOnCompletionListener((p) -> finish.accept(null));
                mp.setOnErrorListener((p, what, extra) -> { finish.accept("could not play the line"); return true; });
                mp.prepare();
                mp.start();
            } catch (IOException | RuntimeException e) {
                finish.accept("could not play the line");
            }
        });
    }

    @PluginMethod
    public void listen(PluginCall call) {
        int seconds = Math.max(3, Math.min(60, call.getInt("seconds", 30)));
        call.setKeepAlive(true);
        main.post(() -> {
            if (endListen != null) endListen.run(); // a newer listen replaces the older one, which answers ""
            if (!SpeechRecognizer.isRecognitionAvailable(getContext())) { call.setKeepAlive(false); call.reject("This phone has no speech recognition. Type the answer instead."); return; }
            Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1500);
            // The hub names the k-th spoken reply answer-k.wav, so a listen that sends nothing keeps no answer file.
            final String[] kept = { null };
            final int[] keptCall = { 0 }; // the call kept[0] was counted in
            final ParcelFileDescriptor[] src = { null }; // the pipe's read end, handed to the recogniser
            Runnable drop = () -> {
                synchronized (answerLock) {
                    if (kept[0] == null || keptCall[0] != callNo) return;
                    files.remove(kept[0]);
                    new File(dir(), kept[0]).delete();
                    answers--;
                    kept[0] = null;
                }
            };
            if (running && Build.VERSION.SDK_INT >= 33) {
                ParcelFileDescriptor[] p = null;
                try {
                    p = ParcelFileDescriptor.createPipe();
                    String name;
                    synchronized (answerLock) { name = "answer-" + (++answers) + ".wav"; kept[0] = name; keptCall[0] = callNo; files.add(name); }
                    src[0] = p[0];
                    answer = new MuLawWav(new File(dir(), name));
                    pipe = new ParcelFileDescriptor.AutoCloseOutputStream(p[1]);
                    i.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, p[0])
                        .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
                        .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
                        .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, MuLawWav.RATE);
                } catch (IOException e) {
                    // the answer file failed before the write end became the pipe endAnswer() closes: close it here
                    if (p != null) try { p[1].close(); } catch (IOException x) { /* already closed */ }
                    endAnswer();
                    drop.run();
                }
            }
            final SpeechRecognizer r = SpeechRecognizer.createSpeechRecognizer(getContext());
            final boolean[] done = { false };
            final Runnable[] timers = new Runnable[2]; // [0] time is up: stop and wait for the answer, [1] give up
            BiConsumer<String, String> finish = (text, error) -> {
                if (done[0]) return;
                done[0] = true;
                main.removeCallbacks(timers[0]);
                main.removeCallbacks(timers[1]);
                if (endListen == timers[1]) endListen = null;
                endAnswer();
                // Not after stop() (running is false): it is already listing the files for the page to upload.
                if (running && (error != null || text.trim().isEmpty())) drop.run();
                main.post(() -> { // not from inside its own callback
                    r.destroy();
                    // Our copy of the read end too: a write still blocked on a full pipe then fails instead of waiting.
                    if (src[0] != null) try { src[0].close(); } catch (IOException e) { /* already closed */ }
                });
                call.setKeepAlive(false);
                if (error != null) { call.reject(error); return; }
                JSObject o = new JSObject();
                o.put("text", text);
                call.resolve(o);
            };
            // A recogniser that says nothing after stopListening must not leave the call waiting for ever.
            timers[1] = () -> finish.accept("", null);
            timers[0] = () -> { r.stopListening(); closePipe(); main.postDelayed(timers[1], 3000); };
            endListen = timers[1];
            main.postDelayed(timers[0], seconds * 1000L);
            r.setRecognitionListener(new RecognitionListener() {
                @Override public void onResults(Bundle b) {
                    ArrayList<String> m = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                    finish.accept(m != null && !m.isEmpty() ? m.get(0) : "", null);
                }
                @Override public void onError(int code) {
                    if (code == SpeechRecognizer.ERROR_NO_MATCH || code == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) finish.accept("", null);
                    else finish.accept(null, "Speech recognition failed (" + code + "). Type the answer instead.");
                }
                @Override public void onEndOfSpeech() { if (!done[0]) closePipe(); }
                @Override public void onReadyForSpeech(Bundle b) { }
                @Override public void onBeginningOfSpeech() { }
                @Override public void onRmsChanged(float v) { }
                @Override public void onBufferReceived(byte[] b) { }
                @Override public void onPartialResults(Bundle b) { }
                @Override public void onEvent(int t, Bundle b) { }
            });
            r.startListening(i);
        });
    }

    private void closePipe() {
        OutputStream p = pipe;
        pipe = null;
        if (p != null) try { p.close(); } catch (IOException e) { /* the recogniser already went */ }
    }

    private void endAnswer() {
        closePipe();
        MuLawWav a = answer;
        answer = null;
        if (a != null) try { a.close(); } catch (IOException e) { /* a short file is still a file */ }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        // The recogniser lives on the main thread; the recording is stopped here, off it (it waits for the audio thread).
        running = false; // before the post: the listen it settles keeps its answer file (see listen)
        main.post(() -> {
            if (endListen != null) endListen.run(); // a listen still waiting answers ""
            if (endLine != null) endLine.run();     // the agent's line still playing stops
        });
        if (tts != null) tts.stop();
        stopRecording();
        JSArray list = new JSArray();
        for (String name : files) {
            File f = new File(dir(), name);
            if (!f.isFile()) continue;
            JSObject o = new JSObject();
            o.put("name", name);
            o.put("size", f.length());
            list.put(o);
        }
        JSObject r = new JSObject();
        r.put("files", list);
        call.resolve(r);
    }

    private void stopRecording() {
        running = false;
        getContext().stopService(new Intent(getContext(), CallService.class)); // the call's notification goes too
        endAnswer();
        if (loop != null) { try { loop.join(2000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); } loop = null; }
        if (rec != null) { try { rec.stop(); } catch (IllegalStateException e) { /* never started */ } rec.release(); rec = null; }
        if (convo != null) { try { convo.close(); } catch (IOException e) { /* keep what was written */ } convo = null; }
    }

    @PluginMethod
    public void read(PluginCall call) {
        String name = call.getString("name", "");
        if (!name.matches("^(conversation|answer-\\d{1,2})\\.wav$")) { call.reject("bad name"); return; }
        long offset = call.getData().optLong("offset", 0);
        int length = Math.max(1, Math.min(MAX_READ, call.getInt("length", MAX_READ)));
        try (RandomAccessFile f = new RandomAccessFile(new File(dir(), name), "r")) {
            if (offset < 0 || offset > f.length()) { call.reject("bad offset"); return; }
            byte[] b = new byte[(int) Math.min(length, f.length() - offset)];
            f.seek(offset);
            f.readFully(b);
            JSObject r = new JSObject();
            r.put("data", Base64.encodeToString(b, Base64.NO_WRAP));
            call.resolve(r);
        } catch (IOException e) {
            call.reject("could not read the recording");
        }
    }

    @PluginMethod
    public void clear(PluginCall call) {
        clearFiles();
        call.resolve();
    }

    private void clearFiles() {
        File[] list = dir().listFiles();
        if (list != null) for (File f : list) f.delete();
    }

    private static String clip(String s, int n) {
        if (s == null) return "";
        return s.length() > n ? s.substring(0, n - 1) + "…" : s;
    }
}
