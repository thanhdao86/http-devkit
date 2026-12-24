import type { HeaderMap } from '../shared/types';
import type { TrafficStore } from './TrafficStore';

function flat(h: HeaderMap | undefined): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  for (const [name, v] of Object.entries(h ?? {})) {
    if (v === undefined || name.startsWith(':')) continue;
    for (const value of Array.isArray(v) ? v : [v]) out.push({ name, value });
  }
  return out;
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function toCurl(store: TrafficStore, id: string): string | undefined {
  const rec = store.getRaw(id);
  if (!rec) return undefined;
  const { method, url } = rec.summary;
  const parts = [`curl -X ${method} ${shellQuote(url)}`];
  for (const { name, value } of flat(rec.reqHeaders)) {
    if (['content-length', 'host', 'accept-encoding', 'connection'].includes(name.toLowerCase())) continue;
    parts.push(`-H ${shellQuote(`${name}: ${value}`)}`);
  }
  if (rec.reqBody?.length) parts.push(`--data-binary ${shellQuote(rec.reqBody.toString('utf8'))}`);
  return parts.join(' \\\n  ');
}

export function toHar(store: TrafficStore): object {
  const entries = store.all().map((s) => {
    const rec = store.getRaw(s.id)!;
    const reqType = flat(rec.reqHeaders).find((h) => h.name.toLowerCase() === 'content-type')?.value;
    let query: { name: string; value: string }[] = [];
    try {
      query = [...new URL(s.url).searchParams].map(([name, value]) => ({ name, value }));
    } catch {
      /* ignore */
    }
    const resText = rec.resBody?.toString('base64');
    return {
      startedDateTime: new Date(s.startTime).toISOString(),
      time: s.durationMs ?? 0,
      request: {
        method: s.method,
        url: s.url,
        httpVersion: rec.httpVersion ? `HTTP/${rec.httpVersion}` : 'HTTP/1.1',
        headers: flat(rec.reqHeaders),
        queryString: query,
        cookies: [],
        headersSize: -1,
        bodySize: s.reqSize,
        ...(rec.reqBody?.length
          ? { postData: { mimeType: reqType ?? 'application/octet-stream', text: rec.reqBody.toString('utf8') } }
          : {}),
      },
      response: {
        status: s.status ?? 0,
        statusText: rec.statusMessage ?? '',
        httpVersion: rec.httpVersion ? `HTTP/${rec.httpVersion}` : 'HTTP/1.1',
        headers: flat(rec.resHeaders),
        cookies: [],
        content: {
          size: s.resSize ?? 0,
          mimeType: s.contentType ?? '',
          ...(resText !== undefined ? { text: resText, encoding: 'base64' } : {}),
        },
        redirectURL: '',
        headersSize: -1,
        bodySize: s.resSize ?? -1,
      },
      cache: {},
      timings: { send: 0, wait: s.durationMs ?? 0, receive: 0 },
      comment: s.tags.join(', '),
    };
  });
  return { log: { version: '1.2', creator: { name: 'HTTP DevKit', version: '0.2.0' }, entries } };
}
