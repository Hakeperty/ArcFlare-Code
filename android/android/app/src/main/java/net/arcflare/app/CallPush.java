package net.arcflare.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;

import androidx.annotation.NonNull;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.security.SecureRandom;

/**
 * Google's push service wakes the app here for a call, also when it is closed. The wake-up holds nothing readable: it is
 * encrypted with a key that this phone made and gave only to the paired computer (CallPlugin.liveOn).
 */
public class CallPush extends FirebaseMessagingService {

    private static final String PREFS = "arcflare-live-call";

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** This phone's key for calls, or null while calls are off. */
    static byte[] key(Context ctx) {
        String k = prefs(ctx).getString("key", null);
        return k == null ? null : Base64.decode(k, Base64.NO_WRAP);
    }

    /** Switches calls on, with a new key the first time. */
    static String on(Context ctx) {
        String k = prefs(ctx).getString("key", null);
        if (k != null) return k;
        byte[] b = new byte[32];
        new SecureRandom().nextBytes(b);
        k = Base64.encodeToString(b, Base64.NO_WRAP);
        prefs(ctx).edit().putString("key", k).apply();
        return k;
    }

    static void off(Context ctx) {
        prefs(ctx).edit().clear().apply();
    }

    @Override
    public void onMessageReceived(@NonNull RemoteMessage m) {
        byte[] key = key(this);
        String data = m.getData().get("call");
        if (key != null && data != null) LiveCall.take(getApplicationContext(), key, data);
    }

    // onNewToken is not needed: the page hands the current token to the computer each time the app starts.
}
