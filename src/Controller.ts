import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AdbManager, DEVICE_CERT_PATH, resolveAdbPath } from './adb/AdbManager';
import { ScreenMirror } from './adb/ScreenMirror';
import { ChromeLauncher, defaultProfileDir, findChrome } from './browser/ChromeLauncher';
import { BreakpointManager } from './proxy/BreakpointManager';
import { toCurl, toHar } from './proxy/export';
import { ensureCa, ProxyServer } from './proxy/ProxyServer';
import { replay } from './proxy/Replayer';
import { TrafficStore } from './proxy/TrafficStore';
import type { AppState, ToExtension, ToWebview } from './shared/protocol';
import type { Breakpoint, DeviceConfig, Rule, TlsFailure } from './shared/types';
import { migrateDeviceConfig } from './shared/types';

/** Arguments of the `devproxy.connectDevice` command and the `…/connect?…` deep link. */
export interface ConnectRequest {
  serial: string;
  /** apps to capture; empty / missing = all apps */
  packages?: string[];
  /** 'proxy' = legacy device-wide http_proxy; older values 'all' / 'apps' are accepted */
  mode?: string;
  /** hosts to take off the TLS pass-through list so they are decrypted again */
  decrypt?: string[];
  /** force-stop and relaunch the monitored apps afterwards */
  restartApps?: boolean;
}

/**
 * The extension was renamed devproxy.devproxy → devproxy.http-devkit, which moves its
 * globalStorage folder. Reuse the old CA so devices that already trust it keep working.
 */
function migrateCaFromOldId(dir: string) {
  const files = ['devproxy-ca.key', 'devproxy-ca.crt'];
  const oldDir = path.join(path.dirname(dir), 'devproxy.devproxy');
  try {
    if (files.some((f) => fs.existsSync(path.join(dir, f)))) return;
    if (!files.every((f) => fs.existsSync(path.join(oldDir, f)))) return;
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) fs.copyFileSync(path.join(oldDir, f), path.join(dir, f));
  } catch {
    /* a new CA is generated instead */
  }
}

interface SavedConfig {
  rules: Rule[];
  breakpoints: Breakpoint[];
}

const cfg = () => vscode.workspace.getConfiguration('devproxy');

export class Controller implements vscode.Disposable {
  private store: TrafficStore;
  private breakpoints: BreakpointManager;
  private proxy?: ProxyServer;
  private proxyReady: Promise<ProxyServer>;
  private adb: AdbManager;
  private screen: ScreenMirror;
  private chrome = new ChromeLauncher();
  private panel?: vscode.WebviewPanel;
  private statusBar: vscode.StatusBarItem;
  private rules: Rule[] = [];
  private bps: Breakpoint[] = [];
  private proxyError?: string;
  private tlsWarned = new Map<string, number>();
  private deviceConfigs: Record<string, DeviceConfig>;
  private tlsPassthrough: string[];
  private pendingPassthrough = new Set<string>();
  private tlsFailures = new Map<string, TlsFailure>();
  private lastTlsToast = 0;
  private passthroughTimer?: NodeJS.Timeout;
  /** devices the user connected: reconnected automatically after a reboot / replug */
  private wanted = new Set<string>();
  private connecting = new Set<string>();
  private lastAttempt = new Map<string, number>();
  /** selectionChangedAt (device clock) last sent to / seen from each device's mini app */
  private syncMark = new Map<string, number>();
  private companionTimer?: NodeJS.Timeout;
  private polling = false;

