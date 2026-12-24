import { useEffect, useRef, useState } from 'react';
import type { Breakpoint } from '../../src/shared/types';
import { newId } from '../../src/shared/types';
import { MatcherEditor } from './RulesPanel';
import { send } from './vscode';

export function BreakpointsPanel(props: { breakpoints: Breakpoint[] }) {
  // Local copy + debounced save, so typing in the URL field is not disturbed by the round-trip.
  const [breakpoints, setLocal] = useState(props.breakpoints);
  const lastSent = useRef(JSON.stringify(props.breakpoints));
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    const s = JSON.stringify(props.breakpoints);
    if (s !== lastSent.current) {
      lastSent.current = s;
      setLocal(props.breakpoints);
    }
  }, [props.breakpoints]);
  const save = (list: Breakpoint[]) => {
    setLocal(list);
    lastSent.current = JSON.stringify(list);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => send({ type: 'saveBreakpoints', breakpoints: list }), 300);
  };
  const update = (id: string, patch: Partial<Breakpoint>) => save(breakpoints.map((b) => (b.id === id ? { ...b, ...patch } : b)));

  return (
    <div className="panel">
      <div className="toolbar">
        <button
          onClick={() =>
            save([...breakpoints, // starts disabled: an empty pattern would pause every request
            { id: newId(), enabled: false, matcher: { urlPattern: '' }, onRequest: true, onResponse: false }])
          }
        >
          + New breakpoint
        </button>
        <button className="secondary" onClick={() => save(breakpoints.map((b) => ({ ...b, enabled: false })))}>
          Disable all
        </button>
        <span className="muted small">
          Matching requests pause until you resume them (auto-resume after the configured timeout). Rules run before breakpoints.
        </span>
      </div>
      {breakpoints.length === 0 && <div className="empty">No breakpoints. Add one here or from a captured request.</div>}
      {breakpoints.map((b) => (
        <div key={b.id} className={`card ${b.enabled ? '' : 'disabled'}`}>
          <input type="checkbox" checked={b.enabled} onChange={(e) => update(b.id, { enabled: e.target.checked })} title="Enabled" />
          <div className="grow">
            <MatcherEditor value={b.matcher} onChange={(matcher) => update(b.id, { matcher })} />
          </div>
          <label className="check">
            <input type="checkbox" checked={b.onRequest} onChange={(e) => update(b.id, { onRequest: e.target.checked })} /> Request
          </label>
          <label className="check">
            <input type="checkbox" checked={b.onResponse} onChange={(e) => update(b.id, { onResponse: e.target.checked })} /> Response
          </label>
          <button className="icon" onClick={() => save(breakpoints.filter((x) => x.id !== b.id))} title="Delete">
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
