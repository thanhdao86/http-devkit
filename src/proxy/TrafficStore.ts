import { EventEmitter } from 'events';
import type { BodyView, ExchangeDetail, ExchangeState, ExchangeSummary, HeaderMap } from '../shared/types';

export const MAX_BODY_VIEW = 2 * 1024 * 1024;

interface Record_ {
  summary: ExchangeSummary;
  httpVersion?: string;
  reqHeaders: HeaderMap;
  reqBody?: Buffer;
  statusMessage?: string;
  resHeaders?: HeaderMap;
  resBody?: Buffer;
  error?: string;
}

export interface ChangeBatch {
  reset: boolean;
  upserts: ExchangeSummary[];
  removed: string[];
}

function isProbablyText(buf: Buffer, contentType?: string): boolean {
  if (contentType && /json|text|xml|javascript|html|x-www-form-urlencoded|graphql/i.test(contentType)) return true;
  const sample = buf.subarray(0, 512);
  for (const b of sample) if (b === 0) return false;
  // valid utf8 round trip
  return Buffer.from(sample.toString('utf8'), 'utf8').equals(sample) || sample.length < 512;
}

export function toBodyView(buf: Buffer | undefined, contentType?: string): BodyView | undefined {
  if (!buf) return undefined;
  const truncated = buf.length > MAX_BODY_VIEW;
  const slice = truncated ? buf.subarray(0, MAX_BODY_VIEW) : buf;
  const text = isProbablyText(slice, contentType);
  return {
    data: text ? slice.toString('utf8') : slice.toString('base64'),
    encoding: text ? 'utf8' : 'base64',
    size: buf.length,
    truncated,
  };
}

function headerValue(h: HeaderMap | undefined, name: string): string | undefined {
  const v = h?.[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * In-memory ring buffer of captured exchanges. Emits 'batch' (ChangeBatch)
 * at most every `flushMs` so the UI is not flooded.
 */
export class TrafficStore extends EventEmitter {
  private records = new Map<string, Record_>();
  private seq = 0;
  private dirty = new Set<string>();
  private removed = new Set<string>();
  private resetPending = false;
  private timer?: NodeJS.Timeout;
  /** tags that arrived before the request itself was recorded */
  private earlyTags = new Map<string, string[]>();

  constructor(private max = 5000, private flushMs = 100) {
    super();
  }

  setMax(max: number) {
    this.max = max;
    this.evict();
  }

  addRequest(r: {
    id: string;
    method: string;
    url: string;
    protocol: string;
    httpVersion?: string;
    headers: HeaderMap;
    body?: Buffer;
    startTime: number;
  }) {
    let host = '';
    let path = r.url;
    try {
      const u = new URL(r.url);
      host = u.host;
      path = u.pathname + u.search;
    } catch {
      /* keep raw */
    }
    const existing = this.records.get(r.id);
    const tags = existing?.summary.tags ?? this.earlyTags.get(r.id) ?? [];
    this.earlyTags.delete(r.id);
    const rec: Record_ = {
      summary: {
        id: r.id,
        seq: existing?.summary.seq ?? ++this.seq,
        method: r.method,
        url: r.url,
        host,
        path,
        protocol: r.protocol,
        state: existing?.summary.state ?? 'pending',
        startTime: r.startTime,
        reqSize: r.body?.length ?? 0,
        tags,
        status: existing?.summary.status,
        durationMs: existing?.summary.durationMs,
        resSize: existing?.summary.resSize,
        contentType: existing?.summary.contentType,
      },
      httpVersion: r.httpVersion,
      reqHeaders: r.headers,
      reqBody: r.body,
      statusMessage: existing?.statusMessage,
      resHeaders: existing?.resHeaders,
      resBody: existing?.resBody,
    };
    this.records.set(r.id, rec);
    this.touch(r.id);
    this.evict();
  }

  addResponse(r: {
    id: string;
    statusCode: number;
    statusMessage?: string;
    headers: HeaderMap;
    body?: Buffer;
    endTime?: number;
  }) {
    const rec = this.records.get(r.id);
    if (!rec) return;
    rec.statusMessage = r.statusMessage;
    rec.resHeaders = r.headers;
    rec.resBody = r.body;
    rec.summary.status = r.statusCode;
    rec.summary.state = 'completed';
    rec.summary.resSize = r.body?.length ?? 0;
    rec.summary.contentType = headerValue(r.headers, 'content-type');
    rec.summary.durationMs = Math.max(0, (r.endTime ?? Date.now()) - rec.summary.startTime);
    this.touch(r.id);
  }

  markAborted(id: string, error?: string) {
    const rec = this.records.get(id);
    if (!rec) return;
    rec.summary.state = 'aborted';
    rec.error = error;
    rec.summary.durationMs = Date.now() - rec.summary.startTime;
    this.touch(id);
  }

  setState(id: string, state: ExchangeState) {
    const rec = this.records.get(id);
    if (!rec || rec.summary.state === 'completed' || rec.summary.state === 'aborted') return;
    rec.summary.state = state;
    this.touch(id);
  }

  addTag(id: string, tag: string) {
    const rec = this.records.get(id);
    if (!rec) {
      const list = this.earlyTags.get(id) ?? [];
      if (!list.includes(tag)) list.push(tag);
      this.earlyTags.set(id, list);
      if (this.earlyTags.size > 1000) this.earlyTags.delete(this.earlyTags.keys().next().value!);
      return;
    }
    if (!rec.summary.tags.includes(tag)) {
      rec.summary.tags = [...rec.summary.tags, tag];
      this.touch(id);
    }
  }

  clear() {
    this.records.clear();
    this.dirty.clear();
    this.removed.clear();
    this.resetPending = true;
    this.schedule();
  }

  all(): ExchangeSummary[] {
    return [...this.records.values()].map((r) => r.summary);
  }

  size(): number {
    return this.records.size;
  }

  getDetail(id: string): ExchangeDetail | null {
    const rec = this.records.get(id);
    if (!rec) return null;
    return {
      ...rec.summary,
      httpVersion: rec.httpVersion,
      reqHeaders: rec.reqHeaders,
      reqBody: toBodyView(rec.reqBody, headerValue(rec.reqHeaders, 'content-type')),
      statusMessage: rec.statusMessage,
      resHeaders: rec.resHeaders,
      resBody: toBodyView(rec.resBody, rec.summary.contentType),
      error: rec.error,
    };
  }

  /** Raw buffers, for HAR export / cURL / replay. */
  getRaw(id: string): Record_ | undefined {
    return this.records.get(id);
  }

  private evict() {
    while (this.records.size > this.max) {
      const oldest = this.records.keys().next().value!;
      this.records.delete(oldest);
      this.dirty.delete(oldest);
      this.removed.add(oldest);
    }
    this.schedule();
  }

  private touch(id: string) {
    this.dirty.add(id);
    this.schedule();
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.flushMs);
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const batch: ChangeBatch = {
      reset: this.resetPending,
      upserts: [...this.dirty].map((id) => this.records.get(id)?.summary).filter((s): s is ExchangeSummary => !!s),
      removed: [...this.removed],
    };
    this.dirty.clear();
    this.removed.clear();
    this.resetPending = false;
    if (batch.reset || batch.upserts.length || batch.removed.length) this.emit('batch', batch);
  }
}
