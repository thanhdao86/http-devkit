import { useState } from 'react';
import type { AppState } from '../../src/shared/protocol';
import type { DeviceConfig, DeviceInfo, TlsFailure } from '../../src/shared/types';
import { AppPicker } from './AppPicker';
import { send } from './vscode';

type PackagesMap = Record<string, { list: string[]; error?: string }>;

export function DevicesPanel({ state, packages }: { state: AppState; packages: PackagesMap }) {
  const port = state.proxy.port;
  const [picking, setPicking] = useState<DeviceInfo | null>(null);
  const [advanced, setAdvanced] = useState<string | null>(null);
  const configOf = (serial: string): DeviceConfig => state.deviceConfigs[serial] ?? { packages: [] };
  const saveConfig = (serial: string, config: DeviceConfig) => send({ type: 'setDeviceConfig', serial, config });

  return (
    <div className="panel">
      <div className="toolbar">
        <button className="secondary" onClick={() => send({ type: 'refreshDevices' })}>
          Refresh
        </button>
        <button className="secondary" onClick={() => send({ type: 'exportCa' })}>
          Export CA certificate
        </button>
        <button className="secondary" onClick={() => send({ type: 'openDocs' })}>
          Android setup guide
        </button>
      </div>

      <ChromeCard state={state} />

      {state.adbError && (
        <div className="notice error">
          adb error: {state.adbError}
          <div className="small">Set "devproxy.adbPath" in settings if adb is not on PATH / ANDROID_HOME.</div>
        </div>
      )}

      {state.devices.length === 0 && !state.adbError && (
        <div className="empty">
          No devices. Plug in a device with USB debugging enabled (or start an emulator) and accept the RSA prompt.
        </div>
      )}

      {state.devices.map((d) => {
        const config = configOf(d.serial);
        const vpnSupported = !d.sdkInt || d.sdkInt >= 29;
        const globalSet = !!d.proxySetting && d.proxySetting !== ':0' && d.proxySetting !== 'null';
        const stale = !d.connected && globalSet;
        const c = d.companion;
        const stoppedOnDevice = d.connected && d.connectedMode === 'vpn' && c && !c.running;
        const capturing = config.packages.length ? `${config.packages.length} selected app(s)` : 'all apps';
        const open = advanced === d.serial;
        return (
          <div key={d.serial} className={`card device ${d.connected ? 'connected' : ''}`}>
            <span className={`dot ${d.connected && !stoppedOnDevice ? 'on' : 'off'}`} />
            <div className="grow stack">
              <div>
                <b>{d.model ?? d.serial}</b> <span className="muted">{d.serial}</span>{' '}
                <span className="small muted">Android {d.androidVersion ?? '?'}</span>
              </div>
              {d.state !== 'device' ? (
                <div className="small warn-text">
                  state: {d.state}
                  {d.state === 'unauthorized' ? ' – accept the USB debugging prompt on the device' : ''}
                </div>
              ) : (
                <>
                  {d.connected && !stoppedOnDevice && (
                    <div className="small ok-text">
                      <b>
                        ✓ Capturing {d.connectedMode === 'proxy' ? 'apps that use the system proxy' : capturing} on :{port}
                      </b>
                    </div>
                  )}
                  {stoppedOnDevice && (
                    <div className="small warn-text">
                      Capture was stopped on the device (HTTP DevKit app). Click Connect to start it again.
                    </div>
                  )}
                  <div className="small muted">
                    Companion app:{' '}
                    {c ? `HTTP DevKit v${c.appVersion}${c.running ? ' · VPN running' : ''}` : vpnSupported ? 'installed automatically on Connect' : 'not supported (Android < 10, uses http_proxy)'}
                  </div>
                  <div className="small">
                    CA: <CaStatus c={c} connected={d.connected} />
                  </div>
                  {vpnSupported && (
                    <div className="inline wrap small">
                      <span>Apps: {config.packages.length ? '' : 'All apps'}</span>
                      {config.packages.map((p) => (
                        <span key={p} className="tag mono">
                          {p}
                          <button
                            className="icon tiny"
                            title="Remove"
                            onClick={() => saveConfig(d.serial, { ...config, packages: config.packages.filter((x) => x !== p) })}
                          >
                            ✕
                          </button>
                        </span>
                      ))}
                      <button className="link" onClick={() => setPicking(d)}>
                        Edit apps…
                      </button>
                    </div>
                  )}
                  {stale && (
                    <div className="small warn-text">
                      This device still has a global http_proxy but is not connected to HTTP DevKit – it may have no internet.
                      Open Advanced → Clear proxy.
                    </div>
                  )}
                  <div>
                    <button className="link small" onClick={() => setAdvanced(open ? null : d.serial)}>
                      Advanced {open ? '▾' : '▸'}
                    </button>
                  </div>
                  {open && (
                    <div className="inline wrap">
                      <button
                        className="secondary"
                        title="Root only (emulator Google APIs image / rooted device). Lasts until reboot; Connect re-installs it."
                        onClick={() => send({ type: 'installSystemCa', serial: d.serial })}
                      >
                        Install system CA (root)
                      </button>
                      <button
                        className="secondary"
                        title="Copies the CA to /sdcard/Download and opens the certificate settings (user CA)"
                        onClick={() => send({ type: 'installCert', serial: d.serial })}
                      >
                        Push user CA
                      </button>
                      {d.connected && (
                        <button
                          className="secondary"
                          title="Force-stop and relaunch the captured apps (or the foreground app when capturing all apps)"
                          onClick={() => send({ type: 'restartApps', serial: d.serial })}
                        >
                          Restart app(s)
                        </button>
                      )}
                      <button className="secondary" onClick={() => send({ type: 'clearDeviceProxy', serial: d.serial })}>
                        Clear proxy
                      </button>
                      <label
                        className="check small"
                        title="Use the global http_proxy instead of the VPN companion app. Only apps that honour the system proxy are captured."
                      >
                        <input
                          type="checkbox"
                          checked={!!config.legacyProxy || !vpnSupported}
                          disabled={!vpnSupported}
                          onChange={(e) => saveConfig(d.serial, { ...config, legacyProxy: e.target.checked })}
                        />{' '}
                        Legacy mode (global http_proxy, no companion app)
                      </label>
                    </div>
                  )}
                </>
              )}
            </div>
            {d.state === 'device' && (
              <div className="stack">
                {d.connected && !stoppedOnDevice ? (
                  <button className="secondary" onClick={() => send({ type: 'disconnectDevice', serial: d.serial })}>
                    Disconnect
                  </button>
                ) : (
                  <button onClick={() => send({ type: 'connectDevice', serial: d.serial })}>Connect</button>
                )}
              </div>
            )}
          </div>
        );
      })}

      {picking && (
        <AppPicker
          serial={picking.serial}
          deviceName={picking.model ?? picking.serial}
          selected={configOf(picking.serial).packages}
          packages={packages[picking.serial]}
          onClose={() => setPicking(null)}
          onSave={(pkgs) => {
            saveConfig(picking.serial, { ...configOf(picking.serial), packages: pkgs });
            setPicking(null);
          }}
        />
      )}

      <TlsPassthrough hosts={state.tlsPassthrough} failures={state.tlsFailures} />

      <div className="help">
        <h4>How it works</h4>
        <ol>
          <li>
            <b>Connect</b> installs (or updates) the small <b>HTTP DevKit</b> app on the device and grants it the VPN permission
            over adb – no prompt. Its VPN sends the TCP traffic of every app (or only the apps you pick) through{' '}
            <code>adb reverse tcp:{port ?? 'PORT'}</code> to HTTP DevKit, also for apps that ignore the proxy (Flutter/Dart).
            Requests are tagged with the app that made them.
          </li>
          <li>
            <b>CA</b>: on emulators and rooted devices the CA is installed as a <i>system</i> CA automatically on every Connect
            (also after a reboot). On other devices open the HTTP DevKit app: it checks whether the CA is trusted and shows the
            one-time steps to install it as a user CA (debug builds need network_security_config to trust user CAs).
          </li>
          <li>
            Pick apps here (<b>Edit apps…</b>) or in the HTTP DevKit app on the device – both stay in sync. Disconnect, stopping
            the proxy or closing the editor stops the VPN and restores the device.
          </li>
        </ol>
      </div>
    </div>
  );
}

