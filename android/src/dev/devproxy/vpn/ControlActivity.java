package dev.devproxy.vpn;

import android.app.Activity;
import android.content.Intent;
import android.net.VpnService;
import android.os.Bundle;
import android.util.Log;

/**
 * Invisible control endpoint for the desktop extension (protected by the DUMP permission,
 * which adb shell has and normal apps do not):
 *
 *   am start -n dev.devproxy.vpn/.ControlActivity -a dev.devproxy.vpn.START --ei port 8000
 *       [--es packages com.a,com.b]   (empty = all apps)
 *       [--ez transparent true] [--es caSha256 HEX] [--es caDer BASE64] [--es caFile PATH]
 *       [--el selectionChangedAt MILLIS]
 *   am start -n dev.devproxy.vpn/.ControlActivity -a dev.devproxy.vpn.STOP
 *
 * An activity (not a broadcast) is used because the VPN consent dialog must be
 * shown from a foreground activity the first time.
 */
public class ControlActivity extends Activity {
    static final String TAG = "DevProxyVpn";
    private static final int REQ_VPN = 1;
    private Intent pendingStart;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        handle(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handle(intent);
    }

    private void handle(Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (ProxyVpnService.ACTION_STOP.equals(action)) {
            startService(new Intent(this, ProxyVpnService.class).setAction(ProxyVpnService.ACTION_STOP));
            finish();
            return;
        }
        if (!ProxyVpnService.ACTION_START.equals(action)) {
            finish();
            return;
        }
        pendingStart = new Intent(this, ProxyVpnService.class).setAction(ProxyVpnService.ACTION_START);
        Bundle extras = intent.getExtras();
        if (extras != null) pendingStart.putExtras(extras);
        Intent consent = VpnService.prepare(this);
        if (consent != null) {
            Log.i(TAG, "requesting VPN consent");
            startActivityForResult(consent, REQ_VPN);
        } else {
            onActivityResult(REQ_VPN, RESULT_OK, null);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_VPN) {
            if (resultCode == RESULT_OK && pendingStart != null) {
                startForegroundService(pendingStart);
            } else {
                Log.w(TAG, "VPN consent denied");
            }
            pendingStart = null;
            finish();
        }
    }
}
