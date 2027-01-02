package net.arcflare.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.VibrationAttributes;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;

import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;

/**
 * Rings for a real call (LiveCall) and keeps it going when the screen is off: ringtone, vibration, and Android's own
 * call notification with Answer and Decline, which opens CallActivity over the lock screen.
 */
public class LiveCallService extends Service {

    static final String ANSWER = "net.arcflare.app.ANSWER";
    private static final String HANG_UP = "net.arcflare.app.HANG_UP";
    private static final String CHANNEL = "arcflare-live-calls";
    private static final int NOTE_ID = 1002; // outside NotifierPlugin's 0..999, CallPlugin's 1000 and CallService's 1001
    private static final int MISSED_ID = 1003;
    private static final int RING_MS = 50_000; // the computer gives up after 45 s and says so; this is for when it cannot

    private static LiveCallService running; // main thread only
    private final Handler main = new Handler(Looper.getMainLooper());
    private LiveCall call;
    private Ringtone tone;
    private boolean talking;
    private final Runnable giveUp = () -> { if (call != null && call.state == LiveCall.RINGING) call.finish("no answer"); };

    /** Something about the call changed. */
    static void update(Context ctx) {
        if (running != null) running.show();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        running = this;
        if (intent != null && HANG_UP.equals(intent.getAction())) { if (call != null) call.hangUp(); return START_NOT_STICKY; }
        LiveCall c = LiveCall.current;
        if (c != null && call == null) {
            call = c;
            if (show() && c.state == LiveCall.RINGING) ring();
        } else if (call == null) {
            // It ended before this started. Android still wants to see the notification it was promised.
            foreground(new NotificationCompat.Builder(this, channel()).setSmallIcon(R.mipmap.ic_launcher).setContentTitle("Call ended").build(), false);
            stop();
        }
        return START_NOT_STICKY;
    }

    private String channel() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Calls from your computer", NotificationManager.IMPORTANCE_HIGH);
            ch.setSound(null, null); // the ringtone below is the sound
            ch.enableVibration(false);
            nm.createNotificationChannel(ch);
        }
        return CHANNEL;
    }

    private PendingIntent screen(String action, int n) {
        return PendingIntent.getActivity(this, n, new Intent(this, CallActivity.class).setAction(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** Brings the notification, the ringing and the sound in line with the call. False when the call is over. */
    private boolean show() {
        if (call == null) return false;
        if (call.state == LiveCall.ENDED) { stop(); return false; }
        boolean up = call.state == LiveCall.TALKING;
        if (up) hush();
        PendingIntent no = PendingIntent.getService(this, 10, new Intent(this, LiveCallService.class).setAction(HANG_UP), PendingIntent.FLAG_IMMUTABLE);
        Person who = new Person.Builder().setName((call.emergency ? "Emergency: " : "") + call.from).setImportant(true).build();
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, channel())
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(call.from)
            .setContentText(up ? "Call in progress" : "Your computer is calling")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setOngoing(true)
            .setContentIntent(screen(Intent.ACTION_VIEW, 11))
            .setStyle(up ? NotificationCompat.CallStyle.forOngoingCall(who, no) : NotificationCompat.CallStyle.forIncomingCall(who, no, screen(ANSWER, 12)));
        // Android 14+ lets the person turn this off: then it is a notification at the top of the screen, which still rings.
        if (!up) b.setFullScreenIntent(screen(Intent.ACTION_VIEW, 11), true);
        if (!foreground(b.build(), up)) return false;
        if (up && !talking) { talking = true; call.startSound(); }
        return true;
    }

    private boolean foreground(Notification n, boolean mic) {
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                startForeground(NOTE_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL | (mic ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE : 0));
            } else startForeground(NOTE_ID, n);
            return true;
        } catch (RuntimeException e) { // Android refuses the microphone when the call screen is not in front
            if (call != null) call.finish("Android did not allow the microphone");
            stopSelf();
            return false;
        }
    }

    private void ring() {
        tone = RingtoneManager.getRingtone(this, CallPlugin.tone(this, call.emergency ? "emergency" : "check"));
        if (tone != null) {
            tone.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
            if (Build.VERSION.SDK_INT >= 28) tone.setLooping(true);
            tone.play();
        }
        Vibrator v = vibrator();
        // As a ringtone, so that Android keeps to the phone's own silent and Do Not Disturb settings.
        if (v != null && v.hasVibrator()) {
            VibrationEffect e = VibrationEffect.createWaveform(new long[] { 0, 1000, 1000 }, 0);
            if (Build.VERSION.SDK_INT >= 33) v.vibrate(e, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_RINGTONE));
            else v.vibrate(e, new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build());
        }
        main.postDelayed(giveUp, RING_MS);
    }

    private Vibrator vibrator() {
        if (Build.VERSION.SDK_INT >= 31) {
            VibratorManager vm = getSystemService(VibratorManager.class);
            return vm != null ? vm.getDefaultVibrator() : null;
        }
        return getSystemService(Vibrator.class);
    }

    private void hush() {
        main.removeCallbacks(giveUp);
        if (tone != null) { tone.stop(); tone = null; }
        Vibrator v = vibrator();
        if (v != null) v.cancel();
    }

    private void stop() {
        hush();
        if (call != null && call.answeredAt == 0 && !call.dialed && !LiveCall.DECLINED.equals(call.why)) missed(call);
        call = null;
        talking = false;
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private void missed(LiveCall c) {
        PendingIntent open = PendingIntent.getActivity(this, 13, new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE);
        Notification n = new NotificationCompat.Builder(this, channel()).setSmallIcon(R.mipmap.ic_launcher).setContentTitle("Missed call").setContentText(c.from)
            .setCategory(NotificationCompat.CATEGORY_MISSED_CALL).setContentIntent(open).setAutoCancel(true).build();
        getSystemService(NotificationManager.class).notify(MISSED_ID, n);
    }

    static boolean mayHear(Context ctx) {
        return ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onDestroy() {
        if (call != null) call.finish("Android stopped the call");
        hush();
        if (running == this) running = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
