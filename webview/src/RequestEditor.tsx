import { useState } from 'react';
import type { EditableRequest, EditableResponse } from '../../src/shared/types';
import { headersToText, textToHeaders } from '../../src/shared/types';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

function formatJson(s: string) {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
}

/** Header text is edited as "Name: value" lines and parsed on every change. */
function HeadersField(props: { value: EditableRequest['headers']; onChange: (h: EditableRequest['headers']) => void }) {
  const [text, setText] = useState(() => headersToText(props.value));
  return (
    <textarea
      className="mono"
      rows={6}
      value={text}
      spellCheck={false}
      onChange={(e) => {
        setText(e.target.value);
        props.onChange(textToHeaders(e.target.value));
      }}
    />
  );
}

function BodyField(props: { value: string; onChange: (s: string) => void }) {
  return (
    <>
      <div className="field-head">
        <label>Body</label>
        <button className="link" onClick={() => props.onChange(formatJson(props.value))}>
          format JSON
        </button>
      </div>
      <textarea className="mono" rows={10} value={props.value} spellCheck={false} onChange={(e) => props.onChange(e.target.value)} />
    </>
  );
}

export function RequestEditor(props: { value: EditableRequest; onChange: (r: EditableRequest) => void }) {
  const v = props.value;
  return (
    <div className="editor">
      <div className="inline">
        <select value={v.method} onChange={(e) => props.onChange({ ...v, method: e.target.value })}>
          {[...new Set([v.method, ...METHODS])].map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
        <input className="grow mono" value={v.url} onChange={(e) => props.onChange({ ...v, url: e.target.value })} />
      </div>
      <label>Headers</label>
      <HeadersField value={v.headers} onChange={(headers) => props.onChange({ ...v, headers })} />
      <BodyField value={v.body} onChange={(body) => props.onChange({ ...v, body })} />
    </div>
  );
}

export function ResponseEditor(props: { value: EditableResponse; onChange: (r: EditableResponse) => void }) {
  const v = props.value;
  return (
    <div className="editor">
      <div className="inline">
        <label>Status</label>
        <input
          type="number"
          className="narrow"
          value={v.statusCode}
          onChange={(e) => props.onChange({ ...v, statusCode: Number(e.target.value), statusMessage: undefined })}
        />
      </div>
      <label>Headers</label>
      <HeadersField value={v.headers} onChange={(headers) => props.onChange({ ...v, headers })} />
      <BodyField value={v.body} onChange={(body) => props.onChange({ ...v, body })} />
    </div>
  );
}
