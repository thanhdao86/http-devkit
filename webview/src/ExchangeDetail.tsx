import { useState } from 'react';
import type { BodyView, EditableRequest, ExchangeDetail, HeaderMap, Rule } from '../../src/shared/types';
import { headersToText, newId } from '../../src/shared/types';
import { RequestEditor } from './RequestEditor';
import { send } from './vscode';

export function prettyBody(body: BodyView | undefined, contentType?: string): string {
  if (!body) return '';
  if (body.encoding === 'base64') return `[binary ${body.size} bytes, base64]\n${body.data}`;
  const t = body.data.trim();
  if (/json/i.test(contentType ?? '') || t.startsWith('{') || t.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(t), null, 2);
    } catch {
      /* not json */
    }
  }
  return body.data;
}

function headerValue(h: HeaderMap | undefined, n: string) {
  const v = h?.[n];
  return Array.isArray(v) ? v[0] : v;
}

function Headers({ headers }: { headers?: HeaderMap }) {
  if (!headers) return null;
  const entries = Object.entries(headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : v === undefined ? [] : [[k, v]]));
  return (
    <table className="headers">
      <tbody>
        {entries.map(([k, v], i) => (
          <tr key={i}>
            <td className="hk">{k}</td>
            <td className="hv">{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Body({ body, contentType }: { body?: BodyView; contentType?: string }) {
  if (!body || body.size === 0) return <div className="muted">(empty body)</div>;
  return (
    <>
      <div className="muted small">
        {body.size} bytes{body.truncated ? ' (truncated for display)' : ''}
        <button className="link" onClick={() => navigator.clipboard?.writeText(body.data)}>
          copy
        </button>
      </div>
      <pre className="body">{prettyBody(body, contentType)}</pre>
    </>
  );
}

export function ExchangeDetailView(props: {
  detail: ExchangeDetail | null;
  onClose: () => void;
  onBreakpoint: (url: string) => void;
  onCreateRule: (r: Rule) => void;
}) {
  const { detail: d } = props;
  const [tab, setTab] = useState<'request' | 'response'>('response');
  const [replayDraft, setReplayDraft] = useState<EditableRequest | null>(null);

  if (!d) return <div className="detail muted">Loading…</div>;

  const reqType = headerValue(d.reqHeaders, 'content-type');

  const mockThis = () => {
    let pattern = d.url;
    try {
      const u = new URL(d.url);
      pattern = `${u.host}${u.pathname}`;
    } catch {
      /* keep */
    }
    const headers = { ...(d.resHeaders ?? {}) };
    delete headers['content-length'];
    delete headers['content-encoding'];
    delete headers['transfer-encoding'];
    props.onCreateRule({
      id: newId(),
      name: `Mock ${d.method} ${pattern}`,
      enabled: true,
      matcher: { method: d.method, urlPattern: pattern },
      actions: [
        {
          type: 'mockResponse',
          status: d.status ?? 200,
          headers: headersToText(headers),
          body: d.resBody?.encoding === 'utf8' ? prettyBody(d.resBody, d.contentType) : '',
        },
      ],
    });
  };

  return (
    <div className="detail">
      <div className="detail-head">
        <div className="detail-url" title={d.url}>
          <b>{d.method}</b> {d.url}
        </div>
        <button className="icon" onClick={props.onClose} title="Close">
          ✕
        </button>
      </div>
      <div className="detail-actions">
        <button
          onClick={() =>
            setReplayDraft({
              method: d.method,
              url: d.url,
              headers: d.reqHeaders,
              body: d.reqBody?.encoding === 'utf8' ? d.reqBody.data : '',
            })
          }
        >
          Edit &amp; Replay
        </button>
        <button className="secondary" onClick={mockThis} disabled={d.state !== 'completed'}>
          Mock this response
        </button>
        <button className="secondary" onClick={() => props.onBreakpoint(d.url)}>
          Breakpoint on this URL
        </button>
        <button className="secondary" onClick={() => send({ type: 'copyCurl', id: d.id })}>
          Copy cURL
        </button>
      </div>
      <div className="meta">
        <span className="pill">{d.protocol.toUpperCase()}{d.httpVersion ? ` ${d.httpVersion}` : ''}</span>
        {d.status !== undefined && (
          <span className="pill">
            {d.status} {d.statusMessage}
          </span>
        )}
        {d.durationMs !== undefined && <span className="pill">{d.durationMs} ms</span>}
        <span className="pill">{new Date(d.startTime).toLocaleTimeString()}</span>
        {d.tags.map((t) => (
          <span key={t} className="tag">
            {t}
          </span>
        ))}
        {d.error && <span className="pill err">{d.error}</span>}
      </div>
      <div className="subtabs">
        <button className={`tab ${tab === 'request' ? 'active' : ''}`} onClick={() => setTab('request')}>
          Request
        </button>
        <button className={`tab ${tab === 'response' ? 'active' : ''}`} onClick={() => setTab('response')}>
          Response
        </button>
      </div>
      <div className="detail-body">
        {tab === 'request' ? (
          <>
            <h4>Headers</h4>
            <Headers headers={d.reqHeaders} />
            <h4>Body</h4>
            <Body body={d.reqBody} contentType={reqType} />
          </>
        ) : d.state === 'completed' ? (
          <>
            <h4>Headers</h4>
            <Headers headers={d.resHeaders} />
            <h4>Body</h4>
            <Body body={d.resBody} contentType={d.contentType} />
          </>
        ) : (
          <div className="muted">{d.state === 'aborted' ? `Aborted${d.error ? `: ${d.error}` : ''}` : 'Waiting for response…'}</div>
        )}
      </div>
      {replayDraft && (
        <div className="modal-backdrop" onClick={() => setReplayDraft(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>Edit &amp; Replay</h3>
            <RequestEditor value={replayDraft} onChange={setReplayDraft} />
            <div className="modal-actions">
              <button
                onClick={() => {
                  send({ type: 'replay', request: replayDraft });
                  setReplayDraft(null);
                }}
              >
                Send
              </button>
              <button className="secondary" onClick={() => setReplayDraft(null)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
