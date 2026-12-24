import { useEffect, useState } from 'react';
import type { BreakpointResult, EditableRequest, EditableResponse, PausedItem } from '../../src/shared/types';
import { RequestEditor, ResponseEditor } from './RequestEditor';
import { send } from './vscode';

function prettify(body: string) {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

/** Banner listing paused exchanges; opens an editor for the selected one. */
export function PausedBanner({ items }: { items: PausedItem[] }) {
  const [openId, setOpenId] = useState<string | null>(items[0]?.pauseId ?? null);
  const current = items.find((i) => i.pauseId === openId) ?? items[0];

  useEffect(() => {
    if (!items.some((i) => i.pauseId === openId)) setOpenId(items[0]?.pauseId ?? null);
  }, [items, openId]);

  if (!current) return null;
  return (
    <div className="paused">
      <div className="paused-list">
        <b>⏸ {items.length} paused</b>
        {items.map((i) => (
          <button
            key={i.pauseId}
            className={`chip ${i.pauseId === current.pauseId ? 'active' : ''}`}
            onClick={() => setOpenId(i.pauseId)}
            title={i.request.url}
          >
            {i.phase === 'request' ? '→' : '←'} {i.request.method} {shortUrl(i.request.url)}
          </button>
        ))}
        <button className="secondary right" onClick={() => items.forEach((i) => send({ type: 'resumeBreakpoint', pauseId: i.pauseId, result: { action: 'continue' } }))}>
          Resume all
        </button>
      </div>
      <PausedEditor key={current.pauseId} item={current} />
    </div>
  );
}

function shortUrl(u: string) {
  try {
    const x = new URL(u);
    return x.host + x.pathname;
  } catch {
    return u;
  }
}

function PausedEditor({ item }: { item: PausedItem }) {
  const [req, setReq] = useState<EditableRequest>(() => ({ ...item.request, body: prettifyIfJson(item.request) }));
  const [res, setRes] = useState<EditableResponse | undefined>(() =>
    item.response ? { ...item.response, body: prettify(item.response.body) } : undefined,
  );
  const [respondMode, setRespondMode] = useState(false);
  const [mock, setMock] = useState<EditableResponse>({ statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{}' });

  const resume = (result: BreakpointResult) =>
    send({ type: 'resumeBreakpoint', pauseId: item.pauseId, result });

  // Only send the body back as edited when it really changed (prettify is cosmetic).
  const finalReq = (): EditableRequest =>
    req.body === prettifyIfJson(item.request) ? { ...req, body: item.request.body } : req;
  const finalRes = (): EditableResponse | undefined =>
    res && item.response && res.body === prettify(item.response.body) ? { ...res, body: item.response.body } : res;

  return (
    <div className="paused-editor">
      {item.phase === 'request' ? (
        <>
          <div className="seg">
            <button className={`tab ${!respondMode ? 'active' : ''}`} onClick={() => setRespondMode(false)}>
              Edit request
            </button>
            <button className={`tab ${respondMode ? 'active' : ''}`} onClick={() => setRespondMode(true)}>
              Respond directly
            </button>
          </div>
          {respondMode ? <ResponseEditor value={mock} onChange={setMock} /> : <RequestEditor value={req} onChange={setReq} />}
          <div className="modal-actions">
            {respondMode ? (
              <button onClick={() => resume({ action: 'respond', response: mock })}>Send this response</button>
            ) : (
              <button onClick={() => resume({ action: 'continue', request: finalReq() })}>Resume with edits</button>
            )}
            <button className="secondary" onClick={() => resume({ action: 'continue' })}>
              Resume unchanged
            </button>
            <button className="danger" onClick={() => resume({ action: 'abort' })}>
              Abort
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="muted small">
            Response for {item.request.method} {item.request.url}
          </div>
          {res && <ResponseEditor value={res} onChange={setRes} />}
          <div className="modal-actions">
            <button onClick={() => resume({ action: 'continue', response: finalRes() })}>Resume with edits</button>
            <button className="secondary" onClick={() => resume({ action: 'continue' })}>
              Resume unchanged
            </button>
            <button className="danger" onClick={() => resume({ action: 'abort' })}>
              Abort
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function prettifyIfJson(r: EditableRequest) {
  return prettify(r.body);
}
