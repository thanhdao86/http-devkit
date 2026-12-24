package dev.devproxy.vpn;

import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.os.ParcelFileDescriptor;
import android.util.Log;

import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Reads packets the selected apps send into the VPN and relays them:
 *  - TCP (any port)  → TcpSession → SOCKS5 → DevProxy (127.0.0.1:port, forwarded by adb reverse)
 *  - UDP to the fake DNS server → real DNS (AAAA answered empty to keep apps on IPv4)
 *  - anything else (QUIC, other UDP, IPv6) is dropped, so apps fall back to TCP/IPv4.
 * This captures apps that ignore the system proxy (Flutter/Dart, custom sockets…).
 */
final class TransparentRelay {
    private static final String TAG = ControlActivity.TAG;
    static final byte[] DNS_IP = {10, (byte) 215, (byte) 173, 53};

    final ProxyVpnService service;
    final int proxyPort;
    final ExecutorService executor = Executors.newCachedThreadPool();
    private final ParcelFileDescriptor tun;
    private final FileOutputStream tunOut;
    private final ConcurrentHashMap<String, TcpSession> sessions = new ConcurrentHashMap<>();
    private final List<InetAddress> upstreamDns = new ArrayList<>();
    private volatile boolean running = true;
    private int ownerMisses;
    private Thread reader;

    TransparentRelay(ProxyVpnService service, ParcelFileDescriptor tun, int proxyPort, Network underlying) {
        this.service = service;
        this.tun = tun;
        this.proxyPort = proxyPort;
        this.tunOut = new FileOutputStream(tun.getFileDescriptor());
        ConnectivityManager cm = service.getSystemService(ConnectivityManager.class);
        LinkProperties lp = underlying == null ? null : cm.getLinkProperties(underlying);
        if (lp != null) {
            for (InetAddress a : lp.getDnsServers()) if (a instanceof Inet4Address) upstreamDns.add(a);
        }
        try {
            if (upstreamDns.isEmpty()) upstreamDns.add(InetAddress.getByName("8.8.8.8"));
        } catch (IOException ignored) {
        }
        Log.i(TAG, "transparent relay, upstream DNS " + upstreamDns);
    }

    void start() {
        reader = new Thread(this::readLoop, "devproxy-tun");
        reader.start();
    }

    void stop() {
        running = false;
        if (reader != null) reader.interrupt();
        for (TcpSession s : sessions.values()) s.close();
        executor.shutdownNow();
    }

    private void readLoop() {
        byte[] buf = new byte[32767];
        try (FileInputStream in = new FileInputStream(tun.getFileDescriptor())) {
            while (running) {
                int n = in.read(buf);
                if (n <= 0) continue;
                try {
                    handle(buf, n);
                } catch (RuntimeException e) {
                    Log.w(TAG, "bad packet", e);
                }
            }
        } catch (IOException e) {
            if (running) Log.w(TAG, "tun read failed", e);
        }
    }

    private void handle(byte[] p, int n) {
        if ((p[0] >> 4) != 4) return; // IPv6 is blocked (no v6 address on the VPN)
        int ihl = (p[0] & 0x0f) * 4;
        int total = Math.min(Packets.u16(p, 2), n);
        int proto = p[9];
        if (proto == Packets.PROTO_TCP) handleTcp(p, ihl, total);
        else if (proto == Packets.PROTO_UDP) handleUdp(p, ihl, total);
    }

    private void handleTcp(byte[] p, int ihl, int total) {
        byte[] src = Packets.addr(p, 12), dst = Packets.addr(p, 16);
        int sport = Packets.u16(p, ihl), dport = Packets.u16(p, ihl + 2);
        long seq = Packets.u32(p, ihl + 4), ack = Packets.u32(p, ihl + 8);
        int dataOff = ((p[ihl + 12] & 0xf0) >> 4) * 4;
        int flags = p[ihl + 13] & 0x3f;
        int window = Packets.u16(p, ihl + 14);
        int dStart = ihl + dataOff;
        int dLen = Math.max(0, total - dStart);
        String key = ip(src) + ":" + sport + ">" + ip(dst) + ":" + dport;

        TcpSession s = sessions.get(key);
        if ((flags & Packets.SYN) != 0 && (flags & Packets.ACK) == 0) {
            if (java.util.Arrays.equals(dst, DNS_IP)) { // DNS-over-TLS probe to the fake resolver: refuse
                writeToTun(Packets.tcp(dst, dport, src, sport, 0, (seq + 1) & 0xffffffffL, Packets.RST | Packets.ACK, 0, 0, null, 0, 0));
                return;
            }
            if (s == null) {
                s = new TcpSession(this, key, src, sport, dst, dport);
                sessions.put(key, s);
            }
            s.onSyn(seq, window, parseMss(p, ihl, dataOff));
            return;
        }
        if (s == null) {
            if ((flags & Packets.RST) == 0) { // unknown connection: reset it
                writeToTun(Packets.tcp(dst, dport, src, sport, ack, (seq + dLen) & 0xffffffffL, Packets.RST | Packets.ACK, 0, 0, null, 0, 0));
            }
            return;
        }
        s.onSegment(seq, ack, flags, window, p, dStart, dLen);
    }

