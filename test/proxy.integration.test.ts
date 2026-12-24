import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as mockttp from 'mockttp';
import { ProxyAgent, request } from 'undici';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BreakpointManager } from '../src/proxy/BreakpointManager';
import { ensureCa, ProxyServer } from '../src/proxy/ProxyServer';
import { replay } from '../src/proxy/Replayer';
import { TrafficStore } from '../src/proxy/TrafficStore';
import type { PausedItem } from '../src/shared/types';

const upstream = mockttp.getLocal();
const store = new TrafficStore(100, 5);
const bpm = new BreakpointManager(2000);
let proxy: ProxyServer;
let agent: ProxyAgent;
let caDir: string;

async function send(pathname: string, opts: { method?: string; body?: string; headers?: Record<string, string> } = {}) {
  const res = await request(upstream.urlFor(pathname), { dispatcher: agent, ...opts });
  return { status: res.statusCode, headers: res.headers, body: await res.body.text() };
}

beforeAll(async () => {
  await upstream.start();
  await upstream.forAnyRequest().thenCallback(async (req) => ({
    statusCode: 200,
    json: { method: req.method, path: req.path, headers: req.headers, body: await req.body.getText() },
  }));
  caDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devproxy-test-'));
  proxy = new ProxyServer(store, bpm, await ensureCa(caDir), ['localhost']); // test upstream uses a self-signed cert
  const port = await proxy.start(18000 + Math.floor(Math.random() * 1000));
  agent = new ProxyAgent(`http://127.0.0.1:${port}`);
});

afterAll(async () => {
  await agent.close();
  await proxy.stop();
  await upstream.stop();
  fs.rmSync(caDir, { recursive: true, force: true });
});

beforeEach(() => {
  proxy.setRules([]);
  bpm.setBreakpoints([]);
  store.clear();
});

