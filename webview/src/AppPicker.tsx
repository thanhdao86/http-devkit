import { useEffect, useMemo, useState } from 'react';
import { send } from './vscode';

/** Modal listing the apps installed on a device, to choose which ones are monitored. */
export function AppPicker(props: {
  serial: string;
  deviceName: string;
  selected: string[];
  packages?: { list: string[]; error?: string };
  onSave: (packages: string[]) => void;
  onClose: () => void;
}) {
  const [includeSystem, setIncludeSystem] = useState(false);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState(() => new Set(props.selected));
  const [custom, setCustom] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    send({ type: 'listPackages', serial: props.serial, includeSystem });
  }, [props.serial, includeSystem]);

  useEffect(() => setLoading(false), [props.packages]);

  const list = useMemo(() => {
    const all = new Set([...(props.packages?.list ?? []), ...chosen]);
    const q = query.trim().toLowerCase();
    return [...all]
      .filter((p) => !q || p.toLowerCase().includes(q))
      .sort((a, b) => Number(chosen.has(b)) - Number(chosen.has(a)) || a.localeCompare(b));
  }, [props.packages, chosen, query]);

  const toggle = (p: string) => {
    const next = new Set(chosen);
    if (next.has(p)) next.delete(p);
    else next.add(p);
    setChosen(next);
  };

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>Apps to capture on {props.deviceName}</h3>
        <label className="check">
          <input type="checkbox" checked={chosen.size === 0} onChange={() => setChosen(new Set())} /> <b>All apps</b>
        </label>
        <div className="muted small">
          Or tick only the apps to capture: every other app keeps its normal network. You can also change this in the HTTP DevKit
          app on the device.
        </div>
        <div className="toolbar" style={{ padding: '8px 0', border: 'none' }}>
          <input className="grow" placeholder="Search package name…" value={query} autoFocus onChange={(e) => setQuery(e.target.value)} />
          <label className="check">
            <input type="checkbox" checked={includeSystem} onChange={(e) => setIncludeSystem(e.target.checked)} /> Show system apps
          </label>
        </div>
        {props.packages?.error && <div className="notice error">{props.packages.error}</div>}
        <div className="app-list">
          {loading && !props.packages && <div className="muted">Loading installed apps…</div>}
          {list.map((p) => (
            <label key={p} className={`app-row ${chosen.has(p) ? 'on' : ''}`}>
              <input type="checkbox" checked={chosen.has(p)} onChange={() => toggle(p)} />
              <span className="mono">{p}</span>
            </label>
          ))}
          {!loading && list.length === 0 && <div className="muted">No apps match.</div>}
        </div>
        <div className="inline" style={{ marginTop: 8 }}>
          <input
            className="grow mono"
            placeholder="Add package name manually, e.g. com.company.app.debug"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && custom.trim()) {
                setChosen(new Set([...chosen, custom.trim()]));
                setCustom('');
              }
            }}
          />
          <button
            className="secondary"
            disabled={!custom.trim()}
            onClick={() => {
              setChosen(new Set([...chosen, custom.trim()]));
              setCustom('');
            }}
          >
            Add
          </button>
        </div>
        <div className="modal-actions">
          <button onClick={() => props.onSave([...chosen].sort())}>Save ({chosen.size ? `${chosen.size} selected` : 'all apps'})</button>
          <button className="secondary" onClick={props.onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
