import { execFile } from 'child_process';
import { EventEmitter } from 'events';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CaptureMode, CompanionState, DeviceInfo } from '../shared/types';

export const DEVICE_CERT_PATH = '/sdcard/Download/devproxy-ca.crt';
/** Companion app (android/) that applies a per-app proxy through a VPN. */
export const VPN_PKG = 'dev.devproxy.vpn';
/** Must match android:versionCode in android/AndroidManifest.xml; bump to force re-install. */
export const VPN_APP_VERSION = 6;

interface Connection {
  port: number;
  mode: CaptureMode;
  /** empty = all apps */
  packages: string[];
}

export interface ConnectOptions {
  /** apps to capture; empty = all apps */
  packages: string[];
  /** force the device-wide http_proxy instead of the VPN (always used below Android 10) */
  legacyProxy?: boolean;
  /** when the app selection was last changed on the desktop side (two-way sync) */
  selectionChangedAt?: number;
  /** path of the bundled companion APK */
  vpnApkPath: string;
  /** CA certificate (PEM): pushed to the device, installed as system CA when root is available */
  caPem?: string;
  /** default true: install the CA as system CA on emulators / rooted devices */
  autoSystemCa?: boolean;
}

/** What happened to the CA during connect, for the UI. */
export type CaSetup = 'system-installed' | 'system-present' | 'pushed' | 'skipped';