function CaStatus({ c, connected }: { c?: DeviceInfo['companion']; connected: boolean }) {
  if (!c || !connected) return <span className="muted">checked on Connect</span>;
  switch (c.caTrusted) {
    case 'system':
      return <span className="ok-text">✓ trusted (system CA)</span>;
    case 'user':
      return <span className="ok-text">✓ trusted (user CA – debug builds with network_security_config)</span>;
    case 'none':
      return <span className="warn-text">⚠ not trusted – HTTPS can't be decrypted. Follow the steps in the HTTP DevKit app on the device.</span>;
    default:
      return <span className="muted">unknown</span>;
  }
}

/** Desktop Chrome in its own profile, proxied and trusting the CA via --ignore-certificate-errors-spki-list. */
function ChromeCard({ state }: { state: AppState }) {
  const [url, setUrl] = useState('');
  const c = state.chrome;
  const launch = () => send({ type: 'launchChrome', url: url.trim() || undefined });
  return (
    <div className={`card device ${c.running ? 'connected' : ''}`}>
      <div className="inline wrap">
        <b>🌐 Chrome (this computer)</b>
        {c.running ? (
          <span className="small">✓ intercepting on :{c.port}</span>
        ) : (
          <span className="muted small">{c.path ? c.path.split('/').pop() : 'not found'}</span>
        )}
      </div>
      <div className="inline wrap" style={{ marginTop: 6 }}>
        <input
          className="grow"
          placeholder="URL to open, e.g. https://staging.example.com (optional)"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && c.path && launch()}
        />
        <button onClick={launch} disabled={!c.path}>
          {c.running ? 'Open URL' : 'Launch Chrome'}
        </button>
        {c.running && (
          <button className="secondary" onClick={() => send({ type: 'closeChrome' })}>
            Close
          </button>
        )}
      </div>
      {c.error && <div className="notice error small">{c.error}</div>}
      <div className="muted small" style={{ marginTop: 4 }}>
        Opens a separate Chrome window (own profile, logins are kept) whose traffic all goes through HTTP DevKit and that
        trusts its CA – nothing is installed on this computer. Your normal Chrome is not affected.
        {!c.path && ' Set "devproxy.chromePath" if Chrome is installed elsewhere.'}
      </div>
    </div>
  );
}

