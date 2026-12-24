import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as mockttp from 'mockttp';
import type { EditableRequest, EditableResponse, HeaderMap, Rule } from '../shared/types';
import { BreakpointManager } from './BreakpointManager';
import { applyRequestActions, applyResponseActions, findRule, hasResponseActions } from './RuleEngine';
import { TrafficStore } from './TrafficStore';

export const REPLAY_HEADER = 'x-devproxy-replay';

export interface CaFiles {
  key: string;
  cert: string;
  certPath: string;
}

/** Load the CA from `dir`, generating and saving a new one the first time. */
export async function ensureCa(dir: string): Promise<CaFiles> {
  const keyPath = path.join(dir, 'devproxy-ca.key');
  const certPath = path.join(dir, 'devproxy-ca.crt');
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return { key: fs.readFileSync(keyPath, 'utf8'), cert: fs.readFileSync(certPath, 'utf8'), certPath };
  }
  fs.mkdirSync(dir, { recursive: true });
  const ca = await mockttp.generateCACertificate({
    subject: { commonName: 'DevProxy CA (local dev only)', organizationName: 'DevProxy' },
    bits: 2048,
  });
  fs.writeFileSync(keyPath, ca.key, { mode: 0o600 });
  fs.writeFileSync(certPath, ca.cert);
  return { key: ca.key, cert: ca.cert, certPath };
}

