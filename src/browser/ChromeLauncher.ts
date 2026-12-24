import { ChildProcess, spawn } from 'child_process';
import { createHash, X509Certificate } from 'crypto';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Chromium-based browsers we know how to launch, in preference order. */
const CANDIDATES: Record<string, string[]> = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  ],
  win32: [
    path.join(process.env['PROGRAMFILES'] ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['LOCALAPPDATA'] ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser',
  ],
};

export function findChrome(configured?: string): string | undefined {
  if (configured?.trim()) return fs.existsSync(configured) ? configured : undefined;
  return (CANDIDATES[process.platform] ?? []).find((p) => p && fs.existsSync(p));
}

/** base64(sha256(SubjectPublicKeyInfo)) — the format of --ignore-certificate-errors-spki-list. */
export function spkiHash(certPem: string): string {
  const spki = new X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(spki).digest('base64');
}

export interface ChromeLaunchOptions {
  chromePath: string;
  proxyPort: number;
  caCertPem: string;
  profileDir: string;
  url?: string;
  extraArgs?: string[];
}

export function chromeArgs(o: ChromeLaunchOptions): string[] {
  return [
    `--user-data-dir=${o.profileDir}`,
    `--proxy-server=http://127.0.0.1:${o.proxyPort}`,
    // by default Chrome never proxies localhost; this keeps local dev servers visible too
    '--proxy-bypass-list=<-loopback>',
    // trust certificates issued by our CA in this profile only (needs a custom --user-data-dir)
    `--ignore-certificate-errors-spki-list=${spkiHash(o.caCertPem)}`,
    // hides the "unsupported command-line flag" banner caused by the flag above
    '--test-type',
    '--no-first-run',
    '--no-default-browser-check',
    // keep the traffic list about the page, not Chrome's own background chatter
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-domain-reliability',
    '--disable-sync',
    ...(o.extraArgs ?? []),
    o.url || 'about:blank',
  ];
}

/**
 * Starts a separate Chrome instance (own profile) that sends everything through the
 * proxy and trusts the HTTP DevKit CA, without installing the CA on the computer.
 */
export class ChromeLauncher extends EventEmitter {
  private proc?: ChildProcess;
  private port?: number;
  lastError?: string;

  get running() {
    return !!this.proc && this.proc.exitCode === null && !this.proc.killed;
  }

  get proxyPort() {
    return this.running ? this.port : undefined;
  }

  launch(o: ChromeLaunchOptions): void {
    if (this.running && this.port === o.proxyPort) {
      // same instance: just open the URL in it (Chrome forwards it to the running process)
      spawn(o.chromePath, [`--user-data-dir=${o.profileDir}`, o.url || 'about:blank'], { stdio: 'ignore' }).unref();
      return;
    }
    this.close();
    fs.mkdirSync(o.profileDir, { recursive: true });
    const proc = spawn(o.chromePath, chromeArgs(o), { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    proc.stderr?.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-2000)));
    proc.on('error', (e) => {
      this.lastError = e.message;
      this.emit('changed');
    });
    proc.on('exit', (code) => {
      if (this.proc !== proc) return;
      this.proc = undefined;
      // exit right away with an error usually means the profile is locked by another instance
      if (code) this.lastError = lastLine(err) || `Chrome exited with code ${code}`;
      this.emit('changed');
    });
    this.proc = proc;
    this.port = o.proxyPort;
    this.lastError = undefined;
    this.emit('changed');
  }

  close(): void {
    const p = this.proc;
    this.proc = undefined;
    if (p && p.exitCode === null) p.kill();
    this.emit('changed');
  }
}

function lastLine(s: string): string {
  return s.trim().split(/\r?\n/).filter((l) => !/^\[\d+:\d+/.test(l) || /ERROR/.test(l)).pop()?.slice(0, 300) ?? '';
}

export const defaultProfileDir = (storageDir: string) => path.join(storageDir || os.tmpdir(), 'chrome-profile');
