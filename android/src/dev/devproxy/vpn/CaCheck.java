package dev.devproxy.vpn;

import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.util.Enumeration;

/** Is the HTTP DevKit CA trusted on this device, and from which store? */
final class CaCheck {
    private CaCheck() {}

    /**
     * @param sha256Hex SHA-256 of the CA certificate (DER), hex, any case / with colons
     * @return "system", "user", "none", or "unknown" (no CA configured yet / store unreadable)
     */
    static String status(String sha256Hex) {
        if (sha256Hex == null || sha256Hex.isEmpty()) return "unknown";
        String want = sha256Hex.replace(":", "").toLowerCase();
        try {
            // "AndroidCAStore" lists system CAs as "system:<hash>.N" and user CAs as "user:<hash>.N"
            KeyStore ks = KeyStore.getInstance("AndroidCAStore");
            ks.load(null, null);
            String found = "none";
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            for (Enumeration<String> e = ks.aliases(); e.hasMoreElements(); ) {
                String alias = e.nextElement();
                Certificate c = ks.getCertificate(alias);
                if (c == null || !hex(md.digest(c.getEncoded())).equals(want)) continue;
                if (alias.startsWith("system:")) return "system";
                found = "user";
            }
            return found;
        } catch (Exception e) {
            return "unknown";
        }
    }

    private static String hex(byte[] b) {
        StringBuilder sb = new StringBuilder(b.length * 2);
        for (byte x : b) sb.append(String.format("%02x", x));
        return sb.toString();
    }
}
