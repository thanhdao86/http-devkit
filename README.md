# HTTP DevKit – interceptor for VS Code / Cursor

Inspect and modify the HTTP(S) traffic of Android apps over ADB, inside the editor.

- **Devices**: lists devices from `adb`. **Connect** works in one click. It installs the small *HTTP DevKit* companion app (`android/`) without any prompt and starts its VPN, which captures **all apps**, including Flutter/Dart and other apps that ignore the proxy. On emulators and rooted devices it also installs the CA as a system CA. Pick apps with **Edit apps…** or in the companion app on the device; the two stay in sync. The companion app shows whether the CA is trusted and guides a one-time user-CA install on other devices. The device reconnects by itself after a reboot.
- **Chrome on this computer**: **Devices → Launch Chrome** (or *HTTP DevKit: Launch Chrome Through Proxy*) opens a separate Chrome window with its own profile that sends everything (localhost included) through the proxy and trusts the HTTP DevKit CA via `--ignore-certificate-errors-spki-list`, so nothing is installed on the computer and your normal Chrome is untouched. Rules, breakpoints and replay work the same as for Android. Also finds Chromium, Edge and Brave.
- **Traffic**: live list with filter, request/response headers and pretty JSON bodies, HAR export, copy as cURL.
- **Breakpoints**: pause matching requests and/or responses, edit method/URL/headers/body, respond directly or abort.
- **Rules** (stored in `.devproxy/rules.json`, can be committed): mock response, set/remove headers, rewrite URL/host, replace body, delay, fail connection, change response status/headers/body. The first enabled rule that matches wins.
- **Screen** (📱 button or `⌘⌥S` / `Ctrl+Alt+S`): shows the device/emulator screen in a resizable side panel next to the traffic, and hides it again. Click = tap, drag = swipe, hold = long press, mouse wheel = scroll, right-click = Back, typing/paste go to the focused field, plus Back/Home/Recents/Volume/Power buttons. Uses `screenrecord` H.264 decoded with WebCodecs (falls back to `screencap` screenshots when unavailable).
- **Edit & Replay**: resend any captured request with changes. It goes through the proxy, so it shows up tagged `replay`.

URL patterns: plain text = *contains*, `*` = glob over the full URL, or tick **regex**.

## Usage
1. `HTTP DevKit: Open Traffic Panel` (or click `HTTP DevKit` in the status bar) → **Start proxy**.
2. **Devices** → **Connect**. On a real, non-rooted device, follow the CA steps shown in the HTTP DevKit app once.
3. For HTTPS, the app's debug build must trust user CAs: see `docs/android-setup.md` (also opened by the **Android setup guide** button).

Settings: `devproxy.port` (8000), `devproxy.adbPath`, `devproxy.maxExchanges`, `devproxy.breakpointTimeoutSec`, `devproxy.ignoreUpstreamCertErrors`, `devproxy.screenMaxSize` (longest side of the mirrored video, 1280), `devproxy.chromePath`, `devproxy.chromeProfileDir`.

## Development
Requires Node ≥ 20.
```sh
npm install
npm run build     # extension (esbuild) + webview (vite) + companion APK (android/build.sh: JDK 17 + Android SDK build-tools, no Gradle)
npm test          # vitest: unit + proxy integration tests
npm run package   # → http-devkit-<version>.vsix
```

### Publishing
Bump `version` in `package.json` and add an entry to `CHANGELOG.md` first: a registry refuses a version it already has.
```sh
OVSX_PAT=<token> npm run publish:ovsx   # build + publish to Open VSX (Cursor, VSCodium, Windsurf…)
VSCE_PAT=<token> npm run publish:vsce   # publish the same .vsix to the VS Code Marketplace
```
`npm run publish:all` runs both. Open VSX tokens come from open-vsx.org → Settings → Access Tokens. Marketplace tokens are Azure DevOps PATs with the *Marketplace → Manage* scope.
Press F5 in VS Code/Cursor to launch an Extension Development Host.

Layout: `src/proxy` (mockttp proxy, rules, breakpoints, store, replay), `src/adb` (adb CLI wrapper), `src/Controller.ts` (glue + webview messaging), `src/shared` (types shared with the UI), `webview/` (React UI).
