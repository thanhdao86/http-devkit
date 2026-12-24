import { ProxyAgent, request } from 'undici';
import type { EditableRequest } from '../shared/types';
import { REPLAY_HEADER } from './ProxyServer';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'host',
  'te',
  'trailer',
]);

/**
 * Re-sends a request *through our own proxy* so the result shows up in the
 * traffic list (tagged "replay") and rules/breakpoints still apply.
 */
export async function replay(req: EditableRequest, proxyPort: number, caCert: string): Promise<number> {
  const agent = new ProxyAgent({
    uri: `http://127.0.0.1:${proxyPort}`,
    requestTls: { ca: caCert },
  });
  try {
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || k.startsWith(':') || HOP_BY_HOP.has(k.toLowerCase())) continue;
      headers[k] = v;
    }
    headers[REPLAY_HEADER] = '1';
    const method = req.method.toUpperCase();
    const res = await request(req.url, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : req.body,
      dispatcher: agent,
    });
    await res.body.dump();
    return res.statusCode;
  } finally {
    await agent.close();
  }
}