/** Hosts tunnelled without decryption – learned automatically when an app rejects the CA. */
function TlsPassthrough({ hosts, failures }: { hosts: string[]; failures: TlsFailure[] }) {
  const [input, setInput] = useState('');
  const save = (list: string[]) => send({ type: 'setTlsPassthrough', hosts: list });
  const add = () => {
    if (!input.trim()) return;
    save([...hosts, input.trim()]);
    setInput('');
  };
  return (
    <div className="help">
      <h4>TLS failures ({failures.length})</h4>
      <div className="small">
        These hosts rejected the HTTP DevKit certificate, so their requests are <b>not captured</b>. If it is your app: install the
        system CA (Flutter/Dart, apps without network_security_config) or the user CA + network_security_config. If it is a
        system/third-party app you don't care about: pass it through so it keeps working.
      </div>
      {failures.length > 0 && (
        <table className="headers" style={{ margin: '6px 0' }}>
          <tbody>
            {failures.map((f) => (
              <tr key={f.host}>
                <td className="hv">{f.host}</td>
                <td className="muted small">
                  {f.cause} ×{f.count} · {new Date(f.lastSeen).toLocaleTimeString()}
                </td>
                <td>
                  <button className="link" onClick={() => save([...hosts, f.host])}>
                    pass through
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {failures.length > 0 && (
        <button className="link" onClick={() => send({ type: 'clearTlsFailures' })}>
          clear list
        </button>
      )}

      <h4>TLS pass-through (not decrypted)</h4>
      <div className="small">
        HTTPS to these hosts is tunnelled untouched (not decrypted, not shown), so apps that reject the CA keep working.
        Remove a host to decrypt it again.
      </div>
      <div className="inline wrap" style={{ margin: '6px 0' }}>
        {hosts.length === 0 && <span className="muted small">(none)</span>}
        {hosts.map((h) => (
          <span key={h} className="tag mono">
            {h}
            <button className="icon tiny" title="Decrypt this host again" onClick={() => save(hosts.filter((x) => x !== h))}>
              ✕
            </button>
          </span>
        ))}
        {hosts.length > 0 && (
          <button className="link" onClick={() => save([])}>
            clear all
          </button>
        )}
      </div>
      <div className="inline">
        <input
          className="grow mono"
          placeholder="Add host, wildcards allowed: *.google.com"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
        />
        <button className="secondary" disabled={!input.trim()} onClick={add}>
          Add
        </button>
      </div>
    </div>
  );
}
