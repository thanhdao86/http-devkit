import { useEffect, useState } from 'react';
import type { Matcher, Rule, RuleAction, RuleActionType } from '../../src/shared/types';
import { newId } from '../../src/shared/types';
import { send } from './vscode';

const ACTIONS: { type: RuleActionType; label: string; phase: 'request' | 'response' | 'both'; make: () => RuleAction }[] = [
  { type: 'mockResponse', label: 'Mock response', phase: 'request', make: () => ({ type: 'mockResponse', status: 200, headers: 'content-type: application/json', body: '{}' }) },
  { type: 'setRequestHeader', label: 'Set request header', phase: 'request', make: () => ({ type: 'setRequestHeader', name: '', value: '' }) },
  { type: 'removeRequestHeader', label: 'Remove request header', phase: 'request', make: () => ({ type: 'removeRequestHeader', name: '' }) },
  { type: 'rewriteUrl', label: 'Rewrite URL / host', phase: 'request', make: () => ({ type: 'rewriteUrl', find: '', replace: '' }) },
  { type: 'replaceRequestBody', label: 'Replace request body', phase: 'request', make: () => ({ type: 'replaceRequestBody', find: '', replace: '' }) },
  { type: 'delay', label: 'Delay', phase: 'request', make: () => ({ type: 'delay', ms: 1000 }) },
  { type: 'fail', label: 'Fail connection', phase: 'request', make: () => ({ type: 'fail', mode: 'close' }) },
  { type: 'setResponseStatus', label: 'Set response status', phase: 'response', make: () => ({ type: 'setResponseStatus', status: 500 }) },
  { type: 'setResponseHeader', label: 'Set response header', phase: 'response', make: () => ({ type: 'setResponseHeader', name: '', value: '' }) },
  { type: 'replaceResponseBody', label: 'Replace response body', phase: 'response', make: () => ({ type: 'replaceResponseBody', find: '', replace: '' }) },
];

const label = (t: RuleActionType) => ACTIONS.find((a) => a.type === t)?.label ?? t;

export function describeMatcher(m: Matcher) {
  return `${m.method || 'ANY'} ${m.urlPattern ? (m.isRegex ? `/${m.urlPattern}/` : m.urlPattern) : '(all URLs)'}`;
}

export function MatcherEditor({ value, onChange }: { value: Matcher; onChange: (m: Matcher) => void }) {
  return (
    <div className="inline">
      <select value={value.method ?? ''} onChange={(e) => onChange({ ...value, method: e.target.value || undefined })}>
        <option value="">ANY</option>
        {['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].map((m) => (
          <option key={m}>{m}</option>
        ))}
      </select>
      <input
        className="grow mono"
        placeholder="URL contains… (use * for glob, or enable regex)"
        value={value.urlPattern ?? ''}
        onChange={(e) => onChange({ ...value, urlPattern: e.target.value })}
      />
      <label className="check">
        <input type="checkbox" checked={!!value.isRegex} onChange={(e) => onChange({ ...value, isRegex: e.target.checked })} /> regex
      </label>
    </div>
  );
}

function ActionEditor({ a, onChange }: { a: RuleAction; onChange: (a: RuleAction) => void }) {
  const text = (k: string, placeholder = '', mono = true) => (
    <input
      className={`grow ${mono ? 'mono' : ''}`}
      placeholder={placeholder}
      value={(a as any)[k] ?? ''}
      onChange={(e) => onChange({ ...a, [k]: e.target.value } as RuleAction)}
    />
  );
  const num = (k: string) => (
    <input
      type="number"
      className="narrow"
      value={(a as any)[k]}
      onChange={(e) => onChange({ ...a, [k]: Number(e.target.value) } as RuleAction)}
    />
  );
  const area = (k: string, rows: number, placeholder = '') => (
    <textarea
      className="mono"
      rows={rows}
      placeholder={placeholder}
      spellCheck={false}
      value={(a as any)[k] ?? ''}
      onChange={(e) => onChange({ ...a, [k]: e.target.value } as RuleAction)}
    />
  );
  switch (a.type) {
    case 'mockResponse':
      return (
        <div className="stack">
          <div className="inline">
            <label>Status</label>
            {num('status')}
          </div>
          <label>Headers (Name: value per line)</label>
          {area('headers', 3)}
          <label>Body</label>
          {area('body', 8)}
        </div>
      );
    case 'setRequestHeader':
    case 'setResponseHeader':
      return (
        <div className="inline">
          {text('name', 'Header name')}
          {text('value', 'Value')}
        </div>
      );
    case 'removeRequestHeader':
      return <div className="inline">{text('name', 'Header name')}</div>;
    case 'rewriteUrl':
      return (
        <div className="stack">
          <div className="inline">
            {text('find', 'Find, e.g. api.prod.com/service')}
            {text('replace', 'Replace, e.g. localhost:8081')}
            <label className="check">
              <input type="checkbox" checked={!!a.isRegex} onChange={(e) => onChange({ ...a, isRegex: e.target.checked })} /> regex
            </label>
          </div>
          <div className="hint">
            Runs on this computer, so localhost = your machine. Local targets (localhost, 127.0.0.1, 10.0.2.2) are
            called over http:// unless the replacement contains https://.
          </div>
        </div>
      );
    case 'replaceRequestBody':
    case 'replaceResponseBody':
      return (
        <div className="stack">
          {text('find', 'Find text (empty = replace whole body)')}
          {area('replace', 5, 'Replacement')}
        </div>
      );
    case 'delay':
      return (
        <div className="inline">
          {num('ms')} <span className="muted">ms</span>
        </div>
      );
    case 'fail':
      return (
        <select value={a.mode} onChange={(e) => onChange({ ...a, mode: e.target.value as 'close' | 'reset' })}>
          <option value="close">Close connection</option>
          <option value="reset">Reset connection (RST)</option>
        </select>
      );
    case 'setResponseStatus':
      return <div className="inline">{num('status')}</div>;
  }
}