  constructor(private ctx: vscode.ExtensionContext) {
    this.store = new TrafficStore(cfg().get('maxExchanges', 5000));
    this.breakpoints = new BreakpointManager(cfg().get('breakpointTimeoutSec', 300) * 1000);
    this.adb = new AdbManager(resolveAdbPath(cfg().get('adbPath')));
    this.chrome.on('changed', () => this.pushState());
    this.screen = new ScreenMirror(() => resolveAdbPath(cfg().get('adbPath')));
    this.screen.on('config', (config) => this.post({ type: 'screenConfig', config }));
    this.screen.on('frame', (f: { data: Buffer; key: boolean }) =>
      this.post({ type: 'screenFrame', data: new Uint8Array(f.data), key: f.key }),
    );
    this.screen.on('image', (png: Buffer) => this.post({ type: 'screenImage', data: new Uint8Array(png) }));
    this.screen.on('status', (s: { state: string; error?: string }) => this.post({ type: 'screenStatus', ...s }));

    migrateCaFromOldId(ctx.globalStorageUri.fsPath);
    this.proxyReady = ensureCa(ctx.globalStorageUri.fsPath).then((ca) => {
      const p = new ProxyServer(this.store, this.breakpoints, ca);
      p.on('status', () => this.pushState());
      p.on('tlsError', (e: { host: string; cause: string }) => this.onTlsError(e.host, e.cause));
      this.proxy = p;
      p.setRules(this.rules);
      p.setTlsPassthrough(this.tlsPassthrough);
      return p;
    });

    // v0.1 auto-filled this list (on by default), which also hid apps that just lacked the CA
    // (e.g. Flutter apps). Reset it once; such hosts now show up under "TLS failures" instead.
    const resetPassthrough = !ctx.globalState.get('devproxy.tlsPassthroughReset1');
    if (resetPassthrough) {
      void ctx.globalState.update('devproxy.tlsPassthrough', []);
      void ctx.globalState.update('devproxy.tlsPassthroughReset1', true);
    }
    this.tlsPassthrough = resetPassthrough ? [] : (ctx.globalState.get<string[]>('devproxy.tlsPassthrough') ?? []);
    const savedConfigs = ctx.globalState.get<Record<string, unknown>>('devproxy.deviceConfigs') ?? {};
    this.deviceConfigs = Object.fromEntries(Object.entries(savedConfigs).map(([k, v]) => [k, migrateDeviceConfig(v)]));
    const saved = this.loadConfig();
    this.rules = saved.rules;
    this.bps = saved.breakpoints;
    this.breakpoints.setBreakpoints(this.bps);

    this.store.on('batch', (b) => this.post({ type: 'exchanges', ...b }));
    this.breakpoints.on('changed', (items) => {
      this.post({ type: 'paused', items });
      if (items.length && !this.panel?.visible) {
        void vscode.window
          .showInformationMessage(`HTTP DevKit: ${items.length} request(s) paused at a breakpoint`, 'Show')
          .then((v) => v && this.open());
      }
    });
    this.adb.on('changed', () => {
      this.pushState();
      this.autoReconnect();
    });
    this.adb.on('warn', (text: string) => this.toast('warn', text));
    this.adb.on('error', (e: Error) => this.toast('error', e.message));
    this.companionTimer = setInterval(() => {
      void this.pollCompanions();
      this.autoReconnect(); // retries a failed reconnect (15 s backoff)
    }, 3000);

    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.statusBar.command = 'devproxy.open';
    this.updateStatusBar();
    this.statusBar.show();

    ctx.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('devproxy.adbPath')) this.adb.setAdbPath(resolveAdbPath(cfg().get('adbPath')));
        if (e.affectsConfiguration('devproxy.maxExchanges')) this.store.setMax(cfg().get('maxExchanges', 5000));
        if (e.affectsConfiguration('devproxy.breakpointTimeoutSec'))
          this.breakpoints.setTimeoutMs(cfg().get('breakpointTimeoutSec', 300) * 1000);
      }),
    );
  }

  // ---------- persistence: .devproxy/rules.json in the workspace, else global state ----------

  private configFile(): string | undefined {
    const folder = vscode.workspace.workspaceFolders?.[0];
    return folder ? path.join(folder.uri.fsPath, '.devproxy', 'rules.json') : undefined;
  }

  private loadConfig(): SavedConfig {
    const file = this.configFile();
    try {
      if (file && fs.existsSync(file)) {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return { rules: data.rules ?? [], breakpoints: data.breakpoints ?? [] };
      }
    } catch (e) {
      void vscode.window.showWarningMessage(`HTTP DevKit: cannot read ${file}: ${(e as Error).message}`);
    }
    return this.ctx.globalState.get<SavedConfig>('devproxy.config') ?? { rules: [], breakpoints: [] };
  }

  private saveConfig() {
    const data: SavedConfig = { rules: this.rules, breakpoints: this.bps };
    const file = this.configFile();
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
    } else {
      void this.ctx.globalState.update('devproxy.config', data);
    }
  }

  private get vpnApkPath(): string {
    return vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', 'android', 'devproxy-vpn.apk').fsPath;
  }

  private deviceConfig(serial: string): DeviceConfig {
    return this.deviceConfigs[serial] ?? { packages: [] };
  }

  private async saveDeviceConfig(serial: string, config: DeviceConfig) {
    this.deviceConfigs = { ...this.deviceConfigs, [serial]: config };
    await this.ctx.globalState.update('devproxy.deviceConfigs', this.deviceConfigs);
    this.pushState();
  }

  private connectBase(p: ProxyServer) {
    return { vpnApkPath: this.vpnApkPath, caPem: p.caCert, autoSystemCa: cfg().get('autoSystemCa', true) };
  }

  /** One click: companion app, CA, adb reverse and VPN (see AdbManager.connect). */
  private async connectDevice(serial: string) {
    if (this.connecting.has(serial)) return;
    this.connecting.add(serial);
    this.lastAttempt.set(serial, Date.now());
    try {
      if (!this.proxy?.running) await this.startProxy();
      const p = this.proxy;
      if (!p?.running) return;
      const config = this.deviceConfig(serial);
      const { ca } = await this.adb.connect(serial, p.port!, {
        ...this.connectBase(p),
        packages: config.packages,
        legacyProxy: config.legacyProxy,
        selectionChangedAt: config.changedAt,
      });
      this.wanted.add(serial);
      const companion = this.adb.list().find((d) => d.serial === serial)?.companion;
      if (companion) this.syncMark.set(serial, companion.selectionChangedAt);
      if (ca === 'system-installed') this.tlsFailures.clear();
      const what = config.packages.length ? `${config.packages.length} app(s)` : 'all apps';
      const caNote =
        ca === 'system-installed'
          ? ' System CA installed (until reboot) – restart apps that were already open.'
          : companion?.caTrusted === 'none'
            ? ' The CA is not trusted yet: follow the steps shown in the HTTP DevKit app on the device.'
            : '';
      this.toast('info', `${serial}: capturing ${what} on :${p.port}.${caNote}`);
    } finally {
      this.connecting.delete(serial);
      this.pushState();
    }
  }

  /** Devices the user connected come back after a reboot / replug: connect them again. */
  private autoReconnect() {
    if (!this.proxy?.running) return;
    for (const d of this.adb.list()) {
      if (d.state !== 'device' || !this.wanted.has(d.serial) || this.adb.isConnected(d.serial)) continue;
      if (Date.now() - (this.lastAttempt.get(d.serial) ?? 0) < 15_000) continue;
      void this.connectDevice(d.serial).catch((e) => {
        // the panel toast is easy to miss for a background reconnect
        void vscode.window.showWarningMessage(`HTTP DevKit: ${d.serial}: reconnect failed (retrying): ${e.message}`);
      });
    }
  }

  /** Two-way sync with the mini app: app selection, stop on the device, killed VPN. */
  private async pollCompanions() {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const serial of this.adb.connectedSerials()) {
        if (this.adb.connection(serial)?.mode !== 'vpn' || this.connecting.has(serial)) continue;
        const st = await this.adb.refreshCompanion(serial);
        if (!st) continue;
        if (st.running) {
          const config = this.deviceConfig(serial);
          if (st.selectionChangedAt !== this.syncMark.get(serial)) {
            this.syncMark.set(serial, st.selectionChangedAt);
            if (st.packages.join(',') !== config.packages.join(',')) {
              // changed in the mini app: adopt it
              this.adb.setPackages(serial, st.packages);
              await this.saveDeviceConfig(serial, { ...config, packages: st.packages, changedAt: st.selectionChangedAt });
            }
          }
        } else if (st.stoppedAt < st.startedAt && this.wanted.has(serial)) {
          // not stopped on purpose (app killed / updated): bring capture back
          if (Date.now() - (this.lastAttempt.get(serial) ?? 0) > 15_000) {
            void this.connectDevice(serial).catch((e) => this.toast('error', `${serial}: reconnect failed: ${e.message}`));
          }
        }
        // stopped in the mini app: the panel shows it (companion.running = false); Connect resumes
      }
    } finally {
      this.polling = false;
    }
  }

  // ---------- state ----------

  private state(): AppState {
    return {
      proxy: {
        running: !!this.proxy?.running,
        port: this.proxy?.port,
        error: this.proxyError,
        caPath: this.proxy?.caCertPath,
      },
      devices: this.adb.list().map((d) => ({
        ...d,
        connected: this.adb.isConnected(d.serial),
        connectedMode: this.adb.connection(d.serial)?.mode,
      })),
      deviceConfigs: this.deviceConfigs,
      rules: this.rules,
      breakpoints: this.bps,
      capturePaused: !!this.proxy?.capturePaused,
      tlsPassthrough: this.tlsPassthrough,
      tlsFailures: [...this.tlsFailures.values()].reverse().filter((f) => !this.tlsPassthrough.includes(f.host)),
      adbError: this.adb.lastError,
      chrome: {
        path: findChrome(cfg().get('chromePath')),
        running: this.chrome.running,
        port: this.chrome.proxyPort,
        error: this.chrome.lastError,
      },
    };
  }

  private pushState() {
    this.updateStatusBar();
    this.post({ type: 'state', state: this.state() });
  }

  private updateStatusBar() {
    const running = !!this.proxy?.running;
    const n = this.adb.connectedCount();
    this.statusBar.text = running
      ? `$(radio-tower) HTTP DevKit :${this.proxy!.port}${n ? ` · ${n} device${n > 1 ? 's' : ''}` : ''}`
      : '$(circle-slash) HTTP DevKit';
    this.statusBar.tooltip = running ? 'HTTP DevKit is intercepting – click to open' : 'HTTP DevKit stopped – click to open';
  }

  /** messages sent before the webview finished loading are queued until it says 'ready' */
  private webviewReady = false;
  private pending: ToWebview[] = [];

  private post(msg: ToWebview) {
    if (!this.panel) return;
    if (!this.webviewReady) {
      // live data is re-sent in full on 'ready'; keep only one-shot UI messages
      if (msg.type === 'toggleScreen' || msg.type === 'toast') this.pending.push(msg);
      return;
    }
    void this.panel.webview.postMessage(msg);
  }

  private toast(level: 'info' | 'warn' | 'error', text: string) {
    if (this.panel) this.post({ type: 'toast', level, text });
    else if (level === 'error') void vscode.window.showErrorMessage(`HTTP DevKit: ${text}`);
    else void vscode.window.showInformationMessage(`HTTP DevKit: ${text}`);
  }

  private onTlsError(host: string, cause: string) {
    if (host === 'unknown' || this.tlsPassthrough.includes(host)) return;
    if (cause !== 'cert-rejected' && cause !== 'closed' && cause !== 'reset') return;
    const prev = this.tlsFailures.get(host);
    this.tlsFailures.delete(host);
    this.tlsFailures.set(host, { host, cause, count: (prev?.count ?? 0) + 1, lastSeen: Date.now() });
    if (this.tlsFailures.size > 100) this.tlsFailures.delete(this.tlsFailures.keys().next().value!);
    this.schedulePushState();

    // Opt-in only: auto pass-through would also hide *your* app when it does not trust the CA yet.
    if (cause === 'cert-rejected' && cfg().get('autoPassthroughUntrustedHosts', false)) {
      this.pendingPassthrough.add(host);
      if (!this.passthroughTimer) this.passthroughTimer = setTimeout(() => void this.flushPassthrough(), 2000);
      return;
    }
    const now = Date.now();
    if (this.lastTlsToast > now - 30_000) return;
    this.lastTlsToast = now;
    this.toast(
      'warn',
      `TLS handshake with ${host} failed (${cause}): the app does not trust the DevProxy CA. ` +
        `Flutter/Dart and system apps only trust *system* CAs → Devices → "Install system CA (root)". ` +
        `Or pass the host through (not decrypted) under Devices → TLS.`,
    );
  }

  private pushTimer?: NodeJS.Timeout;
  private schedulePushState() {
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      this.pushState();
    }, 500);
  }

  private async flushPassthrough() {
    this.passthroughTimer = undefined;
    const added = [...this.pendingPassthrough].filter((h) => !this.tlsPassthrough.includes(h));
    this.pendingPassthrough.clear();
    if (!added.length) return;
    await this.applyTlsPassthrough([...this.tlsPassthrough, ...added]);
    this.toast('info', `Auto pass-through (not decrypted): ${added.join(', ')}`);
  }

  private async applyTlsPassthrough(hosts: string[]) {
    this.tlsPassthrough = [...new Set(hosts.map((h) => h.trim()).filter(Boolean))].sort();
    await this.ctx.globalState.update('devproxy.tlsPassthrough', this.tlsPassthrough);
    const p = await this.proxyReady;
    p.setTlsPassthrough(this.tlsPassthrough);
    if (p.running) {
      const before = p.port;
      await p.restart().catch((e) => this.toast('error', `Proxy restart failed: ${e.message}`));
      if (p.running && p.port !== before) await this.adb.reconnectAll(p.port!, this.connectBase(p));
    }
    this.pushState();
  }

  // ---------- commands ----------

  /** Opens a separate Chrome window that goes through the proxy and trusts the CA (no system install). */
  async launchChrome(url?: string) {
    const chromePath = findChrome(cfg().get('chromePath'));
    if (!chromePath) {
      throw new Error(
        'Chrome/Chromium/Edge/Brave not found. Set "devproxy.chromePath" to the browser executable.',
      );
    }
    if (!this.proxy?.running) await this.startProxy();
    const p = this.proxy;
    if (!p?.running) return;
    let target = url?.trim();
    if (target && !/^[a-z][\w+.-]*:/i.test(target)) target = `https://${target}`;
    this.chrome.launch({
      chromePath,
      proxyPort: p.port!,
      caCertPem: p.caCert,
      profileDir: cfg().get<string>('chromeProfileDir')?.trim() || defaultProfileDir(this.ctx.globalStorageUri.fsPath),
      url: target,
    });
    this.toast('info', `Chrome opened through 127.0.0.1:${p.port}${target ? ` → ${target}` : ''}`);
  }

  closeChrome() {
    this.chrome.close();
  }

  /** Starts the proxy if needed, stores the device's capture config and connects it, in one go. */
  async connectWith(r: ConnectRequest) {
    this.open();
    const devices = await this.adb.refresh();
    const dev = devices.find((d) => d.serial === r.serial);
    if (!dev || dev.state !== 'device') {
      const ready = devices.filter((d) => d.state === 'device').map((d) => d.serial);
      throw new Error(`Device ${r.serial} is not available (ready: ${ready.join(', ') || 'none'})`);
    }
    const packages = r.mode === 'all' ? [] : [...new Set((r.packages ?? []).map((x) => x.trim()).filter(Boolean))].sort();
    await this.saveDeviceConfig(r.serial, { packages, changedAt: Date.now(), legacyProxy: r.mode === 'proxy' || undefined });

    const decrypt = new Set((r.decrypt ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean));
    if (this.tlsPassthrough.some((h) => decrypt.has(h.toLowerCase()))) {
      await this.applyTlsPassthrough(this.tlsPassthrough.filter((h) => !decrypt.has(h.toLowerCase())));
    }
    for (const h of decrypt) this.tlsFailures.delete(h);

    await this.connectDevice(r.serial);
    if (!this.adb.isConnected(r.serial)) return;
    if (r.restartApps && packages.length) await this.adb.restartApps(r.serial, packages);
    this.pushState();
  }

  /** Interactive version of connectWith for the command palette. */
  async connectDevicePrompt() {
    const devices = (await this.adb.refresh()).filter((d) => d.state === 'device');
    if (!devices.length) throw new Error('No device connected over adb');
    const dev = await vscode.window.showQuickPick(
      devices.map((d) => ({ label: d.model ?? d.serial, description: d.serial, serial: d.serial })),
      { title: 'HTTP DevKit: device to connect' },
    );
    if (!dev) return;
    const current = this.deviceConfig(dev.serial);
    const mode = await vscode.window.showQuickPick(
      [
        { label: 'All apps', description: 'filter later in the panel or on the device', all: true },
        { label: 'Choose apps…', description: 'only the apps you pick', all: false },
      ],
      { title: 'Capture' },
    );
    if (!mode) return;
    let packages: string[] = [];
    if (!mode.all) {
      const all = await this.adb.listPackages(dev.serial, false);
      const picked = await vscode.window.showQuickPick(
        all.map((p) => ({ label: p, picked: current.packages.includes(p) })),
        { title: 'Apps to monitor', canPickMany: true, matchOnDescription: true },
      );
      if (!picked?.length) return;
      packages = picked.map((p) => p.label);
    }
    await this.connectWith({ serial: dev.serial, packages });
  }

  /** vscode://devproxy.http-devkit/connect?serial=…&packages=a,b&decrypt=h1,h2&restart=1 (no packages = all apps) */
  async handleUri(uri: vscode.Uri) {
    if (uri.path !== '/connect') throw new Error(`Unknown link ${uri.path}`);
    const q = new URLSearchParams(uri.query);
    const list = (k: string) => (q.get(k) ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const bool = (k: string) => (q.has(k) ? !['0', 'false', 'no'].includes(q.get(k)!.toLowerCase()) : undefined);
    const modeParam = q.get('mode');
    const r: ConnectRequest = {
      serial: q.get('serial') ?? '',
      mode: modeParam ?? undefined,
      packages: list('packages'),
      decrypt: list('decrypt'),
      restartApps: bool('restart'),
    };
    if (!r.serial) throw new Error('The link has no serial');
    // a link can come from anywhere: always confirm what it will change
    const what = [
      r.packages?.length && r.mode !== 'all' ? `capture only ${r.packages.join(', ')}` : 'capture all apps',
      r.decrypt?.length ? `decrypt again: ${r.decrypt.join(', ')}` : '',
      r.restartApps ? 'restart the apps' : '',
    ].filter(Boolean);
    const ok = await vscode.window.showInformationMessage(
      `HTTP DevKit: connect ${r.serial}?`,
      { modal: true, detail: what.map((w) => `• ${w}`).join('\n') },
      'Connect',
    );
    if (ok === 'Connect') await this.connectWith(r);
  }

  async startProxy() {
    try {
      const p = await this.proxyReady;
      p.setIgnoreUpstreamTlsErrors(cfg().get('ignoreUpstreamCertErrors', false));
      const port = await p.start(cfg().get('port', 8000));
      this.proxyError = undefined;
      this.adb.startPolling();
      await this.adb.reconnectAll(port, this.connectBase(p));
    } catch (e) {
      this.proxyError = (e as Error).message;
      this.toast('error', `Cannot start proxy: ${this.proxyError}`);
    }
    this.pushState();
  }

  async stopProxy() {
    this.chrome.close(); // it would have no network without the proxy
    await this.adb.disconnectAll();
    await this.proxy?.stop();
    this.pushState();
  }

  /** Emergency cleanup for devices left with a proxy after a crash. */
  async clearAllDeviceProxies() {
    const devices = await this.adb.refresh();
    for (const d of devices.filter((x) => x.state === 'device')) {
      if (this.adb.isConnected(d.serial)) await this.adb.disconnect(d.serial).catch(() => undefined);
      else await this.adb.clearProxy(d.serial).catch(() => undefined);
    }
    this.toast('info', `Cleared proxy on ${devices.length} device(s)`);
    this.pushState();
  }

  async exportCa() {
    const p = await this.proxyReady;
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(require('os').homedir(), 'devproxy-ca.crt')),
      filters: { Certificate: ['crt', 'pem'] },
    });
    if (target) {
      fs.copyFileSync(p.caCertPath, target.fsPath);
      this.toast('info', `CA saved to ${target.fsPath}`);
    }
  }

  open() {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    const distWeb = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', 'webview');
    const panel = vscode.window.createWebviewPanel('devproxy', 'HTTP DevKit', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [distWeb],
    });
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    const js = panel.webview.asWebviewUri(vscode.Uri.joinPath(distWeb, 'main.js'));
    const css = panel.webview.asWebviewUri(vscode.Uri.joinPath(distWeb, 'main.css'));
    panel.webview.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${panel.webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}"><title>HTTP DevKit</title></head>
