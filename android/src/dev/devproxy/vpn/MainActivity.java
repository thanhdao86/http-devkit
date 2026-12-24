package dev.devproxy.vpn;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.net.VpnService;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.security.KeyChain;
import android.text.Editable;
import android.text.TextWatcher;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.Switch;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/** The mini app: capture status, CA status / install guide, and which apps are captured. */
public class MainActivity extends Activity {
    private static final int REQ_VPN = 1;

    private TextView statusTitle, statusDetail, caTitle, caDetail;
    private Button toggle, caSettings, caInstall;
    private Switch allApps;
    private EditText search;
    private ListView list;
    private final AppAdapter adapter = new AppAdapter();
    private final List<AppItem> apps = new ArrayList<>();
    private final Set<String> selected = new HashSet<>();
    private final android.widget.CompoundButton.OnCheckedChangeListener onAllApps = (b, checked) -> {
        if (checked) saveSelection(true);
        else if (!selected.isEmpty()) saveSelection(false);
        updateListEnabled();
    };

    static final class AppItem {
        final String pkg, label;
        Drawable icon;

        AppItem(String pkg, String label) {
            this.pkg = pkg;
            this.label = label;
        }
    }

    // ---------- layout ----------

    private int dp(int v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }

    private LinearLayout card(LinearLayout parent) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setPadding(dp(14), dp(12), dp(14), dp(12));
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(12));
        bg.setColor(0x14808080);
        c.setBackground(bg);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(10);
        parent.addView(c, lp);
        return c;
    }

    private TextView text(LinearLayout parent, float sp, boolean bold) {
        TextView t = new TextView(this);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        parent.addView(t);
        return t;
    }

    private Button button(LinearLayout parent, String label, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setOnClickListener(l);
        parent.addView(b, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return b;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setTitle("HTTP DevKit");
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(14), dp(14), dp(14), 0);

        LinearLayout status = card(root);
        statusTitle = text(status, 18, true);
        statusDetail = text(status, 13, false);
        toggle = button(status, "", v -> onToggle());

        LinearLayout ca = card(root);
        caTitle = text(ca, 15, true);
        caDetail = text(ca, 13, false);
        LinearLayout caButtons = new LinearLayout(this);
        ca.addView(caButtons);
        caInstall = button(caButtons, "Install certificate", v -> installCaLegacy());
        caSettings = button(caButtons, "Open security settings", v -> startActivity(new Intent(Settings.ACTION_SECURITY_SETTINGS)));

        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        TextView appsTitle = text(header, 15, true);
        appsTitle.setText("Captured apps");
        appsTitle.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        allApps = new Switch(this);
        allApps.setText("All apps ");
        header.addView(allApps);
        root.addView(header);

        search = new EditText(this);
        search.setHint("Search apps");
        search.setSingleLine(true);
        root.addView(search);
        search.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s, int a, int b, int c) {}
            public void onTextChanged(CharSequence s, int a, int b, int c) {}
            public void afterTextChanged(Editable s) {
                adapter.filter(s.toString());
            }
        });

        list = new ListView(this);
        list.setAdapter(adapter);
        list.setOnItemClickListener((p, v, pos, id) -> toggleApp(adapter.getItem(pos).pkg));
        root.addView(list, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));

        setContentView(root);
        loadSelection();
        allApps.setOnCheckedChangeListener(onAllApps);
        loadApps();
    }

    @Override
    protected void onResume() {
        super.onResume();
        ProxyVpnService.setListener(() -> runOnUiThread(this::refresh));
        refresh();
    }

    @Override
    protected void onPause() {
        ProxyVpnService.setListener(null);
        super.onPause();
    }

    // ---------- status ----------

    private void refresh() {
        SharedPreferences p = ProxyVpnService.prefs(this);
        int port = p.getInt("port", 0);
        int n = ProxyVpnService.split(p.getString("packages", "")).size();
        if (ProxyVpnService.running) {
            statusTitle.setText("● Capturing " + (n == 0 ? "all apps" : n + " app(s)"));
            statusDetail.setText("Traffic goes to HTTP DevKit at 127.0.0.1:" + port
                    + " on your computer (adb reverse). Keep the proxy running there.");
            toggle.setText("Disconnect");
        } else {
            statusTitle.setText("○ Not capturing");
            String err = ProxyVpnService.lastError;
            statusDetail.setText(port == 0
                    ? "Click Connect in HTTP DevKit (VS Code / Cursor) with this device plugged in."
                    : (err != null ? "Last error: " + err + "\n" : "")
                        + "Reconnect uses 127.0.0.1:" + port + " – the HTTP DevKit proxy must be running and the device connected over adb.");
            toggle.setText("Reconnect");
        }
        toggle.setEnabled(port != 0);
        String sha = p.getString("caSha256", null);
        new Thread(() -> {
            String s = CaCheck.status(sha);
            runOnUiThread(() -> showCa(s, p));
        }).start();
    }

    private void showCa(String s, SharedPreferences p) {
        boolean legacyInstall = Build.VERSION.SDK_INT <= Build.VERSION_CODES.Q && p.getString("caDer", null) != null;
        caInstall.setVisibility(View.GONE);
        caSettings.setVisibility(View.GONE);
        switch (s) {
            case "system":
                caTitle.setText("✓ CA trusted (system)");
                caDetail.setText("HTTPS of every app can be decrypted, including Flutter apps.");
                break;
            case "user":
                caTitle.setText("✓ CA trusted (user)");
                caDetail.setText("Debug apps whose network_security_config trusts user CAs can be decrypted. Other apps ignore user CAs:"
                        + " on an emulator / rooted device HTTP DevKit installs the CA as a system CA instead.");
                break;
            case "none":
                caTitle.setText("⚠ CA not trusted yet");
                String file = p.getString("caFile", "/sdcard/Download/devproxy-ca.crt");
                caDetail.setText("HTTPS cannot be decrypted until the HTTP DevKit CA is installed (once):\n"
                        + "1. Tap Open security settings.\n"
                        + "2. Samsung: Biometrics and security → Other security settings → Install from device storage → CA certificate.\n"
                        + "   Pixel / others: Security → More security settings → Encryption & credentials → Install a certificate → CA certificate.\n"
                        + "3. Choose " + file.replace("/sdcard/", "") + ", then come back here.\n"
                        + "Note: only debug apps that trust user CAs (network_security_config) accept it.");
                caSettings.setVisibility(View.VISIBLE);
                if (legacyInstall) caInstall.setVisibility(View.VISIBLE);
                break;
            default:
                caTitle.setText("CA");
                caDetail.setText("Connect from HTTP DevKit on your computer to set up the certificate.");
        }
    }

    /** Android 10 still accepts a CA through KeyChain. */
    private void installCaLegacy() {
        String der = ProxyVpnService.prefs(this).getString("caDer", null);
        if (der == null) return;
        Intent i = KeyChain.createInstallIntent();
        i.putExtra(KeyChain.EXTRA_CERTIFICATE, Base64.decode(der, Base64.DEFAULT));
        i.putExtra(KeyChain.EXTRA_NAME, "HTTP DevKit CA");
        startActivity(i);
    }

    private void onToggle() {
        if (ProxyVpnService.running) {
            startService(new Intent(this, ProxyVpnService.class).setAction(ProxyVpnService.ACTION_STOP));
            return;
        }
        Intent consent = VpnService.prepare(this);
        if (consent != null) startActivityForResult(consent, REQ_VPN);
        else startForegroundService(ProxyVpnService.startIntent(this));
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_VPN && resultCode == RESULT_OK) startForegroundService(ProxyVpnService.startIntent(this));
    }

    // ---------- app selection ----------

    private void loadSelection() {
        selected.clear();
        selected.addAll(ProxyVpnService.split(ProxyVpnService.prefs(this).getString("packages", "")));
        allApps.setChecked(selected.isEmpty());
        updateListEnabled();
    }

    private void toggleApp(String pkg) {
        if (allApps.isChecked()) {
            // picking an app while "All apps" is on switches to just that app
            selected.clear();
            selected.add(pkg);
            allApps.setOnCheckedChangeListener(null);
            allApps.setChecked(false);
            allApps.setOnCheckedChangeListener(onAllApps);
        } else if (!selected.remove(pkg)) {
            selected.add(pkg);
        }
        if (!selected.isEmpty()) saveSelection(false);
        updateListEnabled();
    }

    private void saveSelection(boolean all) {
        List<String> pkgs = new ArrayList<>(selected);
        Collections.sort(pkgs);
        String csv = all ? "" : String.join(",", pkgs);
        SharedPreferences p = ProxyVpnService.prefs(this);
        if (csv.equals(p.getString("packages", ""))) return;
        p.edit().putString("packages", csv).putLong("selectionChangedAt", System.currentTimeMillis()).commit();
        ProxyVpnService.persist(this);
        // apply right away when capturing
        if (ProxyVpnService.running) startForegroundService(ProxyVpnService.startIntent(this));
        refresh();
    }

    private void updateListEnabled() {
        list.setAlpha(allApps.isChecked() ? 0.45f : 1f);
        adapter.notifyDataSetChanged();
    }

    private void loadApps() {
        new Thread(() -> {
            PackageManager pm = getPackageManager();
            Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            Map<String, AppItem> byPkg = new HashMap<>();
            for (ResolveInfo ri : pm.queryIntentActivities(launcher, 0)) {
                ApplicationInfo ai = ri.activityInfo.applicationInfo;
                if (ai.packageName.equals(getPackageName()) || byPkg.containsKey(ai.packageName)) continue;
                byPkg.put(ai.packageName, new AppItem(ai.packageName, String.valueOf(ai.loadLabel(pm))));
            }
            List<AppItem> out = new ArrayList<>(byPkg.values());
            Collections.sort(out, (a, b) -> {
                boolean sa = selected.contains(a.pkg), sb = selected.contains(b.pkg);
                if (sa != sb) return sa ? -1 : 1;
                return a.label.compareToIgnoreCase(b.label);
            });
            runOnUiThread(() -> {
                apps.clear();
                apps.addAll(out);
                adapter.filter(search.getText().toString());
            });
        }).start();
    }

    private final class AppAdapter extends BaseAdapter {
        private final List<AppItem> shown = new ArrayList<>();

        void filter(String q) {
            String f = q.trim().toLowerCase(Locale.ROOT);
            shown.clear();
            for (AppItem a : apps) {
                if (f.isEmpty() || a.label.toLowerCase(Locale.ROOT).contains(f) || a.pkg.contains(f)) shown.add(a);
            }
            notifyDataSetChanged();
        }

        @Override
        public int getCount() {
            return shown.size();
        }

        @Override
        public AppItem getItem(int i) {
            return shown.get(i);
        }

        @Override
        public long getItemId(int i) {
            return i;
        }

        @Override
        public View getView(int i, View convert, ViewGroup parent) {
            LinearLayout row = (LinearLayout) convert;
            if (row == null) {
                row = new LinearLayout(MainActivity.this);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setPadding(0, dp(6), 0, dp(6));
                ImageView icon = new ImageView(MainActivity.this);
                row.addView(icon, new LinearLayout.LayoutParams(dp(36), dp(36)));
                LinearLayout texts = new LinearLayout(MainActivity.this);
                texts.setOrientation(LinearLayout.VERTICAL);
                texts.setPadding(dp(12), 0, dp(8), 0);
                TextView label = new TextView(MainActivity.this);
                label.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
                TextView pkg = new TextView(MainActivity.this);
                pkg.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
                pkg.setAlpha(0.6f);
                texts.addView(label);
                texts.addView(pkg);
                row.addView(texts, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
                CheckBox cb = new CheckBox(MainActivity.this);
                cb.setClickable(false);
                cb.setFocusable(false);
                row.addView(cb);
            }
            AppItem a = shown.get(i);
            ImageView icon = (ImageView) row.getChildAt(0);
            LinearLayout texts = (LinearLayout) row.getChildAt(1);
            ((TextView) texts.getChildAt(0)).setText(a.label);
            ((TextView) texts.getChildAt(1)).setText(a.pkg);
            ((CheckBox) row.getChildAt(2)).setChecked(allApps.isChecked() || selected.contains(a.pkg));
            if (a.icon == null) {
                try {
                    a.icon = getPackageManager().getApplicationIcon(a.pkg);
                } catch (PackageManager.NameNotFoundException ignored) {
                }
            }
            icon.setImageDrawable(a.icon);
            return row;
        }
    }
}
