# Capturing Flutter (Dart) apps with HTTP DevKit

Dart's `HttpClient` (used by `dio` and `package:http`) behaves differently from native Android networking:

| | Native (OkHttp, WebView…) | Flutter / Dart |
|---|---|---|
| Uses the Android proxy setting | yes | **no**, unless the app wires it up |
| Trusts user-installed CAs (with `network_security_config`) | yes | **no**: only the *system* CA store |

There are two ways to capture a Flutter app. Use either one.

## Option A: no app change (emulator / rooted device)

1. **Devices** → switch the device to **Selected apps only**, choose the app, keep **Capture apps that ignore the proxy** ticked → **Connect**.
   The companion VPN then relays *all* TCP of that app to HTTP DevKit, whether or not the app uses the proxy.
2. Click **Install system CA (root)**. This needs an emulator with a *Google APIs* image (not *Google Play*) or a rooted device. It lasts until the device reboots.
3. Click **Restart apps**.

## Option B: small change in the app (any device, no root)

Add this to staging/debug builds only. Production builds never define `DEVPROXY`, so the code does nothing there.

```dart
// lib/devproxy.dart
import 'dart:io';

const _devProxy = String.fromEnvironment('DEVPROXY'); // e.g. 127.0.0.1:8001

class _DevProxyHttpOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) {
    final client = super.createHttpClient(context);
    client.findProxy = (uri) => 'PROXY $_devProxy; DIRECT';
    // Accept HTTP DevKit's interception certificates only (issued by "DevProxy CA").
    client.badCertificateCallback =
        (cert, host, port) => cert.issuer.contains('DevProxy CA');
    return client;
  }
}

/// Call first thing in main().
void enableDevProxyIfConfigured() {
  if (_devProxy.isNotEmpty) HttpOverrides.global = _DevProxyHttpOverrides();
}
```

```dart
void main() {
  enableDevProxyIfConfigured();
  runApp(const MyApp());
}
```

Run it with the port shown in the HTTP DevKit status bar:

```sh
flutter run --flavor staging --dart-define=DEVPROXY=127.0.0.1:8001
```

`HttpOverrides.global` covers `dio`'s default adapter and `package:http`'s `IOClient`, because both create their
clients with `HttpClient()`. Then click **Connect** in HTTP DevKit with either mode, so that `adb reverse` forwards
`127.0.0.1:<port>` on the device to HTTP DevKit.
