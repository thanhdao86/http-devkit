import { EventEmitter } from 'events';
import type {
  Breakpoint,
  BreakpointResult,
  EditableRequest,
  EditableResponse,
  PausedItem,
  RequestBreakpointResult,
  ResponseBreakpointResult,
} from '../shared/types';
import { newId } from '../shared/types';
import { matches } from './RuleEngine';

interface Pending {
  item: PausedItem;
  resolve: (r: BreakpointResult) => void;
  timer: NodeJS.Timeout;
}

/**
 * Holds requests/responses that hit a breakpoint until the UI resumes them.
 * Emits 'changed' with the current list of paused items.
 */
export class BreakpointManager extends EventEmitter {
  private breakpoints: Breakpoint[] = [];
  private pending = new Map<string, Pending>();

  constructor(private timeoutMs = 5 * 60_000) {
    super();
  }

  setBreakpoints(bps: Breakpoint[]) {
    this.breakpoints = bps;
  }

  setTimeoutMs(ms: number) {
    this.timeoutMs = ms;
  }

  shouldBreak(phase: 'request' | 'response', method: string, url: string): boolean {
    return this.breakpoints.some(
      (b) => b.enabled && (phase === 'request' ? b.onRequest : b.onResponse) && matches(b.matcher, method, url),
    );
  }

  list(): PausedItem[] {
    return [...this.pending.values()].map((p) => p.item);
  }

  pauseRequest(exchangeId: string, request: EditableRequest): Promise<RequestBreakpointResult> {
    return this.pause({ exchangeId, phase: 'request', request }, { action: 'continue' }) as Promise<RequestBreakpointResult>;
  }

  pauseResponse(
    exchangeId: string,
    request: EditableRequest,
    response: EditableResponse,
  ): Promise<ResponseBreakpointResult> {
    return this.pause({ exchangeId, phase: 'response', request, response }, { action: 'continue' }) as Promise<ResponseBreakpointResult>;
  }

  private pause(
    data: Omit<PausedItem, 'pauseId' | 'pausedAt'>,
    onTimeout: BreakpointResult,
  ): Promise<BreakpointResult> {
    const item: PausedItem = { ...data, pauseId: newId(), pausedAt: Date.now() };
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.resume(item.pauseId, onTimeout), this.timeoutMs);
      this.pending.set(item.pauseId, { item, resolve, timer });
      this.emit('changed', this.list());
    });
  }

  resume(pauseId: string, result: BreakpointResult): boolean {
    const p = this.pending.get(pauseId);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(pauseId);
    p.resolve(result);
    this.emit('changed', this.list());
    return true;
  }

  /** Let everything through (used when the proxy stops or breakpoints are cleared). */
  resumeAll() {
    for (const id of [...this.pending.keys()]) this.resume(id, { action: 'continue' });
  }
}
