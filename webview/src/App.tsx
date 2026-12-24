import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppState, ToWebview } from '../../src/shared/protocol';
import type { EditableRequest, ExchangeDetail, ExchangeSummary, PausedItem, Rule } from '../../src/shared/types';
import { BreakpointsPanel } from './BreakpointsPanel';
import { DevicesPanel } from './DevicesPanel';
import { PausedBanner } from './PausedEditor';
import { RulesPanel } from './RulesPanel';
import { TrafficView } from './TrafficView';
import { ScreenPanel } from './ScreenPanel';
import { loadUi, saveUi, send } from './vscode';

type Tab = 'traffic' | 'rules' | 'breakpoints' | 'devices';

interface Toast {
  id: number;
  level: 'info' | 'warn' | 'error';
  text: string;
}

export interface ReplayDraft {
  request: EditableRequest;
}

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const exchanges = useRef(new Map<string, ExchangeSummary>());
  const [version, setVersion] = useState(0);
  const [detail, setDetail] = useState<ExchangeDetail | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [paused, setPaused] = useState<PausedItem[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [tab, setTab] = useState<Tab>('traffic');
  const ui = loadUi();
  const [showScreen, setShowScreen] = useState(!!ui.showScreen);
  const [screenWidth, setScreenWidth] = useState(ui.screenWidth ?? 360);
  const [screenSerial, setScreenSerial] = useState<string | null>(ui.screenSerial ?? null);
  const toggleScreen = useCallback((v?: boolean) => {
    setShowScreen((cur) => {
      const next = v ?? !cur;
      saveUi({ showScreen: next });
      return next;
    });
  }, []);
  const [ruleDraft, setRuleDraft] = useState<Rule | null>(null);
  const [packages, setPackages] = useState<Record<string, { list: string[]; error?: string }>>({});
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;

  useEffect(() => {
    const onMsg = (e: MessageEvent<ToWebview>) => {
      const m = e.data;
      switch (m.type) {
        case 'state':
          setState(m.state);
          break;
        case 'exchanges': {
          const map = exchanges.current;
          if (m.reset) map.clear();
          for (const id of m.removed) map.delete(id);
          for (const ex of m.upserts) map.set(ex.id, ex);
          setVersion((v) => v + 1);
          // keep the open detail fresh while the exchange completes
          const sel = selectedRef.current;
          if (sel && m.upserts.some((u) => u.id === sel)) send({ type: 'getDetail', id: sel });
          if (sel && (m.reset || m.removed.includes(sel))) {
            setSelected(null);
            setDetail(null);
          }
          break;
        }
        case 'detail':
          if (m.exchange && m.exchange.id === selectedRef.current) setDetail(m.exchange);
          break;
        case 'paused':
          setPaused(m.items);
          break;
        case 'packages':
          setPackages((p) => ({ ...p, [m.serial]: { list: m.packages, error: m.error } }));
          break;
        case 'toggleScreen':
          toggleScreen(m.show);
          break;
        case 'toast': {
          const id = Date.now() + Math.random();
          setToasts((t) => [...t.slice(-3), { id, level: m.level, text: m.text }]);
          setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), m.level === 'info' ? 3500 : 9000);
          break;
        }
      }
    };
    window.addEventListener('message', onMsg);
    send({ type: 'ready' });
    return () => window.removeEventListener('message', onMsg);
  }, []);

  const select = useCallback((id: string | null) => {
    setSelected(id);
    setDetail(null);
    if (id) send({ type: 'getDetail', id });
  }, []);

  const createRule = useCallback((rule: Rule) => {
    setRuleDraft(rule);
    setTab('rules');
  }, []);

  if (!state) return <div className="loading">Loading HTTP DevKit…</div>;

  const connected = state.devices.filter((d) => d.connected).length;
  const proxyLabel = state.proxy.running ? `Running on :${state.proxy.port}` : 'Stopped';

  return (
    <div className="app">
      <header className="topbar">
        <div className="tabs">
          {(['traffic', 'rules', 'breakpoints', 'devices'] as Tab[]).map((t) => (
            <button key={t} className={`tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>
              {t === 'traffic' && `Traffic (${exchanges.current.size})`}
              {t === 'rules' && `Rules (${state.rules.filter((r) => r.enabled).length}/${state.rules.length})`}
              {t === 'breakpoints' && `Breakpoints (${state.breakpoints.filter((b) => b.enabled).length})`}
              {t === 'devices' && `Devices (${connected}/${state.devices.length})`}
            </button>
          ))}
        </div>
        <div className="proxy-status">
          <button
            className={`secondary ${showScreen ? 'pressed' : ''}`}
            title="Show/hide the device screen (⌘⌥S)"
            onClick={() => toggleScreen()}
          >
            📱 Screen
          </button>
          <span className={`dot ${state.proxy.running ? 'on' : 'off'}`} />
          <span>{proxyLabel}</span>
          {state.proxy.running ? (
            <button className="secondary" onClick={() => send({ type: 'stopProxy' })}>
              Stop
            </button>
          ) : (
            <button onClick={() => send({ type: 'startProxy' })}>Start proxy</button>
          )}
        </div>
      </header>

      {paused.length > 0 && <PausedBanner items={paused} />}

      <div className="workspace">
      <main className="content">
        {tab === 'traffic' && (
          <TrafficView
            exchanges={exchanges.current}
            version={version}
            selected={selected}
            detail={detail}
            onSelect={select}
            capturePaused={state.capturePaused}
            breakpoints={state.breakpoints}
            onCreateRule={createRule}
          />
        )}
        {tab === 'rules' && <RulesPanel rules={state.rules} draft={ruleDraft} onDraftConsumed={() => setRuleDraft(null)} />}
        {tab === 'breakpoints' && <BreakpointsPanel breakpoints={state.breakpoints} />}
        {tab === 'devices' && <DevicesPanel state={state} packages={packages} />}
      </main>
      {showScreen && (
        <>
          <div
            className="resizer"
            title="Drag to resize"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              const startX = e.clientX;
              const startW = screenWidth;
              const move = (ev: PointerEvent) =>
                setScreenWidth(Math.max(220, Math.min(window.innerWidth * 0.7, startW + (startX - ev.clientX))));
              const up = (ev: PointerEvent) => {
                window.removeEventListener('pointermove', move);
                window.removeEventListener('pointerup', up);
                saveUi({ screenWidth: Math.max(220, Math.min(window.innerWidth * 0.7, startW + (startX - ev.clientX))) });
              };
              window.addEventListener('pointermove', move);
              window.addEventListener('pointerup', up);
            }}
          />
          <aside className="screen-aside" style={{ width: screenWidth }}>
            <ScreenPanel
              devices={state.devices}
              serial={screenSerial}
              onSerial={(s) => {
                setScreenSerial(s);
                saveUi({ screenSerial: s });
              }}
              onClose={() => toggleScreen(false)}
            />
          </aside>
        </>
      )}
      </div>

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.level}`} onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
