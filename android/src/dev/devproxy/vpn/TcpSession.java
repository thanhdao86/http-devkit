package dev.devproxy.vpn;

import android.util.Log;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;

/**
 * One intercepted TCP connection: the app's side is terminated here (a minimal
 * userspace TCP endpoint writing segments back into the tun), the other side is
 * a SOCKS5 connection to DevProxy carrying the original destination ip:port.
 *
 * The tun is a lossless local link, so there is no retransmission logic; we only
 * respect the app's receive window so the kernel never has to drop our data.
 */
final class TcpSession {
    private static final String TAG = ControlActivity.TAG;
    private static final int OUR_MSS = 1360;
    private static final int OUR_WINDOW = 65535;
    private static final SecureRandom rnd = new SecureRandom();

    final String key;
    private final TransparentRelay relay;
    final byte[] appIp, dstIp;
    final int appPort, dstPort;

    private final Object lock = new Object();
    private long mySeq;            // next sequence number we send
    private long theirNext;        // next sequence number we expect from the app (= our ACK)
    private long theirAck;         // highest ACK received from the app
    private int theirWindow;
    private int theirMss;
    private boolean synAckSent, finSent, finReceived, closed;

    private Socket sock;
    private OutputStream out;

    TcpSession(TransparentRelay relay, String key, byte[] appIp, int appPort, byte[] dstIp, int dstPort) {
        this.relay = relay;
        this.key = key;
        this.appIp = appIp;
        this.appPort = appPort;
        this.dstIp = dstIp;
        this.dstPort = dstPort;
    }

    /** First SYN: open the SOCKS connection in the background, then answer with SYN-ACK. */
    void onSyn(long seq, int window, int mss) {
        synchronized (lock) {
            if (synAckSent) { // retransmitted SYN
                send(mySeq - 1, Packets.SYN | Packets.ACK, OUR_MSS, null, 0, 0);
                return;
            }
            theirNext = (seq + 1) & 0xffffffffL;
            theirWindow = window;
            theirMss = mss > 0 ? mss : 536;
            mySeq = rnd.nextInt() & 0xffffffffL;
        }
        relay.executor.execute(this::connect);
    }

    private void connect() {
        try {
            Socket s = new Socket();
            relay.service.protect(s);
            s.setTcpNoDelay(true);
            s.connect(new InetSocketAddress("127.0.0.1", relay.proxyPort), 5000);
            socksHandshake(s, relay.ownerTag(this));
            synchronized (lock) {
                if (closed) { s.close(); return; }
                sock = s;
                out = s.getOutputStream();
                send(mySeq, Packets.SYN | Packets.ACK, OUR_MSS, null, 0, 0);
                mySeq = (mySeq + 1) & 0xffffffffL;
                theirAck = mySeq;
                synAckSent = true;
            }
            relay.executor.execute(this::pumpFromProxy);
        } catch (IOException e) {
            Log.w(TAG, "connect " + key + " failed: " + e.getMessage());
            reset();
        }
    }

    /** SOCKS5 CONNECT; metadata (app package) goes in the user/password auth as JSON (mockttp `user-password-metadata`). */
    private void socksHandshake(Socket s, String tag) throws IOException {
        OutputStream o = s.getOutputStream();
        InputStream in = s.getInputStream();
        boolean withMeta = tag != null;
        o.write(withMeta ? new byte[]{5, 2, 2, 0} : new byte[]{5, 1, 0});
        byte[] r = readN(in, 2);
        if (r[0] != 5) throw new IOException("bad SOCKS version");
        if (r[1] == 2) {
            byte[] user = "metadata".getBytes(StandardCharsets.UTF_8);
            byte[] pass = ("{\"tags\":[\"" + tag.replace("\"", "") + "\"]}").getBytes(StandardCharsets.UTF_8);
            byte[] auth = new byte[3 + user.length + pass.length];
            auth[0] = 1;
            auth[1] = (byte) user.length;
            System.arraycopy(user, 0, auth, 2, user.length);
            auth[2 + user.length] = (byte) pass.length;
            System.arraycopy(pass, 0, auth, 3 + user.length, pass.length);
            o.write(auth);
            byte[] ar = readN(in, 2);
            if (ar[1] != 0) throw new IOException("SOCKS metadata rejected");
        } else if (r[1] != 0) {
            throw new IOException("SOCKS auth method rejected: " + r[1]);
        }
        byte[] req = {5, 1, 0, 1, dstIp[0], dstIp[1], dstIp[2], dstIp[3], (byte) (dstPort >> 8), (byte) dstPort};
        o.write(req);
        byte[] rep = readN(in, 4);
        if (rep[1] != 0) throw new IOException("SOCKS connect failed: " + rep[1]);
        int skip = rep[3] == 1 ? 4 : rep[3] == 4 ? 16 : (in.read() & 0xff);
        readN(in, skip + 2);
    }