    private static int parseMss(byte[] p, int ihl, int dataOff) {
        int i = ihl + 20, end = ihl + dataOff;
        while (i < end) {
            int kind = p[i] & 0xff;
            if (kind == 0) break;
            if (kind == 1) { i++; continue; }
            if (i + 1 >= end) break;
            int len = p[i + 1] & 0xff;
            if (kind == 2 && len == 4) return Packets.u16(p, i + 2);
            if (len < 2) break;
            i += len;
        }
        return 0;
    }

    private void handleUdp(byte[] p, int ihl, int total) {
        byte[] src = Packets.addr(p, 12), dst = Packets.addr(p, 16);
        int sport = Packets.u16(p, ihl), dport = Packets.u16(p, ihl + 2);
        if (dport != 53 || !java.util.Arrays.equals(dst, DNS_IP)) return; // drop (e.g. QUIC → app falls back to TCP)
        int qOff = ihl + 8;
        int qLen = total - qOff;
        if (qLen < 12) return;
        byte[] query = new byte[qLen];
        System.arraycopy(p, qOff, query, 0, qLen);
        int qtype = questionType(query);
        if (qtype == 28) { // AAAA → empty answer, keeps everything on IPv4 (which we can relay)
            writeToTun(Packets.udp(dst, 53, src, sport, emptyAnswer(query), emptyAnswer(query).length));
            return;
        }
        executor.execute(() -> {
            try (DatagramSocket ds = new DatagramSocket()) {
                service.protect(ds);
                ds.setSoTimeout(5000);
                InetAddress server = upstreamDns.get(0);
                ds.send(new DatagramPacket(query, query.length, new InetSocketAddress(server, 53)));
                byte[] resp = new byte[4096];
                DatagramPacket rp = new DatagramPacket(resp, resp.length);
                ds.receive(rp);
                writeToTun(Packets.udp(dst, 53, src, sport, resp, rp.getLength()));
            } catch (IOException e) {
                Log.w(TAG, "DNS relay failed: " + e.getMessage());
            }
        });
    }

    private static int questionType(byte[] q) {
        if (Packets.u16(q, 4) < 1) return -1;
        int i = 12;
        while (i < q.length && q[i] != 0) {
            if ((q[i] & 0xc0) != 0) { i += 1; break; }
            i += (q[i] & 0xff) + 1;
        }
        i++;
        return i + 1 < q.length ? Packets.u16(q, i) : -1;
    }

    /** Response with the question only and no answers (NOERROR/NODATA). */
    private static byte[] emptyAnswer(byte[] q) {
        int i = 12;
        while (i < q.length && q[i] != 0) i += (q[i] & 0xff) + 1;
        int end = Math.min(q.length, i + 1 + 4);
        byte[] r = new byte[end];
        System.arraycopy(q, 0, r, 0, end);
        r[2] = (byte) (0x80 | (q[2] & 0x79)); // QR + opcode + RD
        r[3] = (byte) 0x80;                     // RA, rcode 0
        Packets.p16(r, 4, 1);
        Packets.p16(r, 6, 0);
        Packets.p16(r, 8, 0);
        Packets.p16(r, 10, 0);
        return r;
    }

    void writeToTun(byte[] packet) {
        synchronized (tunOut) {
            try {
                tunOut.write(packet);
            } catch (IOException e) {
                if (running) Log.w(TAG, "tun write failed: " + e.getMessage());
            }
        }
    }

    void remove(String key) {
        sessions.remove(key);
    }

    /** "app:<package>" for the app owning this connection (Android 10+), sent to DevProxy as a tag. */
    String ownerTag(TcpSession s) {
        try {
            ConnectivityManager cm = service.getSystemService(ConnectivityManager.class);
            int uid = cm.getConnectionOwnerUid(Packets.PROTO_TCP,
                    new InetSocketAddress(InetAddress.getByAddress(s.appIp), s.appPort),
                    new InetSocketAddress(InetAddress.getByAddress(s.dstIp), s.dstPort));
            if (uid < 0) {
                // Java sockets are usually dual-stack AF_INET6 using IPv4-mapped addresses
                uid = cm.getConnectionOwnerUid(Packets.PROTO_TCP,
                        new InetSocketAddress(mapped(s.appIp), s.appPort),
                        new InetSocketAddress(mapped(s.dstIp), s.dstPort));
            }
            if (uid < 0) {
                if (ownerMisses++ < 3) Log.w(TAG, "no owner uid for " + s.key);
                return null;
            }
            PackageManager pm = service.getPackageManager();
            String[] pkgs = pm.getPackagesForUid(uid);
            return pkgs != null && pkgs.length > 0 ? "app:" + pkgs[0] : null;
        } catch (Exception e) {
            Log.w(TAG, "owner lookup failed: " + e);
            return null;
        }
    }

    private static InetAddress mapped(byte[] v4) throws java.net.UnknownHostException {
        byte[] a = new byte[16];
        a[10] = (byte) 0xff;
        a[11] = (byte) 0xff;
        System.arraycopy(v4, 0, a, 12, 4);
        return java.net.Inet6Address.getByAddress(null, a, -1);
    }

    private static String ip(byte[] a) {
        return (a[0] & 0xff) + "." + (a[1] & 0xff) + "." + (a[2] & 0xff) + "." + (a[3] & 0xff);
    }
}