const waitFor = async <T>(fn: () => T | undefined, ms = 2000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('ProxyServer', () => {
  it('reuses the generated CA', async () => {
    const again = await ensureCa(caDir);
    expect(again.cert).toBe(proxy.caCert);
  });

  it('passes traffic through and records it', async () => {
    const res = await send('/hello?x=1', { method: 'POST', body: 'ping' });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).body).toBe('ping');
    const ex = await waitFor(() => store.all().find((e) => e.path === '/hello?x=1' && e.state === 'completed'));
    expect(ex.method).toBe('POST');
    expect(ex.status).toBe(200);
    const detail = store.getDetail(ex.id)!;
    expect(detail.reqBody?.data).toBe('ping');
    expect(JSON.parse(detail.resBody!.data).path).toBe('/hello?x=1');
  });

  it('mocks a response via rule', async () => {
    proxy.setRules([
      {
        id: '1',
        name: 'Mock login',
        enabled: true,
        matcher: { urlPattern: '/login' },
        actions: [{ type: 'mockResponse', status: 401, headers: 'content-type: application/json', body: '{"err":"nope"}' }],
      },
    ]);
    const res = await send('/api/login');
    expect(res.status).toBe(401);
    expect(res.body).toBe('{"err":"nope"}');
    const ex = await waitFor(() => store.all().find((e) => e.path === '/api/login' && e.state === 'completed'));
    expect(ex.tags).toContain('mock: Mock login');
  });

  it('rewrites request and response via rule', async () => {
    proxy.setRules([
      {
        id: '1',
        name: 'Rewrite',
        enabled: true,
        matcher: { urlPattern: '/rw' },
        actions: [
          { type: 'setRequestHeader', name: 'x-env', value: 'staging' },
          { type: 'replaceRequestBody', replace: 'NEW BODY' },
          { type: 'setResponseStatus', status: 202 },
          { type: 'replaceResponseBody', find: 'staging', replace: 'PROD' },
        ],
      },
    ]);
    const res = await send('/rw', { method: 'POST', body: 'old' });
    expect(res.status).toBe(202);
    const echoed = JSON.parse(res.body);
    expect(echoed.headers['x-env']).toBe('PROD');
    expect(echoed.body).toBe('NEW BODY');
  });

  it('fails a request via rule', async () => {
    proxy.setRules([{ id: '1', name: 'Kill', enabled: true, matcher: { urlPattern: '/kill' }, actions: [{ type: 'fail', mode: 'close' }] }]);
    await expect(send('/kill')).rejects.toThrow();
  });

  it('breakpoint: edit request then edit response', async () => {
    bpm.setBreakpoints([{ id: 'b', enabled: true, matcher: { urlPattern: '/bp' }, onRequest: true, onResponse: true }]);
    const seen: PausedItem['phase'][] = [];
    const onChange = (items: PausedItem[]) => {
      for (const it of items) {
        if (seen.length && seen[seen.length - 1] === it.phase) continue;
        seen.push(it.phase);
        expect(store.getDetail(it.exchangeId)?.state).toBe('paused');
        if (it.phase === 'request') {
          bpm.resume(it.pauseId, { action: 'continue', request: { ...it.request, method: 'PUT', body: 'edited' } });
        } else {
          const body = JSON.parse(it.response!.body);
          bpm.resume(it.pauseId, {
            action: 'continue',
            response: { ...it.response!, statusCode: 299, body: JSON.stringify({ ...body, injected: true }) },
          });
        }
      }
    };
    bpm.on('changed', onChange);
    try {
      const res = await send('/bp', { method: 'POST', body: 'orig' });
      expect(seen).toEqual(['request', 'response']);
      expect(res.status).toBe(299);
      const echoed = JSON.parse(res.body);
      expect(echoed.method).toBe('PUT');
      expect(echoed.body).toBe('edited');
      expect(echoed.injected).toBe(true);
    } finally {
      bpm.off('changed', onChange);
    }
  });

  it('breakpoint: respond directly and abort', async () => {
    bpm.setBreakpoints([{ id: 'b', enabled: true, matcher: { urlPattern: '/direct' }, onRequest: true, onResponse: false }]);
    const onChange = (items: PausedItem[]) => {
      for (const it of items) {
        if (it.request.url.includes('abort')) bpm.resume(it.pauseId, { action: 'abort' });
        else bpm.resume(it.pauseId, { action: 'respond', response: { statusCode: 503, headers: {}, body: 'down' } });
      }
    };
    bpm.on('changed', onChange);
    try {
      const res = await send('/direct');
      expect(res.status).toBe(503);
      expect(res.body).toBe('down');
      await expect(send('/direct/abort')).rejects.toThrow();
    } finally {
      bpm.off('changed', onChange);
    }
  });

  it('replay goes through the proxy and is tagged', async () => {
    const status = await replay(
      { method: 'POST', url: upstream.urlFor('/replayed'), headers: { 'x-a': '1' }, body: 'again' },
      proxy.port!,
      proxy.caCert,
    );
    expect(status).toBe(200);
    const ex = await waitFor(() => store.all().find((e) => e.path === '/replayed' && e.state === 'completed'));
    expect(ex.tags).toContain('replay');
    expect(store.getDetail(ex.id)!.reqHeaders['x-devproxy-replay']).toBeUndefined();
  });

  it('intercepts HTTPS with the generated CA', async () => {
    const httpsUpstream = mockttp.getLocal({ https: await mockttp.generateCACertificate() });
    await httpsUpstream.start();
    await httpsUpstream.forGet('/secure').thenReply(200, 'secret');
    const tlsAgent = new ProxyAgent({ uri: `http://127.0.0.1:${proxy.port}`, requestTls: { ca: proxy.caCert } });
    try {
      const res = await request(httpsUpstream.urlFor('/secure'), { dispatcher: tlsAgent });
      // the client verified our MITM cert (signed by our CA) without disabling verification
      expect(res.statusCode).toBe(200);
      expect(await res.body.text()).toBe('secret');
    } finally {
      await tlsAgent.close();
      await httpsUpstream.stop();
    }
  });

  it('rewrites an HTTPS request to a plain-HTTP local server', async () => {
    const local = new URL(upstream.url); // plain http echo server on 127.0.0.1/localhost
    proxy.setRules([
      {
        id: 'local',
        name: 'to local',
        enabled: true,
        matcher: { method: 'POST', urlPattern: 'gw.example.test/be-anywhere/customer/calculate_fare' },
        actions: [{ type: 'rewriteUrl', find: 'gw.example.test/be-anywhere', replace: `127.0.0.1:${local.port}` }],
      },
    ]);
    const tlsAgent = new ProxyAgent({ uri: `http://127.0.0.1:${proxy.port}`, requestTls: { ca: proxy.caCert } });
    try {
      const res = await request('https://gw.example.test/be-anywhere/customer/calculate_fare', {
        dispatcher: tlsAgent,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      });
      expect(res.statusCode).toBe(200);
      const echo = JSON.parse(await res.body.text());
      expect(echo.path).toBe('/customer/calculate_fare');
      expect(echo.body).toBe('{"a":1}');
      expect(echo.headers.host).toBe(`127.0.0.1:${local.port}`);
    } finally {
      await tlsAgent.close();
    }
  });

  it('TLS pass-through: host rejected by the client is tunnelled untouched after restart', async () => {
    const upstreamCa = await mockttp.generateCACertificate();
    const httpsUpstream = mockttp.getLocal({ https: upstreamCa });
    await httpsUpstream.start();
    await httpsUpstream.forGet('/pt').thenReply(200, 'direct');
    // client trusts ONLY the upstream's CA, like an app that ignores user CAs
    const strict = () => new ProxyAgent({ uri: `http://127.0.0.1:${proxy.port}`, requestTls: { ca: upstreamCa.cert } });
    const errors: { host: string; cause: string }[] = [];
    const onErr = (e: { host: string; cause: string }) => errors.push(e);
    proxy.on('tlsError', onErr);
    let agent1 = strict();
    try {
      await expect(request(httpsUpstream.urlFor('/pt'), { dispatcher: agent1 })).rejects.toThrow();
      // Node reports a reset; Android's TLS stack sends a "certificate unknown" alert (cert-rejected)
      const err = await waitFor(() => errors[0]);
      expect(err.host).toBe('localhost');
      expect(['cert-rejected', 'reset']).toContain(err.cause);

      const before = proxy.port;
      proxy.setTlsPassthrough(['localhost']);
      await proxy.restart();
      expect(proxy.port).toBe(before);

      await agent1.close();
      agent1 = strict();
      const res = await request(httpsUpstream.urlFor('/pt'), { dispatcher: agent1 });
      expect(res.statusCode).toBe(200);
      expect(await res.body.text()).toBe('direct');
    } finally {
      proxy.off('tlsError', onErr);
      proxy.setTlsPassthrough([]);
      await proxy.restart();
      await agent1.close();
      await httpsUpstream.stop();
    }
  });
});
