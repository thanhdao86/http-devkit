import type { ScreenConfig, ScreenInput } from './screen';
import type {
  Breakpoint,
  DeviceConfig,
  TlsFailure,
  BreakpointResult,
  DeviceInfo,
  EditableRequest,
  ExchangeDetail,
  ExchangeSummary,
  PausedItem,
  ProxyStatus,
  Rule,
} from './types';

/** Messages sent from the webview to the extension host. */
export type ToExtension =
  | { type: 'ready' }
  | { type: 'startProxy' }
  | { type: 'stopProxy' }
  | { type: 'clearTraffic' }
  | { type: 'setCapturePaused'; paused: boolean }
  | { type: 'getDetail'; id: string }
  | { type: 'refreshDevices' }
  | { type: 'connectDevice'; serial: string }
  | { type: 'disconnectDevice'; serial: string }
  | { type: 'clearDeviceProxy'; serial: string }
  | { type: 'installCert'; serial: string }
  | { type: 'listPackages'; serial: string; includeSystem: boolean }
  | { type: 'setDeviceConfig'; serial: string; config: DeviceConfig }
  | { type: 'restartApps'; serial: string }
  | { type: 'setTlsPassthrough'; hosts: string[] }
  | { type: 'installSystemCa'; serial: string }
  | { type: 'screenStart'; serial: string; mode: 'h264' | 'png' }
  | { type: 'screenStop' }
  | { type: 'screenResync' }
  | { type: 'screenInput'; input: ScreenInput }
  | { type: 'clearTlsFailures' }
  | { type: 'launchChrome'; url?: string }
  | { type: 'closeChrome' }
  | { type: 'saveRules'; rules: Rule[] }
  | { type: 'saveBreakpoints'; breakpoints: Breakpoint[] }
  | { type: 'resumeBreakpoint'; pauseId: string; result: BreakpointResult }
  | { type: 'replay'; request: EditableRequest }
  | { type: 'copyCurl'; id: string }
  | { type: 'exportHar' }
  | { type: 'exportCa' }
  | { type: 'openDocs' };

export interface AppState {
  proxy: ProxyStatus;
  devices: DeviceInfo[];
  /** per-device capture configuration, keyed by serial */
  deviceConfigs: Record<string, DeviceConfig>;
  rules: Rule[];
  breakpoints: Breakpoint[];
  capturePaused: boolean;
  /** hosts tunnelled without decryption (apps that reject the DevProxy CA) */
  tlsPassthrough: string[];
  /** recent TLS handshake failures, newest first */
  tlsFailures: TlsFailure[];
  adbError?: string;
  /** desktop Chrome launched through the proxy */
  chrome: { path?: string; running: boolean; port?: number; error?: string };
}

/** Messages sent from the extension host to the webview. */
export type ToWebview =
  | { type: 'state'; state: AppState }
  | { type: 'exchanges'; reset: boolean; upserts: ExchangeSummary[]; removed: string[] }
  | { type: 'detail'; exchange: ExchangeDetail | null }
  | { type: 'paused'; items: PausedItem[] }
  | { type: 'packages'; serial: string; packages: string[]; error?: string }
  | { type: 'toast'; level: 'info' | 'warn' | 'error'; text: string }
  | { type: 'screenConfig'; config: ScreenConfig }
  | { type: 'screenFrame'; data: Uint8Array; key: boolean }
  | { type: 'screenImage'; data: Uint8Array }
  | { type: 'screenStatus'; state: string; error?: string }
  | { type: 'toggleScreen'; show?: boolean };
