package dev.devproxy.vpn;

import java.util.concurrent.atomic.AtomicInteger;

/** Minimal IPv4 / TCP / UDP parsing and building for the userspace relay. */
final class Packets {
    static final int PROTO_TCP = 6;
    static final int PROTO_UDP = 17;

    static final int FIN = 0x01, SYN = 0x02, RST = 0x04, PSH = 0x08, ACK = 0x10;

    private static final AtomicInteger ipId = new AtomicInteger();

    private Packets() {}

    static int u8(byte[] b, int i) { return b[i] & 0xff; }

    static int u16(byte[] b, int i) { return ((b[i] & 0xff) << 8) | (b[i + 1] & 0xff); }

    static long u32(byte[] b, int i) {
        return ((long) (b[i] & 0xff) << 24) | ((b[i + 1] & 0xff) << 16) | ((b[i + 2] & 0xff) << 8) | (b[i + 3] & 0xff);
    }

    static void p16(byte[] b, int i, int v) { b[i] = (byte) (v >>> 8); b[i + 1] = (byte) v; }

    static void p32(byte[] b, int i, long v) {
        b[i] = (byte) (v >>> 24); b[i + 1] = (byte) (v >>> 16); b[i + 2] = (byte) (v >>> 8); b[i + 3] = (byte) v;
    }

    static int checksum(long sum, byte[] b, int off, int len) {
        int i = off;
        for (; len > 1; len -= 2, i += 2) sum += u16(b, i);
        if (len == 1) sum += (b[i] & 0xff) << 8;
        while ((sum >> 16) != 0) sum = (sum & 0xffff) + (sum >> 16);
        return (int) (~sum & 0xffff);
    }

    private static long pseudo(byte[] src, byte[] dst, int proto, int len) {
        long s = 0;
        s += u16(src, 0) + u16(src, 2) + u16(dst, 0) + u16(dst, 2);
        s += proto + len;
        return s;
    }

    private static void ipHeader(byte[] p, int totalLen, int proto, byte[] src, byte[] dst) {
        p[0] = 0x45;
        p[1] = 0;
        p16(p, 2, totalLen);
        p16(p, 4, ipId.incrementAndGet() & 0xffff);
        p16(p, 6, 0x4000); // DF
        p[8] = 64;
        p[9] = (byte) proto;
        System.arraycopy(src, 0, p, 12, 4);
        System.arraycopy(dst, 0, p, 16, 4);
        p16(p, 10, 0);
        p16(p, 10, checksum(0, p, 0, 20));
    }

    /** Builds an IPv4 TCP segment. `mss` > 0 adds an MSS option (for SYN-ACK). */
    static byte[] tcp(byte[] src, int sport, byte[] dst, int dport, long seq, long ack, int flags, int window,
                      int mss, byte[] data, int dOff, int dLen) {
        int optLen = mss > 0 ? 4 : 0;
        int tcpLen = 20 + optLen + dLen;
        byte[] p = new byte[20 + tcpLen];
        ipHeader(p, p.length, PROTO_TCP, src, dst);
        int t = 20;
        p16(p, t, sport);
        p16(p, t + 2, dport);
        p32(p, t + 4, seq);
        p32(p, t + 8, ack);
        p[t + 12] = (byte) (((20 + optLen) / 4) << 4);
        p[t + 13] = (byte) flags;
        p16(p, t + 14, Math.min(window, 0xffff));
        if (mss > 0) {
            p[t + 20] = 2; p[t + 21] = 4; p16(p, t + 22, mss);
        }
        if (dLen > 0) System.arraycopy(data, dOff, p, t + 20 + optLen, dLen);
        p16(p, t + 16, checksum(pseudo(src, dst, PROTO_TCP, tcpLen), p, t, tcpLen));
        return p;
    }

    static byte[] udp(byte[] src, int sport, byte[] dst, int dport, byte[] data, int dLen) {
        int udpLen = 8 + dLen;
        byte[] p = new byte[20 + udpLen];
        ipHeader(p, p.length, PROTO_UDP, src, dst);
        p16(p, 20, sport);
        p16(p, 22, dport);
        p16(p, 24, udpLen);
        System.arraycopy(data, 0, p, 28, dLen);
        p16(p, 26, checksum(pseudo(src, dst, PROTO_UDP, udpLen), p, 20, udpLen));
        return p;
    }

    static byte[] addr(byte[] p, int off) {
        byte[] a = new byte[4];
        System.arraycopy(p, off, a, 0, 4);
        return a;
    }

    /** Signed difference of two 32-bit sequence numbers. */
    static int seqDiff(long a, long b) { return (int) (a - b); }
}
