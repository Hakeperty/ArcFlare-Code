package net.arcflare.app;

import java.io.BufferedInputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * The encrypted line of a real call to the person's own computer: a WebSocket (ws on the home network, wss through
 * ArcFlare Connect) with AES-256-GCM inside. The other side is lib/hub/livecall.js, which describes the messages.
 * Plain Java, so that test/callline.test.js runs it against the real hub code.
 */
final class CallLine {

    interface Listener {
        /** A message from the computer: 'j' JSON, 'a' sound, 'f' drop the sound that is not played yet. */
        void message(char type, byte[] data);
        /** The line is gone. Called once, also after close(). */
        void closed();
    }

    private static final int MAX = 64 * 1024;
    private static final int SILENT_MS = 7_000; // the computer answers a ping every PING_MS, so longer means the line is dead
    private static final int PING_MS = 2_000;
    private static final SecureRandom RANDOM = new SecureRandom();

    private final Socket socket;
    private final DataInputStream in;
    private final OutputStream out;
    private final SecretKeySpec up, down;
    private long sent, received;
    private volatile boolean closed;
    private volatile long heard = System.nanoTime();

    /** Connects and agrees on the keys. Throws when the address does not answer in time. */
    CallLine(String url, byte[] key, int timeoutMs) throws IOException, GeneralSecurityException {
        URI u = URI.create(url);
        boolean tls = "wss".equals(u.getScheme());
        if (!tls && !"ws".equals(u.getScheme())) throw new IOException("bad address");
        int port = u.getPort() != -1 ? u.getPort() : tls ? 443 : 80;
        Socket s = new Socket();
        try {
            s.connect(new InetSocketAddress(u.getHost(), port), timeoutMs);
            s.setTcpNoDelay(true);
            s.setSoTimeout(timeoutMs);
            if (tls) {
                SSLSocket t = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault()).createSocket(s, u.getHost(), port, true);
                s = t;
                SSLParameters p = t.getSSLParameters();
                p.setEndpointIdentificationAlgorithm("HTTPS"); // the certificate must be for this host
                t.setSSLParameters(p);
                t.startHandshake();
            }
            in = new DataInputStream(new BufferedInputStream(s.getInputStream()));
            out = s.getOutputStream();
            byte[] nonce = random();
            out.write(("GET " + u.getRawPath() + " HTTP/1.1\r\nHost: " + u.getHost() + (u.getPort() != -1 ? ":" + u.getPort() : "")
                + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: "
                + Base64.getEncoder().encodeToString(nonce) + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            out.flush();
            if (!line().startsWith("HTTP/1.1 101")) throw new IOException("refused");
            while (!line().isEmpty()) { /* the other headers */ }
            byte[] theirs = read(), mine = random();
            if (theirs == null || theirs.length != 16) throw new IOException("not a call");
            frame(2, mine);
            String id = u.getPath().substring(u.getPath().lastIndexOf('/') + 1);
            byte[] salt = ByteBuffer.allocate(32).put(theirs).put(mine).array();
            up = new SecretKeySpec(hkdf(key, salt, "arcflare call " + id + " up"), "AES");
            down = new SecretKeySpec(hkdf(key, salt, "arcflare call " + id + " down"), "AES");
            s.setSoTimeout(SILENT_MS);
            socket = s;
        } catch (IOException | GeneralSecurityException | RuntimeException e) {
            s.close();
            throw e;
        }
    }

    /** Starts reading. */
    void listen(Listener to) {
        Thread reader = new Thread(() -> {
            try {
                byte[] m;
                while ((m = read()) != null) {
                    byte[] p = crypt(Cipher.DECRYPT_MODE, down, received++, m);
                    to.message((char) p[0], Arrays.copyOfRange(p, 1, p.length));
                }
            } catch (IOException | GeneralSecurityException | RuntimeException e) { /* the line is gone, or not ours */ }
            close();
            to.closed();
        }, "arcflare-call-line");
        reader.start();
        Thread ping = new Thread(() -> {
            try {
                while (!closed) { Thread.sleep(PING_MS); frame(9, new byte[0]); }
            } catch (IOException | InterruptedException e) { /* the reader notices too */ }
        }, "arcflare-call-ping");
        ping.setDaemon(true);
        ping.start();
    }

    synchronized void send(char type, byte[] data) throws IOException {
        try {
            byte[] m = new byte[data.length + 1];
            m[0] = (byte) type;
            System.arraycopy(data, 0, m, 1, data.length);
            frame(2, crypt(Cipher.ENCRYPT_MODE, up, sent++, m));
        } catch (GeneralSecurityException e) {
            throw new IOException(e);
        }
    }

    /** How long nothing came from the computer, not even the answer to a ping. */
    long silentMs() { return (System.nanoTime() - heard) / 1_000_000; }

    boolean isClosed() { return closed; }

    void close() {
        closed = true;
        try { socket.close(); } catch (IOException e) { /* closed already */ }
    }

    // ---- WebSocket ----

    private String line() throws IOException {
        StringBuilder b = new StringBuilder();
        for (int c; (c = in.readUnsignedByte()) != '\n'; ) {
            if (b.length() > 4096) throw new IOException("too long");
            if (c != '\r') b.append((char) c);
        }
        return b.toString();
    }

    /** The next whole binary message, or null when the other side closed. */
    private byte[] read() throws IOException {
        while (true) {
            int b0 = in.readUnsignedByte(), b1 = in.readUnsignedByte(), len = b1 & 127, op = b0 & 15;
            if (len == 126) len = in.readUnsignedShort();
            if (len > MAX || (b1 & 128) != 0 || (b0 & 128) == 0) throw new IOException("bad frame"); // 127 (over 64 KB) is refused below
            if ((b1 & 127) == 127) throw new IOException("too long");
            byte[] d = new byte[len];
            in.readFully(d);
            heard = System.nanoTime();
            if (op == 2) return d;
            if (op == 8) return null;
            if (op == 9) frame(10, d);
        }
    }

    private synchronized void frame(int op, byte[] d) throws IOException {
        ByteBuffer b = ByteBuffer.allocate(d.length + 8);
        b.put((byte) (128 | op));
        if (d.length < 126) b.put((byte) (128 | d.length));
        else b.put((byte) (128 | 126)).putShort((short) d.length);
        byte[] mask = new byte[4];
        RANDOM.nextBytes(mask);
        b.put(mask);
        for (int i = 0; i < d.length; i++) b.put((byte) (d[i] ^ mask[i & 3]));
        out.write(b.array(), 0, b.position());
        out.flush();
    }

    // ---- keys ----

    private static byte[] random() {
        byte[] b = new byte[16];
        RANDOM.nextBytes(b);
        return b;
    }

    private static byte[] crypt(int mode, SecretKeySpec key, long n, byte[] data) throws GeneralSecurityException {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(mode, key, new GCMParameterSpec(128, ByteBuffer.allocate(12).putInt(0).putLong(n).array()));
        return c.doFinal(data);
    }

    /** HKDF-SHA256, 32 bytes. */
    static byte[] hkdf(byte[] key, byte[] salt, String info) throws GeneralSecurityException {
        Mac m = Mac.getInstance("HmacSHA256");
        m.init(new SecretKeySpec(salt.length == 0 ? new byte[32] : salt, "HmacSHA256"));
        byte[] prk = m.doFinal(key);
        m.init(new SecretKeySpec(prk, "HmacSHA256"));
        m.update(info.getBytes(StandardCharsets.US_ASCII));
        return m.doFinal(new byte[] { 1 });
    }

    /** What a wake-up says (JSON), or an exception when it was not made with this phone's key. */
    static String openPush(byte[] key, String data) throws GeneralSecurityException {
        byte[] b = Base64.getDecoder().decode(data);
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(hkdf(key, new byte[0], "arcflare push"), "AES"), new GCMParameterSpec(128, b, 0, 12));
        return new String(c.doFinal(b, 12, b.length - 12), StandardCharsets.UTF_8);
    }
}