<body><div id="root"></div><script type="module" nonce="${nonce}" src="${js}"></script></body></html>`;
    panel.webview.onDidReceiveMessage((m: ToExtension) => this.handle(m).catch((e) => this.toast('error', e.message)));
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.webviewReady = false;
      this.pending = [];
      this.screen.stop();
    });
    this.panel = panel;
    this.adb.startPolling();
  }

  private async handle(m: ToExtension) {
    switch (m.type) {
      case 'ready': {
        this.webviewReady = true;
        this.pushState();
        this.post({ type: 'exchanges', reset: true, upserts: this.store.all(), removed: [] });
        this.post({ type: 'paused', items: this.breakpoints.list() });
        const queued = this.pending;
        this.pending = [];
        for (const q of queued) this.post(q);
        break;
      }
      case 'startProxy':
        return this.startProxy();
      case 'stopProxy':
        return this.stopProxy();
      case 'clearTraffic':
        this.store.clear();
        break;
      case 'setCapturePaused':
        (await this.proxyReady).capturePaused = m.paused;
        this.pushState();
        break;
      case 'getDetail':
        this.post({ type: 'detail', exchange: this.store.getDetail(m.id) });
        break;
      case 'refreshDevices':
        await this.adb.refresh();
        this.pushState();
        break;
      case 'connectDevice':
        return this.connectDevice(m.serial);
      case 'listPackages':
        try {
          const packages = await this.adb.listPackages(m.serial, m.includeSystem);
          this.post({ type: 'packages', serial: m.serial, packages });
        } catch (e) {
          this.post({ type: 'packages', serial: m.serial, packages: [], error: (e as Error).message });
        }
        break;
      case 'setDeviceConfig':
        await this.saveDeviceConfig(m.serial, { ...m.config, changedAt: Date.now() });
        // apply right away when the device is already connected (also updates the mini app)
        if (this.adb.isConnected(m.serial)) await this.connectDevice(m.serial);
        break;
      case 'setTlsPassthrough':
        return this.applyTlsPassthrough(m.hosts);
      case 'screenStart':
        await this.screen.start(m.serial, m.mode, cfg().get('screenMaxSize', 1280));
        break;
      case 'screenStop':
        this.screen.stop();
        break;
      case 'screenInput':
        this.screen.input(m.input);
        break;
      case 'screenResync':
        this.screen.resync();
        break;
      case 'launchChrome':
        return this.launchChrome(m.url);
      case 'closeChrome':
        this.closeChrome();
        break;
      case 'clearTlsFailures':
        this.tlsFailures.clear();
        this.pushState();
        break;
      case 'installSystemCa': {
        const p = await this.proxyReady;
        const wasConnected = this.adb.isConnected(m.serial);
        this.toast('info', `Installing the DevProxy CA into the system store of ${m.serial} (adb root)…`);
        await this.adb.installSystemCa(m.serial, p.caCert);
        // `adb root` restarts adbd, which drops adb reverse: re-apply the connection
        if (wasConnected) await this.connectDevice(m.serial);
        this.tlsFailures.clear();
        this.toast(
          'info',
          `System CA installed on ${m.serial} (until reboot). Restart the apps you monitor so they reload their trust store.`,
        );
        this.pushState();
        break;
      }
      case 'restartApps': {
        let pkgs = this.adb.connection(m.serial)?.packages ?? this.deviceConfig(m.serial).packages;
        if (!pkgs.length) {
          // capturing all apps: restart the one on screen
          const fg = await this.adb.foregroundPackage(m.serial);
          if (!fg) throw new Error('Open the app to inspect on the device, then click Restart app');
          pkgs = [fg];
        }
        await this.adb.restartApps(m.serial, pkgs);
        this.toast('info', `Restarted ${pkgs.join(', ')}`);
        break;
      }
      case 'disconnectDevice':
        this.wanted.delete(m.serial);
        await this.adb.disconnect(m.serial);
        this.pushState();
        break;
      case 'clearDeviceProxy':
        await this.adb.clearProxy(m.serial);
        this.pushState();
        break;
      case 'installCert': {
        const p = await this.proxyReady;
        await this.adb.installCert(m.serial, p.caCertPath);
        void vscode.window.showInformationMessage(
          `CA pushed to ${DEVICE_CERT_PATH}. On the device: Settings → Security → Encryption & credentials → Install a certificate → CA certificate → Download/devproxy-ca.crt`,
          { modal: true },
        );
        break;
      }
      case 'saveRules':
        this.rules = m.rules;
        this.proxy?.setRules(this.rules);
        this.saveConfig();
        this.pushState();
        break;
      case 'saveBreakpoints':
        this.bps = m.breakpoints;
        this.breakpoints.setBreakpoints(this.bps);
        if (!this.bps.some((b) => b.enabled)) this.breakpoints.resumeAll();
        this.saveConfig();
        this.pushState();
        break;
      case 'resumeBreakpoint':
        this.breakpoints.resume(m.pauseId, m.result);
        break;
      case 'replay': {
        if (!this.proxy?.running) await this.startProxy();
        if (!this.proxy?.running) return;
        replay(m.request, this.proxy.port!, this.proxy.caCert)
          .then((status) => this.toast('info', `Replay finished: ${status}`))
          .catch((e) => this.toast('error', `Replay failed: ${e.message}`));
        break;
      }
      case 'copyCurl': {
        const c = toCurl(this.store, m.id);
        if (c) {
          await vscode.env.clipboard.writeText(c);
          this.toast('info', 'cURL copied to clipboard');
        }
        break;
      }
      case 'exportHar': {
        const target = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file(path.join(require('os').homedir(), `devproxy-${Date.now()}.har`)),
          filters: { HAR: ['har'] },
        });
        if (target) {
          fs.writeFileSync(target.fsPath, JSON.stringify(toHar(this.store), null, 2));
          this.toast('info', `Exported ${this.store.size()} exchanges`);
        }
        break;
      }
      case 'exportCa':
        return this.exportCa();
      case 'openDocs': {
        const doc = vscode.Uri.joinPath(this.ctx.extensionUri, 'docs', 'android-setup.md');
        await vscode.commands.executeCommand('markdown.showPreview', doc);
        break;
      }
    }
  }

  toggleScreen() {
    // opening the panel with this command means "show me the screen", not "toggle"
    const fresh = !this.panel || !this.panel.visible;
    this.open();
    this.post({ type: 'toggleScreen', show: fresh ? true : undefined });
  }

  async shutdown() {
    this.screen.stop();
    this.chrome.close();
    this.adb.stopPolling();
    await this.adb.disconnectAll();
    await this.proxy?.stop();
  }

  dispose() {
    clearInterval(this.companionTimer);
    this.statusBar.dispose();
    this.panel?.dispose();
  }
}