/** Headers safe to hand back to mockttp: no HTTP/2 pseudo headers, no undefined. */
function cleanHeaders(h: HeaderMap): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || k.startsWith(':')) continue;
    out[k] = v;
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ProxyServer extends EventEmitter {
  private server?: mockttp.Mockttp;
  private rules: Rule[] = [];
  /** rule matched at request time, reused for response-phase actions */
  private responseRules = new Map<string, Rule>();
  capturePaused = false;

  constructor(
    private store: TrafficStore,
    private breakpoints: BreakpointManager,
    private ca: CaFiles,
    /** hosts whose upstream TLS errors are ignored (true = all), e.g. self-signed dev servers */
    private ignoreUpstreamTlsErrors: string[] | boolean = false,
  ) {
    super();
  }

  get running(): boolean {
    return !!this.server;
  }

  get port(): number | undefined {
    return this.server?.port;
  }

  get caCertPath(): string {
    return this.ca.certPath;
  }

  get caCert(): string {
    return this.ca.cert;
  }

  setIgnoreUpstreamTlsErrors(v: string[] | boolean) {
    this.ignoreUpstreamTlsErrors = v; // applied on next start
  }

  /** Hostnames (wildcards allowed, e.g. *.google.com) tunnelled without TLS interception. Applied on (re)start. */
  private tlsPassthrough: string[] = [];

  setTlsPassthrough(hosts: string[]) {
    this.tlsPassthrough = hosts;
  }

  /** Restarts on the same port (used to apply TLS pass-through changes). In-flight requests are dropped. */
  async restart(): Promise<void> {
    const port = this.port;
    if (port === undefined) return;
    await this.stop();
    await this.start(port);
  }

  setRules(rules: Rule[]) {
    this.rules = rules;
  }

  /** Starts on `port`, or the next free one (up to +20). Returns the port used. */
  async start(port: number): Promise<number> {
    if (this.server) return this.server.port;
    let lastErr: unknown;
    for (let p = port; p < port + 20; p++) {
      const server = mockttp.getLocal({
        https: {
          key: this.ca.key,
          cert: this.ca.cert,
          ...(this.tlsPassthrough.length ? { tlsPassthrough: this.tlsPassthrough.map((hostname) => ({ hostname })) } : {}),
        },
        http2: 'fallback',
        recordTraffic: false,
        // SOCKS on the same port: the companion VPN's transparent mode relays raw TCP here,
        // with "app:<package>" tags in the user/password metadata.
        socks: { authMethods: ['user-password-metadata', 'no-auth'] }, // server preference order: metadata first
        // non-HTTP TCP arriving over SOCKS (MQTT, raw sockets…) is tunnelled instead of rejected
        passthrough: ['unknown-protocol'],
      });
      try {
        await server.start(p);
        await this.configure(server);
        this.server = server;
        this.emit('status');
        return p;
      } catch (e) {
        lastErr = e;
        await server.stop().catch(() => undefined);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  async stop() {
    const s = this.server;
    this.server = undefined;
    this.breakpoints.resumeAll();
    this.responseRules.clear();
    if (s) await s.stop().catch(() => undefined);
    this.emit('status');
  }

  private async configure(server: mockttp.Mockttp) {
    await server.forAnyRequest().thenPassThrough({
      ignoreHostHttpsErrors: this.ignoreUpstreamTlsErrors,
      beforeRequest: (req) => this.onRequest(req),
      beforeResponse: (res, req) => this.onResponse(res, req),
    });
    await server.forAnyWebSocket().thenPassThrough({ ignoreHostHttpsErrors: this.ignoreUpstreamTlsErrors });

    await server.on('response', async (res) => {
      if (this.capturePaused) return;
      const body = await res.body.getDecodedBuffer().catch(() => res.body.buffer);
      this.store.addResponse({
        id: res.id,
        statusCode: res.statusCode,
        statusMessage: res.statusMessage,
        headers: res.headers,
        body: body ?? res.body.buffer,
      });
      this.responseRules.delete(res.id);
    });
    await server.on('abort', (req) => {
      this.store.markAborted(req.id, req.error?.message ?? req.error?.code);
      this.responseRules.delete(req.id);
    });
    await server.on('tls-client-error', (e) => {
      this.emit('tlsError', {
        host: e.tlsMetadata?.sniHostname ?? e.destination?.hostname ?? 'unknown',
        cause: e.failureCause,
      });
    });
  }

  private async onRequest(req: mockttp.CompletedRequest): Promise<mockttp.requestSteps.CallbackRequestResult | void> {
    const decoded = (await req.body.getDecodedBuffer().catch(() => undefined)) ?? req.body.buffer;
    const isReplay = req.headers[REPLAY_HEADER] !== undefined;
    const headers: HeaderMap = { ...req.headers };
    delete headers[REPLAY_HEADER];

    if (!this.capturePaused) {
      this.store.addRequest({
        id: req.id,
        method: req.method,
        url: req.url,
        protocol: req.protocol,
        httpVersion: req.httpVersion,
        headers,
        body: decoded,
        startTime: req.timingEvents.startTime,
      });
      if (isReplay) this.store.addTag(req.id, 'replay');
      for (const t of req.tags ?? []) {
        const m = /(?:^|:)(app:[\w.]+)$/.exec(t);
        if (m) this.store.addTag(req.id, m[1]);
      }
    }

    const original: EditableRequest = {
      method: req.method,
      url: req.url,
      headers,
      body: decoded.toString('utf8'),
    };
    let current = original;
    let changed = isReplay; // replay header must be stripped upstream

    // 1. automatic rules
    const rule = findRule(this.rules, req.method, req.url);
    if (rule) {
      const out = applyRequestActions(rule, current);
      if (out.delayMs) await sleep(out.delayMs);
      if (out.fail) {
        this.store.addTag(req.id, `fail: ${rule.name}`);
        return { response: out.fail };
      }
      if (out.response) {
        this.store.addTag(req.id, `mock: ${rule.name}`);
        return { response: toCallbackResponse(out.response) };
      }
      if (out.changed) {
        this.store.addTag(req.id, `rule: ${rule.name}`);
        current = out.request;
        changed = true;
      }
      if (hasResponseActions(rule)) this.responseRules.set(req.id, rule);
    }

    // 2. manual breakpoint
    if (this.breakpoints.shouldBreak('request', current.method, current.url)) {
      this.store.addTag(req.id, 'breakpoint');
      this.store.setState(req.id, 'paused');
      const result = await this.breakpoints.pauseRequest(req.id, current);
      this.store.setState(req.id, 'pending');
      if (result.action === 'abort') {
        this.store.addTag(req.id, 'aborted by user');
        return { response: 'close' };
      }
      if (result.action === 'respond') {
        this.store.addTag(req.id, 'manual response');
        return { response: toCallbackResponse(result.response) };
      }
      if (result.request) {
        const r = result.request;
        if (
          r.method !== current.method ||
          r.url !== current.url ||
          r.body !== current.body ||
          JSON.stringify(r.headers) !== JSON.stringify(current.headers)
        ) {
          this.store.addTag(req.id, 'edited');
          current = r;
          changed = true;
        }
      }
    }

    if (!changed) return;
    const out: mockttp.requestSteps.CallbackRequestResult = {};
    const outHeaders = cleanHeaders(current.headers);
    if (current.url !== original.url) {
      out.url = current.url;
      try {
        outHeaders['host'] = new URL(current.url).host;
      } catch {
        /* invalid url: let mockttp report it */
      }
    }
    if (current.method !== original.method) out.method = current.method.toUpperCase();
    out.headers = outHeaders;
    if (current.body !== original.body) out.body = current.body;
    return out;
  }

  private async onResponse(
    res: mockttp.requestSteps.PassThroughResponse,
    req: mockttp.CompletedRequest,
  ): Promise<mockttp.requestSteps.CallbackResponseResult | void> {
    const rule = this.responseRules.get(req.id);
    const doBreak = this.breakpoints.shouldBreak('response', req.method, req.url);
    if (!rule && !doBreak) return;

    const decoded = (await res.body.getDecodedBuffer().catch(() => undefined)) ?? res.body.buffer;
    const original: EditableResponse = {
      statusCode: res.statusCode,
      statusMessage: res.statusMessage,
      headers: { ...res.headers },
      body: decoded.toString('utf8'),
    };
    let current = original;
    let changed = false;

    if (rule) {
      current = applyResponseActions(rule, current);
      changed = true;
      this.store.addTag(req.id, `rule: ${rule.name}`);
    }

    if (doBreak) {
      this.store.addTag(req.id, 'breakpoint');
      this.store.setState(req.id, 'paused');
      const reqView: EditableRequest = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: (await req.body.getText().catch(() => '')) ?? '',
      };
      const result = await this.breakpoints.pauseResponse(req.id, reqView, current);
      this.store.setState(req.id, 'pending');
      if (result.action === 'abort') {
        this.store.addTag(req.id, 'aborted by user');
        return 'close';
      }
      if (result.response) {
        this.store.addTag(req.id, 'edited');
        current = result.response;
        changed = true;
      }
    }

    if (!changed) return;
    const out: mockttp.requestSteps.CallbackResponseMessageResult = {
      statusCode: current.statusCode,
      headers: cleanHeaders(current.headers),
    };
    if (current.statusCode === original.statusCode && current.statusMessage) out.statusMessage = current.statusMessage;
    if (current.body !== original.body) out.body = current.body;
    return out;
  }
}

function toCallbackResponse(r: EditableResponse): mockttp.requestSteps.CallbackResponseMessageResult {
  const headers = cleanHeaders(r.headers);
  // mocked bodies are plain text: drop encodings the user did not produce
  delete headers['content-encoding'];
  delete headers['content-length'];
  delete headers['transfer-encoding'];
  return {
    statusCode: r.statusCode,
    statusMessage: r.statusMessage,
    headers,
    body: r.body,
  };
}
