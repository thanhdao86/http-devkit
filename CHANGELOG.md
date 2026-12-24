# Changelog

All notable changes to HTTP DevKit are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [1.0.3] – 2026-12-24

### Changed
- Better Marketplace search: more keywords ("http devkit", "http interceptor", "network inspector" and others) and a description that starts with the extension's name.

## [0.2.0] – 2026-12-24

First public release on Open VSX and the VS Code Marketplace.

### Features
- **Devices**: one-click Connect over ADB. Installs the HTTP DevKit companion app, which starts a VPN that captures traffic from all apps, Flutter/Dart included. Installs the CA as a system CA on emulators and rooted devices.
- **Chrome on this computer**: launch a separate Chrome, Chromium, Edge or Brave window that goes through the proxy and trusts the HTTP DevKit CA without installing anything.
- **Traffic**: live list with filters, headers, pretty-printed JSON bodies, HAR export and copy as cURL.
- **Breakpoints**: pause matching requests or responses, edit them, respond directly or abort.
- **Rules**: mock responses, change headers, rewrite URLs, replace bodies, add delays or fail connections. Rules are stored in `.devproxy/rules.json`.
- **Screen**: mirror and control the device screen in a side panel (`⌘⌥S` / `Ctrl+Alt+S`).
- **Edit & Replay**: resend any captured request with changes.

[1.0.3]: https://github.com/thanhdao86/http-devkit/releases/tag/v1.0.3
[0.2.0]: https://github.com/thanhdao86/http-devkit/releases/tag/v0.2.0