    private static byte[] readN(InputStream in, int n) throws IOException {
        byte[] b = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(b, off, n - off);
            if (r < 0) throw new IOException("SOCKS connection closed");
            off += r;
        }
        return b;
    }

    /** Segment from the app (not a SYN). */
    void onSegment(long seq, long ack, int flags, int window, byte[] pkt, int dOff, int dLen) {
        if ((flags & Packets.RST) != 0) {
            close();
            return;
        }
        OutputStream o;
        synchronized (lock) {
            if (!synAckSent) return; // still connecting; the app will retransmit
            if ((flags & Packets.ACK) != 0) {
                if (Packets.seqDiff(ack, theirAck) > 0) theirAck = ack;
                theirWindow = window;
                lock.notifyAll();
            }
            o = out;
        }
        if (dLen > 0) {
            int diff;
            synchronized (lock) { diff = Packets.seqDiff(seq, theirNext); }
            if (diff == 0) {
                try {
                    o.write(pkt, dOff, dLen);
                    o.flush();
                } catch (IOException e) {
                    reset();
                    return;
                }
                synchronized (lock) { theirNext = (theirNext + dLen) & 0xffffffffL; }
            }
            // in-order: ACK new data; duplicate/out-of-order: re-ACK what we have
            sendAck();
        }
        if ((flags & Packets.FIN) != 0) {
            boolean done;
            synchronized (lock) {
                if (finReceived || Packets.seqDiff((seq + dLen) & 0xffffffffL, theirNext) != 0) { sendAck(); return; }
                finReceived = true;
                theirNext = (theirNext + 1) & 0xffffffffL;
                done = finSent;
            }
            sendAck();
            try { if (sock != null) sock.shutdownOutput(); } catch (IOException ignored) {}
            if (done) close();
        }
    }

    /** Proxy → app, chunked by the app's MSS and limited by its receive window. */
    private void pumpFromProxy() {
        byte[] buf = new byte[Math.max(536, Math.min(theirMss, 1400))];
        try {
            InputStream in = sock.getInputStream();
            while (true) {
                int n = in.read(buf);
                if (n < 0) break;
                synchronized (lock) {
                    long deadline = System.currentTimeMillis() + 30_000;
                    while (!closed && Packets.seqDiff(mySeq, theirAck) + n > Math.max(theirWindow, n)) {
                        long wait = deadline - System.currentTimeMillis();
                        if (wait <= 0) throw new IOException("app window stalled");
                        lock.wait(Math.min(wait, 200));
                    }
                    if (closed) return;
                    send(mySeq, Packets.PSH | Packets.ACK, 0, buf, 0, n);
                    mySeq = (mySeq + n) & 0xffffffffL;
                }
            }
            boolean done;
            synchronized (lock) {
                if (closed) return;
                send(mySeq, Packets.FIN | Packets.ACK, 0, null, 0, 0);
                mySeq = (mySeq + 1) & 0xffffffffL;
                finSent = true;
                done = finReceived;
            }
            if (done) close();
        } catch (IOException | InterruptedException e) {
            reset();
        }
    }

    private void sendAck() {
        synchronized (lock) { send(mySeq, Packets.ACK, 0, null, 0, 0); }
    }

    private void send(long seq, int flags, int mss, byte[] data, int off, int len) {
        long ackNo;
        synchronized (lock) { ackNo = theirNext; }
        relay.writeToTun(Packets.tcp(dstIp, dstPort, appIp, appPort, seq, ackNo, flags, OUR_WINDOW, mss, data, off, len));
    }

    void reset() {
        long seq;
        synchronized (lock) {
            if (closed) return;
            seq = mySeq;
        }
        send(seq, Packets.RST | Packets.ACK, 0, null, 0, 0);
        close();
    }

    void close() {
        synchronized (lock) {
            if (closed) return;
            closed = true;
            lock.notifyAll();
        }
        try { if (sock != null) sock.close(); } catch (IOException ignored) {}
        relay.remove(key);
    }
}
