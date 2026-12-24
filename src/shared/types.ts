// Types shared by the extension host and the webview. Keep this file free of
// Node / vscode imports so the webview bundle can use it too.

export type HeaderMap = Record<string, string | string[] | undefined>;

export interface Matcher {
  /** HTTP method, e.g. "GET". Empty/undefined = any method. */
  method?: string;
  /**
   * URL pattern. Plain text = "URL contains"; with `*` = glob over the full URL;
   * with isRegex = JavaScript regular expression. Empty = any URL.
   */
  urlPattern?: string;
  isRegex?: boolean;
}

export type RuleAction =
  | { type: 'delay'; ms: number }
  | { type: 'setRequestHeader'; name: string; value: string }
  | { type: 'removeRequestHeader'; name: string }
  | { type: 'rewriteUrl'; find: string; replace: string; isRegex?: boolean }
  | { type: 'replaceRequestBody'; find?: string; replace: string }
  | { type: 'mockResponse'; status: number; headers: string; body: string }
  | { type: 'fail'; mode: 'close' | 'reset' }
  | { type: 'setResponseStatus'; status: number }
  | { type: 'setResponseHeader'; name: string; value: string }
  | { type: 'replaceResponseBody'; find?: string; replace: string };

export type RuleActionType = RuleAction['type'];

export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  matcher: Matcher;
  actions: RuleAction[];
}

export interface Breakpoint {
  id: string;
  enabled: boolean;
  matcher: Matcher;
  onRequest: boolean;
  onResponse: boolean;
}

export type ExchangeState = 'pending' | 'paused' | 'completed' | 'aborted';

export interface ExchangeSummary {
  id: string;
  seq: number;
  method: string;
  url: string;
  host: string;
  path: string;
  protocol: string;
  status?: number;
  state: ExchangeState;
  startTime: number;
  durationMs?: number;
  reqSize: number;
  resSize?: number;
  contentType?: string;
  /** e.g. "mock: Login rule", "breakpoint", "modified", "replay" */
  tags: string[];
}

export interface BodyView {
  /** utf8 text, or base64 when `encoding` is base64 (binary data) */
  data: string;
  encoding: 'utf8' | 'base64';
  size: number;
  truncated: boolean;
}

export interface ExchangeDetail extends ExchangeSummary {
  httpVersion?: string;
  reqHeaders: HeaderMap;
  reqBody?: BodyView;
  statusMessage?: string;
  resHeaders?: HeaderMap;
  resBody?: BodyView;
  error?: string;
}

/** Editable request as shown in breakpoint / replay editors. */
export interface EditableRequest {
  method: string;
  url: string;
  headers: HeaderMap;
  body: string;
}

export interface EditableResponse {
  statusCode: number;
  statusMessage?: string;
  headers: HeaderMap;
  body: string;
}

export interface PausedItem {
  pauseId: string;
  exchangeId: string;
  phase: 'request' | 'response';
  request: EditableRequest;
  response?: EditableResponse;
  pausedAt: number;
}

export type RequestBreakpointResult =
  | { action: 'continue'; request?: EditableRequest }
  | { action: 'respond'; response: EditableResponse }
  | { action: 'abort' };

export type ResponseBreakpointResult =
  | { action: 'continue'; response?: EditableResponse }
  | { action: 'abort' };

export type BreakpointResult = RequestBreakpointResult | ResponseBreakpointResult;

/**
 * How a connected device is intercepted:
 *  - 'vpn':   companion app VPN, transparent relay for all apps or the selected ones (Android 10+)
 *  - 'proxy': legacy device-wide `settings global http_proxy` (older devices / opt-in)
 */
export type CaptureMode = 'vpn' | 'proxy';

export interface DeviceConfig {
  /** apps to capture; empty = all apps */
  packages: string[];
  /** when the selection was last changed (panel or mini app) – the newer side wins when syncing */
  changedAt?: number;
  /** use the device-wide http_proxy instead of the VPN (Android < 10 always does) */
  legacyProxy?: boolean;
}

/** Older saved configs: { mode: 'all' | 'apps', packages, transparent }. */
export function migrateDeviceConfig(c: unknown): DeviceConfig {
  const o = (c ?? {}) as { mode?: string; packages?: unknown; changedAt?: number; legacyProxy?: boolean };
  const packages = Array.isArray(o.packages) ? o.packages.map(String) : [];
  // old 'all' = device-wide proxy for every app → now the VPN for every app
  if (o.mode === 'all') return { packages: [] };
  if (o.mode === 'apps') return { packages };
  return { packages, changedAt: o.changedAt, legacyProxy: o.legacyProxy || undefined };
}

/** Reported by the companion app (`DEVKIT_STATE`), read over adb. */
export interface CompanionState {
  running: boolean;
  port: number;
  /** empty = all apps */
  packages: string[];
  transparent: boolean;
  selectionChangedAt: number;
  /** set when capture was stopped on the device (Disconnect / notification Stop / VPN revoked) */
  stoppedAt: number;
  /** last start, same (device) clock as stoppedAt */
  startedAt: number;
  /** is the HTTP DevKit CA trusted, and from which store */
  caTrusted: 'system' | 'user' | 'none' | 'unknown';
  appVersion: number;
  error?: string;
}

/** A host whose TLS handshake with HTTP DevKit failed (the app does not trust the CA). */
export interface TlsFailure {
  host: string;
  cause: string;
  count: number;
  lastSeen: number;
}

export interface DeviceInfo {
  serial: string;
  state: string; // device | unauthorized | offline
  model?: string;
  androidVersion?: string;
  sdkInt?: number;
  /** mode actually applied while connected */
  connectedMode?: CaptureMode;
  /** companion app state while its VPN runs */
  companion?: CompanionState;
  /** current value of `settings get global http_proxy` */
  proxySetting?: string;
  connected: boolean;
}

export interface ProxyStatus {
  running: boolean;
  port?: number;
  error?: string;
  caPath?: string;
}

// ---- header text helpers (used by editors) ----

export function headersToText(headers: HeaderMap | undefined): string {
  if (!headers) return '';
  const lines: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
  }
  return lines.join('\n');
}

export function textToHeaders(text: string): HeaderMap {
  const out: HeaderMap = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const idx = line.indexOf(':', line.startsWith(':') ? 1 : 0); // allow HTTP/2 pseudo headers
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    const prev = out[name];
    if (prev === undefined) out[name] = value;
    else out[name] = Array.isArray(prev) ? [...prev, value] : [prev, value];
  }
  return out;
}

export function newId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}