/** Parses the `DEVKIT_STATE {json}` line printed by the companion app's VpnService.dump(). */
export function parseCompanionState(dumpsys: string): CompanionState | undefined {
  const m = /DEVKIT_STATE (\{.*\})/.exec(dumpsys);
  if (!m) return undefined;
  try {
    const o = JSON.parse(m[1]);
    return {
      running: !!o.running,
      port: Number(o.port) || 0,
      packages: Array.isArray(o.packages) ? o.packages.map(String) : [],
      transparent: o.transparent !== false,
      selectionChangedAt: Number(o.selectionChangedAt) || 0,
      stoppedAt: Number(o.stoppedAt) || 0,
      startedAt: Number(o.startedAt) || 0,
      caTrusted: ['system', 'user', 'none'].includes(o.caTrusted) ? o.caTrusted : 'unknown',
      appVersion: Number(o.appVersion) || 0,
      error: typeof o.error === 'string' ? o.error : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Written by the companion app; adb shell can read it even when the app is not running. */
export const COMPANION_STATE_FILE = `/sdcard/Android/data/${'dev.devproxy.vpn'}/files/state.json`;

/** Live dumpsys line (service running) first, else the state file with running forced to false. */
export function parseCompanionOutput(out: string): CompanionState | undefined {
  const i = out.lastIndexOf('DEVKIT_FILE ');
  const live = parseCompanionState(i >= 0 ? out.slice(0, i) : out);
  if (live) return live;
  if (i < 0) return undefined;
  const file = parseCompanionState(out.slice(i).replace('DEVKIT_FILE ', 'DEVKIT_STATE '));
  return file && { ...file, running: false };
}

/** SHA-256 of the certificate (DER), lowercase hex – what the companion app compares. */
export function certSha256(certPem: string): string {
  return new crypto.X509Certificate(certPem).fingerprint256.replace(/:/g, '').toLowerCase();
}

const isUnset = (v?: string) => !v || v === ':0' || v === 'null';

/** Finds adb: explicit setting → ANDROID_HOME / ANDROID_SDK_ROOT → default SDK dirs → PATH. */
export function resolveAdbPath(configured?: string): string {
  if (configured && fs.existsSync(configured)) return configured;
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(os.homedir(), 'Library/Android/sdk'),
    path.join(os.homedir(), 'Android/Sdk'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android/Sdk'),
  ]
    .filter((d): d is string => !!d)
    .map((d) => path.join(d, 'platform-tools', exe));
  return candidates.find((c) => fs.existsSync(c)) ?? exe;
}

export function parseDevices(output: string): { serial: string; state: string; model?: string }[] {
  return output
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('*'))
    .map((l) => {
      const [serial, state, ...rest] = l.split(/\s+/);
      const model = rest.find((r) => r.startsWith('model:'))?.slice(6).replace(/_/g, ' ');
      return { serial, state, model };
    });
}

/**
 * Thin wrapper over the adb CLI: lists devices, routes a device's traffic to us
 * through `adb reverse` (device-wide proxy, or per-app via the companion VPN app),
 * pushes the CA cert and cleans up.
 */
export class AdbManager extends EventEmitter {
  private devices = new Map<string, DeviceInfo>();
  /** serial -> how we configured that device */
  private connected = new Map<string, Connection>();
  private pollTimer?: NodeJS.Timeout;
  private inflight?: Promise<DeviceInfo[]>;
  lastError?: string;

  constructor(private adbPath: string) {
    super();
  }

  setAdbPath(p: string) {
    this.adbPath = p;
  }

  run(args: string[], timeoutMs = 10_000): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(this.adbPath, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).toString().trim()));
        else resolve(stdout.toString());
      });
    });
  }

  private shell(serial: string, cmd: string[], timeoutMs?: number) {
    return this.run(['-s', serial, 'shell', ...cmd], timeoutMs);
  }

  list(): DeviceInfo[] {
    return [...this.devices.values()];
  }

  isConnected(serial: string) {
    return this.connected.has(serial);
  }

  connectedCount() {
    return this.connected.size;
  }

  startPolling(intervalMs = 2000) {
    if (this.pollTimer) return;
    void this.refresh();
    this.pollTimer = setInterval(() => void this.refresh(), intervalMs);
  }

  stopPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  /** Reloads the device list; a call made while one is in flight waits for that one. */
  refresh(): Promise<DeviceInfo[]> {
    this.inflight ??= this.doRefresh().finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private async doRefresh(): Promise<DeviceInfo[]> {
    try {
      const out = await this.run(['devices', '-l'], 5000);
      this.lastError = undefined;
      const seen = new Set<string>();
      let changed = false;
      for (const d of parseDevices(out)) {
        seen.add(d.serial);
        const prev = this.devices.get(d.serial);
        if (!prev || prev.state !== d.state) {
          // offline / rebooting: adb reverse and the VPN are gone, connect again when it is back
          if (prev?.state === 'device') this.connected.delete(d.serial);
          const info: DeviceInfo = {
            serial: d.serial,
            state: d.state,
            model: d.model ?? prev?.model,
            androidVersion: prev?.androidVersion,
            proxySetting: prev?.proxySetting,
            connected: this.connected.has(d.serial),
            connectedMode: this.connected.get(d.serial)?.mode,
          };
          if (d.state === 'device') await this.loadDetails(info);
          this.devices.set(d.serial, info);
          changed = true;
        }
      }
      for (const serial of [...this.devices.keys()]) {
        if (!seen.has(serial)) {
          this.devices.delete(serial);
          this.connected.delete(serial); // unplugged: reverse is gone anyway
          changed = true;
        }
      }
      if (changed) this.emit('changed');
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== this.lastError) {
        this.lastError = msg;
        this.emit('changed');
      }
    }
    return this.list();
  }

  private async loadDetails(info: DeviceInfo) {
    try {
      const [model, version, sdk, proxy] = await Promise.all([
        this.shell(info.serial, ['getprop', 'ro.product.model']),
        this.shell(info.serial, ['getprop', 'ro.build.version.release']),
        this.shell(info.serial, ['getprop', 'ro.build.version.sdk']),
        this.shell(info.serial, ['settings', 'get', 'global', 'http_proxy']),
      ]);
      info.model = model.trim() || info.model;
      info.androidVersion = version.trim();
      info.sdkInt = Number(sdk.trim()) || undefined;
      info.proxySetting = proxy.trim();
    } catch {
      /* device may still be booting */
    }
  }

  private async getGlobalProxy(serial: string): Promise<string> {
    return (await this.shell(serial, ['settings', 'get', 'global', 'http_proxy'])).trim();
  }

  private async updateProxySetting(serial: string) {
    const info = this.devices.get(serial);
    if (!info) return;
    info.proxySetting = await this.getGlobalProxy(serial).catch(() => '?');
    info.connected = this.connected.has(serial);
    info.connectedMode = this.connected.get(serial)?.mode;
    this.emit('changed');
  }

  /**
   * One-click connect:
   *  1. companion app installed/updated, VPN consent pre-granted (no dialog);
   *  2. CA: system CA on emulators / rooted devices (before adb reverse: `adb root` drops it),
   *     otherwise pushed to Download for the app's install guide;
   *  3. adb reverse + companion VPN for all apps (or `packages`), transparent relay.
   * Below Android 10 (or legacyProxy) the device-wide http_proxy is used instead.
   */
  async connect(serial: string, port: number, opts: ConnectOptions): Promise<{ ca: CaSetup }> {
    const prev = this.connected.get(serial);
    const sdk = this.devices.get(serial)?.sdkInt ?? 0;
    const legacy = !!opts.legacyProxy || (sdk > 0 && sdk < 29);

    await this.waitForBoot(serial);
    let ca: CaSetup = 'skipped';
    if (opts.caPem) ca = await this.setupCa(serial, opts.caPem, opts.autoSystemCa !== false);

    await this.run(['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`]);
    if (prev && prev.port !== port) {
      await this.run(['-s', serial, 'reverse', '--remove', `tcp:${prev.port}`]).catch(() => undefined);
    }

    if (legacy) {
      if (prev?.mode === 'vpn') await this.stopVpn(serial);
      await this.shell(serial, ['settings', 'put', 'global', 'http_proxy', `127.0.0.1:${port}`]);
      const check = await this.getGlobalProxy(serial);
      if (check !== `127.0.0.1:${port}`) throw new Error(`Device reports http_proxy=${check}`);
    } else {
      // a device-wide proxy would take precedence over the VPN
      if (!isUnset(await this.getGlobalProxy(serial))) {
        await this.shell(serial, ['settings', 'put', 'global', 'http_proxy', ':0']);
      }
      await this.ensureVpnApp(serial, opts.vpnApkPath);
      await this.startVpn(serial, port, opts.packages, opts);
    }
    this.connected.set(serial, { port, mode: legacy ? 'proxy' : 'vpn', packages: opts.packages });
    await this.updateProxySetting(serial);
    if (!legacy) await this.refreshCompanion(serial);
    return { ca };
  }

  /** adb sees an emulator / rebooting device long before package manager & activity manager are usable. */
  private async waitForBoot(serial: string, timeoutMs = 120_000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const v = (await this.shell(serial, ['getprop', 'sys.boot_completed']).catch(() => '')).trim();
      if (v === '1') return;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('Device did not finish booting');
  }

  /** Root possible without side effects to find out? (userdebug/eng builds, or `su`) */
  private async canRoot(serial: string): Promise<boolean> {
    if ((await this.shell(serial, ['id', '-u']).catch(() => '')).trim() === '0') return true;
    if ((await this.shell(serial, ['getprop', 'ro.debuggable']).catch(() => '')).trim() === '1') return true;
    return !!(await this.shell(serial, ['which', 'su']).catch(() => '')).trim();
  }

  private async setupCa(serial: string, caPem: string, autoSystem: boolean): Promise<CaSetup> {
    // always available on the device for the mini app's install guide / KeyChain
    const tmp = path.join(os.tmpdir(), `devkit-ca-${process.pid}.crt`);
    fs.writeFileSync(tmp, caPem);
    await this.run(['-s', serial, 'push', tmp, DEVICE_CERT_PATH], 20_000).catch(() => undefined);
    fs.rmSync(tmp, { force: true });
    if (!autoSystem) return 'pushed';
    const file = `/system/etc/security/cacerts/${subjectHashOld(caPem)}.0`;
    const present = (await this.shell(serial, ['ls', file]).catch(() => '')).includes(file);
    if (present) return 'system-present';
    if (!(await this.canRoot(serial))) return 'pushed';
    try {
      await this.installSystemCa(serial, caPem);
      return 'system-installed';
    } catch (e) {
      this.emit('warn', `${serial}: system CA not installed (${(e as Error).message.split('\n')[0]})`);
      return 'pushed';
    }
  }

  /**
   * Reads the companion app's state: live from its VPN service (dumpsys) when it runs, else from
   * the state file it leaves in Android/data (then running = false). undefined = app never ran.
   */
  async readCompanionState(serial: string): Promise<CompanionState | undefined> {
    const out = await this.shell(
      serial,
      [`dumpsys activity service ${VPN_PKG}/.ProxyVpnService; echo; echo -n 'DEVKIT_FILE '; cat ${COMPANION_STATE_FILE} 2>/dev/null`],
      10_000,
    ).catch(() => '');
    return parseCompanionOutput(out);
  }

  /** Updates DeviceInfo.companion; returns the state. */
  async refreshCompanion(serial: string): Promise<CompanionState | undefined> {
    const state = await this.readCompanionState(serial);
    const info = this.devices.get(serial);
    if (info && JSON.stringify(info.companion) !== JSON.stringify(state)) {
      info.companion = state;
      this.emit('changed');
    }
    return state;
  }

  /** Keeps reconnectAll() in sync when the app selection changed on the device. */
  setPackages(serial: string, packages: string[]) {
    const c = this.connected.get(serial);
    if (c) c.packages = packages;
  }

  /** Package of the app in the foreground (for "Restart app" when capturing all apps). */
  async foregroundPackage(serial: string): Promise<string | undefined> {
    const out = await this.shell(serial, ['dumpsys', 'activity', 'activities'], 10_000).catch(() => '');
    const m = /(?:mResumedActivity|topResumedActivity)[^\n]*?\s([\w.]+)\/[\w.$]+/.exec(out);
    return m && m[1] !== VPN_PKG ? m[1] : undefined;
  }

  async disconnect(serial: string): Promise<void> {
    const conn = this.connected.get(serial);
    this.connected.delete(serial);
    if (conn?.mode === 'vpn') await this.stopVpn(serial).catch(() => undefined);
    else await this.clearProxy(serial);
    if (conn) await this.run(['-s', serial, 'reverse', '--remove', `tcp:${conn.port}`]).catch(() => undefined);
    await this.updateProxySetting(serial);
  }

  /** Removes the global proxy and stops the companion VPN (also for devices left configured after a crash). */
  async clearProxy(serial: string): Promise<void> {
    await this.shell(serial, ['settings', 'put', 'global', 'http_proxy', ':0']);
    if (!this.connected.has(serial)) await this.stopVpn(serial).catch(() => undefined); // not installed = fine
    await this.updateProxySetting(serial);
  }

  /** Re-applies the connection for connected devices (needed after the proxy restarts on a new port). */
  async reconnectAll(port: number, base: Omit<ConnectOptions, 'packages' | 'legacyProxy'>) {
    for (const [serial, c] of [...this.connected.entries()]) {
      await this.connect(serial, port, { ...base, packages: c.packages, legacyProxy: c.mode === 'proxy' }).catch((e) =>
        this.emit('error', e),
      );
    }
  }

  connectedSerials(): string[] {
    return [...this.connected.keys()];
  }

  connection(serial: string): Connection | undefined {
    return this.connected.get(serial);
  }

  // ---------- per-app mode (companion VPN app) ----------

  /** Installed (non-system by default) package names, sorted. */
  async listPackages(serial: string, includeSystem: boolean): Promise<string[]> {
    const out = await this.shell(serial, ['pm', 'list', 'packages', ...(includeSystem ? [] : ['-3'])], 20_000);
    return out
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^package:/, ''))
      .filter((p) => p && p !== VPN_PKG)
      .sort();
  }

  /** Installs/updates the companion app and pre-grants VPN consent so no dialog is needed. */
  async ensureVpnApp(serial: string, apkPath: string): Promise<void> {
    const info = await this.shell(serial, ['dumpsys', 'package', VPN_PKG]).catch(() => '');
    const m = /versionCode=(\d+)/.exec(info);
    if (!m || Number(m[1]) < VPN_APP_VERSION) {
      if (!fs.existsSync(apkPath)) throw new Error(`Companion APK missing: ${apkPath} (run android/build.sh)`);
      await this.run(['-s', serial, 'install', '-r', '-g', apkPath], 120_000);
    }
    // Without this the user must accept the VPN dialog on the device once (still works, just manual).
    await this.shell(serial, ['appops', 'set', VPN_PKG, 'ACTIVATE_VPN', 'allow']).catch(() => undefined);
    await this.shell(serial, ['pm', 'grant', VPN_PKG, 'android.permission.POST_NOTIFICATIONS']).catch(() => undefined);
  }

  private async startVpn(serial: string, port: number, packages: string[], opts: ConnectOptions): Promise<void> {
    const args = ['am', 'start', '-n', `${VPN_PKG}/.ControlActivity`, '-a', `${VPN_PKG}.START`, '--ei', 'port', String(port)];
    // an empty --es value would be lost by the device shell: no extra = all apps
    if (packages.length) args.push('--es', 'packages', packages.join(','));
    args.push('--ez', 'transparent', 'true', '--es', 'caFile', DEVICE_CERT_PATH);
    if (opts.selectionChangedAt) args.push('--el', 'selectionChangedAt', String(opts.selectionChangedAt));
    if (opts.caPem) {
      const der = new crypto.X509Certificate(opts.caPem).raw.toString('base64');
      args.push('--es', 'caSha256', certSha256(opts.caPem), '--es', 'caDer', der);
    }
    await this.shell(serial, args);
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 300));
      const st = await this.readCompanionState(serial);
      if (st?.running && st.port === port) return;
      if (st?.error) throw new Error(`Companion VPN failed: ${st.error}`);
    }
    throw new Error(
      'Companion VPN did not start. Check the device: accept the VPN permission prompt if shown, then Connect again.',
    );
  }

  private async stopVpn(serial: string): Promise<void> {
    await this.shell(serial, ['am', 'start', '-n', `${VPN_PKG}/.ControlActivity`, '-a', `${VPN_PKG}.STOP`]);
  }

  /** Apps read their proxy when they start: force-stop and relaunch the selected ones. */
  async restartApps(serial: string, packages: string[]): Promise<void> {
    for (const p of packages) {
      await this.shell(serial, ['am', 'force-stop', p]).catch(() => undefined);
      await this.shell(serial, ['monkey', '-p', p, '-c', 'android.intent.category.LAUNCHER', '1']).catch(() => undefined);
    }
  }

  async disconnectAll(timeoutMs = 3000): Promise<void> {
    const serials = [...this.connected.keys()];
    await Promise.race([
      Promise.all(serials.map((s) => this.disconnect(s).catch(() => undefined))),
      new Promise((r) => setTimeout(r, timeoutMs)),
    ]);
  }

  /**
   * Pushes the CA to /sdcard/Download and opens the security settings.
   * Android 11+ does not allow installing CA certs via intent, so the user
   * finishes it: Settings → Security → Encryption & credentials → Install a certificate → CA certificate.
   */
  /**
   * Root only (emulator "Google APIs" images, or rooted devices with `su`): adds the CA to the
   * *system* trust store until the next reboot. Needed for apps that ignore user CAs, e.g.
   * Flutter/Dart, which reads /system/etc/security/cacerts directly. Android 14+ keeps system
   * CAs in the Conscrypt APEX, so the cert dir is also bind-mounted into zygote/app namespaces.
   * `adb root` restarts adbd, which drops `adb reverse` rules: callers must reconnect.
   */
  async installSystemCa(serial: string, certPem: string): Promise<void> {
    const hash = subjectHashOld(certPem);
    const dir = '/data/local/tmp/devproxy';
    const tmp = path.join(os.tmpdir(), `devproxy-${process.pid}-${Date.now()}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
      fs.writeFileSync(path.join(tmp, `${hash}.0`), certPem);
      fs.writeFileSync(path.join(tmp, 'install-ca.sh'), SYSTEM_CA_SCRIPT.replace(/__CERT__/g, `${dir}/${hash}.0`));
      const asRoot = await this.ensureRoot(serial);
      await this.shell(serial, ['mkdir', '-p', dir]);
      await this.run(['-s', serial, 'push', path.join(tmp, `${hash}.0`), `${dir}/${hash}.0`]);
      await this.run(['-s', serial, 'push', path.join(tmp, 'install-ca.sh'), `${dir}/install-ca.sh`]);
      const cmd = asRoot.length ? [...asRoot, `"sh ${dir}/install-ca.sh"`] : ['sh', `${dir}/install-ca.sh`];
      const out = await this.shell(serial, cmd, 60_000).catch((e: Error) => e.message);
      if (!out.includes('DEVPROXY_OK')) throw new Error(`System CA install failed:\n${out.slice(-800)}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** Returns the command prefix to run a shell line as root ([] when adbd itself is root). */
  private async ensureRoot(serial: string): Promise<string[]> {
    if ((await this.shell(serial, ['id', '-u'])).trim() === '0') return [];
    const r = await this.run(['-s', serial, 'root'], 15_000).catch((e: Error) => e.message);
    if (!/cannot run as root/i.test(r)) {
      await this.run(['-s', serial, 'wait-for-device'], 30_000);
      for (let i = 0; i < 20; i++) {
        const id = await this.shell(serial, ['id', '-u']).catch(() => '');
        if (id.trim() === '0') return [];
        await new Promise((res) => setTimeout(res, 500));
      }
    }
    const su = await this.shell(serial, ['su', '-c', 'id', '-u']).catch(() => '');
    if (su.trim() === '0') return ['su', '-c'];
    throw new Error(
      'Root is required to install a system CA. Use an emulator with a "Google APIs" image (not "Google Play"), or a rooted device.',
    );
  }

  async installCert(serial: string, certPath: string): Promise<void> {
    await this.run(['-s', serial, 'push', certPath, DEVICE_CERT_PATH], 20_000);
    await this.shell(serial, ['am', 'start', '-a', 'android.settings.SECURITY_SETTINGS']).catch(() => undefined);
  }
}

// ---------- system CA helpers ----------

/** Reads one DER TLV at `off`: returns [headerLength, contentLength]. */
function derLen(b: Buffer, off: number): [number, number] {
  const first = b[off + 1];
  if (first < 0x80) return [2, first];
  const n = first & 0x7f;
  let len = 0;
  for (let i = 0; i < n; i++) len = len * 256 + b[off + 2 + i];
  return [2 + n, len];
}

/** OpenSSL `x509 -subject_hash_old`: Android names system CA files `<hash>.0`. */
export function subjectHashOld(certPem: string): string {
  const der = Buffer.from(certPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  const [certH] = derLen(der, 0);
  const tbs = certH; // TBSCertificate SEQUENCE
  const [tbsH] = derLen(der, tbs);
  let off = tbs + tbsH;
  const skip = () => {
    const [h, l] = derLen(der, off);
    off += h + l;
  };
  if (der[off] === 0xa0) skip(); // [0] version
  skip(); // serialNumber
  skip(); // signature algorithm
  skip(); // issuer
  skip(); // validity
  const [h, l] = derLen(der, off);
  const subject = der.subarray(off, off + h + l);
  const md5 = crypto.createHash('md5').update(subject).digest();
  return md5.readUInt32LE(0).toString(16).padStart(8, '0');
}

const SYSTEM_CA_SCRIPT = `set -e
CERT=__CERT__
SYS=/system/etc/security/cacerts
APEX=/apex/com.android.conscrypt/cacerts
TMP=/data/local/tmp/devproxy/ca-copy
rm -rf $TMP && mkdir -p -m 700 $TMP
if [ -d $APEX ]; then cp $APEX/* $TMP/; else cp $SYS/* $TMP/; fi
if ! mount | grep -q " $SYS type tmpfs"; then
  mount -t tmpfs tmpfs $SYS
fi
cp $TMP/* $SYS/ 2>/dev/null || true
cp $CERT $SYS/
chown root:root $SYS/*
chmod 644 $SYS/*
chcon u:object_r:system_file:s0 $SYS $SYS/*
if [ -d $APEX ]; then
  for Z in $(pidof zygote) $(pidof zygote64); do
    nsenter --mount=/proc/$Z/ns/mnt -- /bin/mount --bind $SYS $APEX || true
    for PID in $(ps -o PID -P $Z | grep -v PID); do
      nsenter --mount=/proc/$PID/ns/mnt -- /bin/mount --bind $SYS $APEX 2>/dev/null &
    done
  done
  wait
fi
rm -rf $TMP
echo DEVPROXY_OK
`;
