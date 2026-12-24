import { useEffect, useMemo, useRef, useState } from 'react';
import type { Breakpoint, ExchangeDetail, ExchangeSummary, Rule } from '../../src/shared/types';
import { newId } from '../../src/shared/types';
import { ExchangeDetailView } from './ExchangeDetail';
import { send } from './vscode';

const ROW_H = 24;

function statusClass(e: ExchangeSummary) {
  if (e.state === 'aborted') return 'st-err';
  if (e.state === 'paused') return 'st-paused';
  if (!e.status) return 'st-pending';
  if (e.status >= 500) return 'st-err';
  if (e.status >= 400) return 'st-warn';
  if (e.status >= 300) return 'st-redirect';
  return 'st-ok';
}

function fmtSize(n?: number) {
  if (n === undefined) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function matchesFilter(e: ExchangeSummary, f: string) {
  if (!f) return true;
  const terms = f.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${e.method} ${e.url} ${e.status ?? ''} ${e.state} ${e.tags.join(' ')} ${e.contentType ?? ''}`.toLowerCase();
  return terms.every((t) => (t.startsWith('-') ? !hay.includes(t.slice(1)) : hay.includes(t)));
}

export function TrafficView(props: {
  exchanges: Map<string, ExchangeSummary>;
  version: number;
  selected: string | null;
  detail: ExchangeDetail | null;
  onSelect: (id: string | null) => void;
  capturePaused: boolean;
  breakpoints: Breakpoint[];
  onCreateRule: (r: Rule) => void;
}) {
  const { exchanges, version, selected, detail, onSelect } = props;
  const [filter, setFilter] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(400);
  const [follow, setFollow] = useState(true);
  const listRef = useRef<HTMLDivElement>(null);

  const rows = useMemo(
    () => [...exchanges.values()].filter((e) => matchesFilter(e, filter)).sort((a, b) => a.seq - b.seq),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [version, filter],
  );

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (follow && el) el.scrollTop = el.scrollHeight;
  }, [rows.length, follow]);

  // keyboard navigation
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea, select')) return;
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const idx = rows.findIndex((r) => r.id === selected);
      const next = rows[Math.max(0, Math.min(rows.length - 1, idx + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (next) {
        onSelect(next.id);
        const el = listRef.current;
        const i = rows.indexOf(next);
        if (el && (i * ROW_H < el.scrollTop || (i + 1) * ROW_H > el.scrollTop + el.clientHeight))
          el.scrollTop = i * ROW_H - el.clientHeight / 2;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [rows, selected, onSelect]);

  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - 10);
  const end = Math.min(rows.length, Math.ceil((scrollTop + height) / ROW_H) + 10);

  const addBreakpointFor = (url: string) => {
    let pattern = url;
    try {
      const u = new URL(url);
      pattern = `${u.host}${u.pathname}`;
    } catch {
      /* keep */
    }
    send({
      type: 'saveBreakpoints',
      breakpoints: [
        ...props.breakpoints,
        { id: newId(), enabled: true, matcher: { urlPattern: pattern }, onRequest: true, onResponse: true },
      ],
    });
  };

  return (
    <div className="traffic">
      <div className="toolbar">
        <input
          className="filter"
          placeholder="Filter: text, status, method, tag…  (prefix - to exclude, e.g. -png)"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <label className="check">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Auto-scroll
        </label>
        <button className="secondary" onClick={() => send({ type: 'setCapturePaused', paused: !props.capturePaused })}>
          {props.capturePaused ? '▶ Resume capture' : '⏸ Pause capture'}
        </button>
        <button className="secondary" onClick={() => send({ type: 'clearTraffic' })}>
          Clear
        </button>
        <button className="secondary" onClick={() => send({ type: 'exportHar' })}>
          Export HAR
        </button>
      </div>
      <div className={`split ${selected ? 'with-detail' : ''}`}>
        <div className="table">
          <div className="thead row">
            <span className="c-num">#</span>
            <span className="c-method">Method</span>
            <span className="c-status">Status</span>
            <span className="c-host">Host</span>
            <span className="c-path">Path</span>
            <span className="c-size">Size</span>
            <span className="c-time">Time</span>
          </div>
          <div
            className="tbody"
            ref={listRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              setScrollTop(el.scrollTop);
              const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < ROW_H * 2;
              if (follow !== atBottom) setFollow(atBottom);
            }}
          >
            {rows.length === 0 && (
              <div className="empty">
                No traffic yet. Start the proxy, then connect an Android device in the <b>Devices</b> tab.
              </div>
            )}
            <div style={{ height: rows.length * ROW_H, position: 'relative' }}>
              {rows.slice(start, end).map((e, i) => (
                <div
                  key={e.id}
                  className={`row ${e.id === selected ? 'selected' : ''} ${statusClass(e)}`}
                  style={{ position: 'absolute', top: (start + i) * ROW_H, height: ROW_H, left: 0, right: 0 }}
                  onClick={() => onSelect(e.id === selected ? null : e.id)}
                  title={e.url}
                >
                  <span className="c-num">{e.seq}</span>
                  <span className={`c-method m-${e.method.toLowerCase()}`}>{e.method}</span>
                  <span className="c-status">
                    {e.state === 'paused' ? '⏸' : e.state === 'aborted' ? '✕' : (e.status ?? '…')}
                  </span>
                  <span className="c-host">{e.host}</span>
                  <span className="c-path">
                    {e.path}
                    {e.tags.map((t) => (
                      <span key={t} className="tag">
                        {t}
                      </span>
                    ))}
                  </span>
                  <span className="c-size">{fmtSize(e.resSize)}</span>
                  <span className="c-time">{e.durationMs !== undefined ? `${e.durationMs} ms` : ''}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
        {selected && (
          <ExchangeDetailView
            detail={detail}
            onClose={() => onSelect(null)}
            onBreakpoint={addBreakpointFor}
            onCreateRule={props.onCreateRule}
          />
        )}
      </div>
    </div>
  );
}
