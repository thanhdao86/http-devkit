# Android setup for HTTP DevKit

## 1. Connect (one click)

1. Enable **Developer options → USB debugging** (or start an emulator).
2. Plug in the device and accept the "Allow USB debugging" prompt.
3. In HTTP DevKit → **Devices**, click **Connect**. HTTP DevKit then:
   1. waits until the device has finished booting;
   2. installs or updates the small **HTTP DevKit** companion app (`dev.devproxy.vpn`, `adb install -r -g`) and pre-grants the
      VPN permission (`appops set … ACTIVATE_VPN allow`), so no dialog appears;
   3. sets up the CA (see 2.);
   4. runs `adb reverse tcp:PORT tcp:PORT` and clears any device-wide `http_proxy`;
   5. starts the companion VPN. It relays the TCP traffic of **all apps** (or the apps you picked) to HTTP DevKit, also
      for apps that ignore the proxy setting (Flutter/Dart, custom sockets). Each request is tagged `app:<package>`.

A key icon and the "HTTP DevKit is capturing traffic" notification (with **Stop**) show while it runs.
Disconnect, *Stop proxy* and closing the editor stop the VPN. After a reboot or replug the device is connected again
automatically while the proxy runs, unless capture was stopped on the device.

### Choosing apps

Capture starts with all apps. To capture only some apps, either click **Edit apps…** on the device card, or open the
**HTTP DevKit** app on the device and untick **All apps** / pick apps there. Both sides stay in sync, and **Disconnect** in the
device app is shown in the panel. Apps already open keep their existing connections: use **Advanced → Restart app(s)**.

Android 9 and older (no per-app VPN support here) and **Advanced → Legacy mode** use the old device-wide
`settings put global http_proxy 127.0.0.1:PORT` instead. It only captures apps that honour the system proxy.

## 2. CA certificate

* **Emulator / rooted device**: nothing to do. On every Connect HTTP DevKit installs its CA as a **system** CA (tmpfs over
  `/system/etc/security/cacerts` plus the APEX conscrypt store on Android 14+). All apps then trust it, Flutter included. It
  lasts until reboot and is installed again by the automatic reconnect. You can turn this off with `devproxy.autoSystemCa`.
* **Other devices**: the cert is pushed to `Download/devproxy-ca.crt`. The **HTTP DevKit** app on the device checks whether
  the CA is trusted. If it is not, it shows the one-time steps (Pixel: *Security → Encryption & credentials → Install a
  certificate → CA certificate*; Samsung: *Biometrics & security → Other security settings → Install from device storage → CA
  certificate*). The panel shows the same status (*CA: ✓ system / ✓ user / ⚠ not trusted*). A user CA is only trusted by
  apps that opt in, so for your debug build see step 3.

## 3. Let your debug build trust user CAs (Android 7+)

Since Android 7 apps ignore user-installed CAs by default. Add this **only to the debug source set** so release builds are unaffected.

`app/src/debug/res/xml/network_security_config.xml`
```xml
<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <debug-overrides>
        <trust-anchors>
            <certificates src="system" />
            <certificates src="user" />
        </trust-anchors>
    </debug-overrides>
</network-security-config>
```

`app/src/debug/AndroidManifest.xml`
```xml
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:tools="http://schemas.android.com/tools">
    <application
        android:networkSecurityConfig="@xml/network_security_config"
        tools:replace="android:networkSecurityConfig" />
</manifest>
```
(`tools:replace` is only needed if the main manifest already declares one.)

## Limitations / troubleshooting

| Symptom | Cause / fix |
|---|---|
| No traffic at all | Check the device card says *Capturing* and the device app shows the VPN running. Make sure no other VPN is active (Android allows one VPN at a time). |
| "TLS handshake failed" toast | App doesn't trust the CA (step 3 missing) or uses **certificate pinning** (OkHttp `CertificatePinner`) – disable pinning in debug builds. |
| Third‑party / Google apps (e.g. `*.googleapis.com`) reject the CA | Expected: they never trust user CAs. HTTP DevKit adds such hosts to **TLS pass-through** automatically (tunnelled without decryption, so those apps keep working). Manage the list in Devices → TLS pass-through; disable with `devproxy.autoPassthroughUntrustedHosts`. Pick only your apps (**Edit apps…**) to keep other apps out entirely. |
| Device has no internet after the editor crashed | Tap **Stop** in the HTTP DevKit notification. In legacy mode run *HTTP DevKit: Clear Proxy Setting on All Devices*, or `adb shell settings put global http_proxy :0`. |
| Device unplugged while connected | The VPN keeps running without a proxy behind it. Plug it back in (it reconnects) or tap **Stop** in the notification. |
| Several devices | All work at once, but traffic can't be told apart per device (all arrive via `adb reverse` from 127.0.0.1). |
| Selected app not captured | Restart it (**Advanced → Restart app(s)**). Make sure no other VPN is active. |
| Backend uses a self‑signed cert | Enable `devproxy.ignoreUpstreamCertErrors`. |
