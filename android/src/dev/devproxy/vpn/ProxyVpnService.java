package dev.devproxy.vpn;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.ProxyInfo;
import android.net.VpnService;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.util.Log;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.PrintWriter;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Capture VPN controlled by the desktop extension (adb) and by {@link MainActivity}.
 *
 * Transparent mode (default): all IPv4 of the captured apps is routed into the tun and every
 * TCP connection is relayed to HTTP DevKit over SOCKS5 ({@link TransparentRelay}), tagged with
 * the owning app. This also catches apps that ignore the system proxy (Flutter/Dart…).
 * An empty package list means every app except this one.
 *
 * Proxy-only mode (transparent=false): only the selected apps get 127.0.0.1:port as their
 * system proxy; a dummy route keeps everything else on the normal network.
 *
 * The last configuration is kept in SharedPreferences so the app can reconnect by itself,
 * and {@link #dump} prints it for the extension (`dumpsys activity service …`).
 */
public class ProxyVpnService extends VpnService {
    static final String ACTION_START = "dev.devproxy.vpn.START";
    static final String ACTION_STOP = "dev.devproxy.vpn.STOP";
    private static final String TAG = ControlActivity.TAG;
    private static final String CHANNEL = "devproxy";

    /** Live state for the UI (same process). */
    static volatile boolean running;
    static volatile String lastError;
    private static volatile Runnable listener;

    private ParcelFileDescriptor tun;
    private Thread drain;
    private TransparentRelay relay;

    static void setListener(Runnable r) {
        listener = r;
    }

    private static void changed() {
        Runnable r = listener;
        if (r != null) r.run();
    }

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("state", MODE_PRIVATE);
    }

    /** Intent that (re)starts capture with the stored configuration. */
    static Intent startIntent(Context c) {
        SharedPreferences p = prefs(c);
        return new Intent(c, ProxyVpnService.class)
                .setAction(ACTION_START)
                .putExtra("port", p.getInt("port", 8000))
                .putExtra("packages", p.getString("packages", ""))
                .putExtra("transparent", p.getBoolean("transparent", true));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            prefs(this).edit().putLong("stoppedAt", System.currentTimeMillis()).apply();
            shutdown();
            return START_NOT_STICKY;
        }
        if (intent == null || !ACTION_START.equals(intent.getAction())) {
            return START_NOT_STICKY;
        }
        int port = intent.getIntExtra("port", 8000);
        String packages = intent.getStringExtra("packages");
        if (packages == null) packages = "";
        boolean transparent = intent.getBooleanExtra("transparent", true);

        SharedPreferences.Editor e = prefs(this).edit()
                .putInt("port", port)
                .putBoolean("transparent", transparent)
                .putLong("startedAt", System.currentTimeMillis())
                .remove("stoppedAt");
        if (!packages.equals(prefs(this).getString("packages", null))) {
            e.putString("packages", packages);
            // who changed the app selection last decides which side syncs to the other
            e.putLong("selectionChangedAt", intent.getLongExtra("selectionChangedAt", System.currentTimeMillis()));
        }
        String sha = intent.getStringExtra("caSha256");
        if (sha != null) e.putString("caSha256", sha);
        String der = intent.getStringExtra("caDer");
        if (der != null) e.putString("caDer", der);
        String file = intent.getStringExtra("caFile");
        if (file != null) e.putString("caFile", file);
        e.apply();

        startAsForeground(port, packages);
        try {
            establish(port, packages, transparent);
            running = true;
            lastError = null;
        } catch (Exception ex) {
            Log.e(TAG, "failed to start VPN", ex);
            lastError = ex.getMessage();
            shutdown();
        }
        persist(this);
        changed();
        return START_NOT_STICKY;
    }

    static List<String> split(String csv) {
        List<String> out = new ArrayList<>();
        if (csv == null) return out;
        for (String p : csv.split(",")) {
            p = p.trim();
            if (!p.isEmpty()) out.add(p);
        }
        return out;
    }

    private void establish(int port, String packages, boolean transparent) throws IOException {
        closeTun();
        // our own app is not in the VPN, so this is the real network (for upstream DNS)
        Network underlying = getSystemService(ConnectivityManager.class).getActiveNetwork();
        Builder b = new Builder()
                .setSession("HTTP DevKit")
                .addAddress("10.215.173.1", 24)
                .setMtu(1500)
                .setBlocking(true);
        if (transparent) {
            // no system proxy: every connection goes through the relay and carries its app tag
            b.addRoute("0.0.0.0", 0);
            b.addDnsServer("10.215.173.53");
        } else {
            b.setHttpProxy(ProxyInfo.buildDirectProxy("127.0.0.1", port));
            b.addRoute("10.215.173.2", 32); // dummy: no real traffic is routed into the tunnel
        }
        b.setMetered(false);

        List<String> allowed = new ArrayList<>();
        for (String p : split(packages)) {
            if (p.equals(getPackageName())) continue;
            try {
                b.addAllowedApplication(p);
                allowed.add(p);
            } catch (PackageManager.NameNotFoundException e) {
                Log.w(TAG, "package not installed: " + p);
            }
        }
        if (allowed.isEmpty()) {
            if (!split(packages).isEmpty()) throw new IOException("none of the selected apps is installed");
            if (!transparent) throw new IOException("proxy-only mode needs at least one app");
            // all apps; ours stays outside so the relay reaches the real network
            try {
                b.addDisallowedApplication(getPackageName());
            } catch (PackageManager.NameNotFoundException ignored) {
            }
        }
        tun = b.establish();
        if (tun == null) throw new IOException("VPN permission revoked");
        Log.i(TAG, "VPN up (" + (transparent ? "transparent" : "proxy-only") + "): 127.0.0.1:" + port + " for "
                + (allowed.isEmpty() ? "all apps" : allowed));

        if (transparent) {
            relay = new TransparentRelay(this, tun, port, underlying);
            relay.start();
            return;
        }
        final ParcelFileDescriptor fd = tun;
        drain = new Thread(() -> {
            // Discard anything that lands on the dummy route.
            byte[] buf = new byte[32767];
            try (FileInputStream in = new FileInputStream(fd.getFileDescriptor())) {
                while (!Thread.interrupted() && in.read(buf) >= 0) { /* drop */ }
            } catch (IOException ignored) {
            }
        }, "devproxy-drain");
        drain.start();
    }

    private void startAsForeground(int port, String packages) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL, "HTTP DevKit", NotificationManager.IMPORTANCE_LOW));
        PendingIntent stop = PendingIntent.getActivity(this, 0,
                new Intent(this, ControlActivity.class).setAction(ACTION_STOP),
                PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this, 1,
                new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP),
                PendingIntent.FLAG_IMMUTABLE);
        int n = split(packages).size();
        Notification notification = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_menu_compass)
                .setContentTitle("HTTP DevKit is capturing traffic")
                .setContentText((n == 0 ? "All apps" : n + " app(s)") + " · 127.0.0.1:" + port + " (adb reverse)")
                .setContentIntent(open)
                .addAction(new Notification.Action.Builder(null, "Stop", stop).build())
                .setOngoing(true)
                .build();
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SYSTEM_EXEMPTED);
        } else {
            startForeground(1, notification);
        }
    }

    private void closeTun() {
        if (relay != null) relay.stop();
        relay = null;
        if (drain != null) drain.interrupt();
        drain = null;
        if (tun != null) {
            try {
                tun.close();
            } catch (IOException ignored) {
            }
        }
        tun = null;
    }

    private void shutdown() {
        closeTun();
        running = false;
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
        persist(this);
        changed();
        Log.i(TAG, "VPN stopped");
    }

    /**
     * Mirrors the state to Android/data/<pkg>/files/state.json, which adb shell can read even
     * when this service is not running (to tell "stopped on the device" from "killed / rebooted").
     */
    static void persist(Context c) {
        try {
            java.io.File dir = c.getExternalFilesDir(null);
            if (dir == null) return;
            java.io.File tmp = new java.io.File(dir, "state.json.tmp");
            try (java.io.FileOutputStream out = new java.io.FileOutputStream(tmp)) {
                out.write(state(c).toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));
            }
            tmp.renameTo(new java.io.File(dir, "state.json"));
        } catch (Exception e) {
            Log.w(TAG, "cannot write state file", e);
        }
    }

    /** State for the extension, one line: `DEVKIT_STATE {json}`. */
    static JSONObject state(Context c) {
        SharedPreferences p = prefs(c);
        JSONObject o = new JSONObject();
        try {
            o.put("running", running);
            o.put("port", p.getInt("port", 0));
            o.put("packages", new JSONArray(split(p.getString("packages", ""))));
            o.put("transparent", p.getBoolean("transparent", true));
            o.put("selectionChangedAt", p.getLong("selectionChangedAt", 0));
            o.put("stoppedAt", p.getLong("stoppedAt", 0));
            o.put("startedAt", p.getLong("startedAt", 0));
            o.put("caTrusted", CaCheck.status(p.getString("caSha256", null)));
            o.put("appVersion", c.getPackageManager().getPackageInfo(c.getPackageName(), 0).getLongVersionCode());
            if (lastError != null) o.put("error", lastError);
        } catch (Exception ignored) {
        }
        return o;
    }

    @Override
    protected void dump(FileDescriptor fd, PrintWriter writer, String[] args) {
        writer.println("DEVKIT_STATE " + state(this));
    }

    @Override
    public void onRevoke() {
        prefs(this).edit().putLong("stoppedAt", System.currentTimeMillis()).apply();
        shutdown();
    }

    @Override
    public void onDestroy() {
        closeTun();
        running = false;
        changed();
        super.onDestroy();
    }
}