function RuleEditor({ rule, onSave, onCancel }: { rule: Rule; onSave: (r: Rule) => void; onCancel: () => void }) {
  const [r, setR] = useState(rule);
  useEffect(() => setR(rule), [rule]);
  const [adding, setAdding] = useState<RuleActionType>('mockResponse');
  const setAction = (i: number, a: RuleAction) => setR({ ...r, actions: r.actions.map((x, j) => (j === i ? a : x)) });
  const terminal = r.actions.findIndex((a) => a.type === 'mockResponse' || a.type === 'fail');

  return (
    <div className="rule-editor">
      <label>Name</label>
      <input value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} />
      <label>Match</label>
      <MatcherEditor value={r.matcher} onChange={(matcher) => setR({ ...r, matcher })} />
      <label>Actions (run top to bottom)</label>
      {r.actions.length === 0 && <div className="muted">No actions yet.</div>}
      {r.actions.map((a, i) => (
        <div key={i} className={`action ${terminal >= 0 && i > terminal ? 'dimmed' : ''}`}>
          <div className="action-head">
            <b>{label(a.type)}</b>
            {terminal >= 0 && i > terminal && <span className="muted small"> (never runs: an earlier action answers the request)</span>}
            <span className="right">
              <button className="icon" disabled={i === 0} onClick={() => setR({ ...r, actions: move(r.actions, i, i - 1) })}>
                ↑
              </button>
              <button className="icon" disabled={i === r.actions.length - 1} onClick={() => setR({ ...r, actions: move(r.actions, i, i + 1) })}>
                ↓
              </button>
              <button className="icon" onClick={() => setR({ ...r, actions: r.actions.filter((_, j) => j !== i) })}>
                ✕
              </button>
            </span>
          </div>
          <ActionEditor a={a} onChange={(x) => setAction(i, x)} />
        </div>
      ))}
      <div className="inline">
        <select value={adding} onChange={(e) => setAdding(e.target.value as RuleActionType)}>
          <optgroup label="Request">
            {ACTIONS.filter((a) => a.phase === 'request').map((a) => (
              <option key={a.type} value={a.type}>
                {a.label}
              </option>
            ))}
          </optgroup>
          <optgroup label="Response">
            {ACTIONS.filter((a) => a.phase === 'response').map((a) => (
              <option key={a.type} value={a.type}>
                {a.label}
              </option>
            ))}
          </optgroup>
        </select>
        <button className="secondary" onClick={() => setR({ ...r, actions: [...r.actions, ACTIONS.find((a) => a.type === adding)!.make()] })}>
          + Add action
        </button>
      </div>
      <div className="modal-actions">
        <button onClick={() => onSave(r)}>Save rule</button>
        <button className="secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function move<T>(arr: T[], from: number, to: number): T[] {
  const copy = [...arr];
  const [x] = copy.splice(from, 1);
  copy.splice(to, 0, x);
  return copy;
}

export function RulesPanel(props: { rules: Rule[]; draft: Rule | null; onDraftConsumed: () => void }) {
  const { rules } = props;
  const [editing, setEditing] = useState<Rule | null>(null);

  useEffect(() => {
    if (props.draft) {
      setEditing(props.draft);
      props.onDraftConsumed();
    }
  }, [props.draft]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = (list: Rule[]) => send({ type: 'saveRules', rules: list });

  const upsert = (r: Rule) => {
    const exists = rules.some((x) => x.id === r.id);
    save(exists ? rules.map((x) => (x.id === r.id ? r : x)) : [...rules, r]);
    setEditing(null);
  };

  return (
    <div className="panel two-col">
      <div className="col list-col">
        <div className="toolbar">
          <button
            onClick={() =>
              setEditing({ id: newId(), name: 'New rule', enabled: true, matcher: { urlPattern: '' }, actions: [ACTIONS[0].make()] })
            }
          >
            + New rule
          </button>
          <span className="muted small">First enabled matching rule wins. Saved to .devproxy/rules.json</span>
        </div>
        {rules.length === 0 && <div className="empty">No rules. Create one, or use “Mock this response” on a captured request.</div>}
        {rules.map((r, i) => (
          <div key={r.id} className={`card ${editing?.id === r.id ? 'selected' : ''} ${r.enabled ? '' : 'disabled'}`}>
            <input type="checkbox" checked={r.enabled} onChange={(e) => save(rules.map((x) => (x.id === r.id ? { ...x, enabled: e.target.checked } : x)))} />
            <div className="grow clickable" onClick={() => setEditing(r)}>
              <div>
                <b>{r.name}</b>
              </div>
              <div className="muted small mono">{describeMatcher(r.matcher)}</div>
              <div className="small">{r.actions.map((a) => label(a.type)).join(' → ') || '(no actions)'}</div>
            </div>
            <button className="icon" disabled={i === 0} onClick={() => save(move(rules, i, i - 1))} title="Higher priority">
              ↑
            </button>
            <button className="icon" disabled={i === rules.length - 1} onClick={() => save(move(rules, i, i + 1))} title="Lower priority">
              ↓
            </button>
            <button className="icon" onClick={() => save(rules.filter((x) => x.id !== r.id))} title="Delete">
              ✕
            </button>
          </div>
        ))}
      </div>
      <div className="col">
        {editing ? (
          <RuleEditor rule={editing} onSave={upsert} onCancel={() => setEditing(null)} />
        ) : (
          <div className="empty">Select a rule to edit it.</div>
        )}
      </div>
    </div>
  );
}
