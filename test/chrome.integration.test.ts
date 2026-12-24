import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as mockttp from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromeArgs, findChrome, spkiHash } from '../src/browser/ChromeLauncher';
import { BreakpointManager } from '../src/proxy/BreakpointManager';
import { ensureCa, ProxyServer } from '../src/proxy/ProxyServer';
import { TrafficStore } from '../src/proxy/TrafficStore';

const chrome = findChrome();
const store = new TrafficStore(100, 5);
let proxy: ProxyServer;
let upstream: mockttp.Mockttp;
let dir: string;

describe('spkiHash', () => {
  it('is base64 sha256 of the public key', async () => {
    const ca = await mockttp.generateCACertificate();
    expect(spkiHash(ca.cert)).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });
});

describe.skipIf(!chrome)('Chrome through the proxy', () => {
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devkit-chrome-'));
    upstream = mockttp.getLocal({ https: await mockttp.generateCACertificate() });
    await upstream.start();
    await upstream.forGet('/page').thenReply(200, '<html><body><h1 id="ok">served-through-devkit</h1></body></html>', {
      'content-type': 'text/html',
    });
    proxy = new ProxyServer(store, new BreakpointManager(2000), await ensureCa(dir), ['localhost']);
    await proxy.start(19000 + Math.floor(Math.random() * 1000));
  });

  afterAll(async () => {
    await proxy?.stop();
    await upstream?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('trusts the HTTP DevKit CA via SPKI and is recorded, including localhost', async () => {
    const url = `https://localhost:${upstream.port}/page`;
    const args = chromeArgs({
      chromePath: chrome!,
      proxyPort: proxy.port!,
      caCertPem: proxy.caCert,
      profileDir: path.join(dir, 'profile'),
      url,
      extraArgs: ['--headless=new', '--dump-dom', '--virtual-time-budget=3000'],
    });
    const dom = await new Promise<string>((resolve, reject) =>
      execFile(chrome!, args, { timeout: 30_000 }, (err, out) => (err && !out ? reject(err) : resolve(out))),
    );
    // a certificate error would render Chrome's interstitial instead of our page
    expect(dom).toContain('served-through-devkit');
    const ex = store.all().find((e) => e.url === url);
    expect(ex?.status).toBe(200);
  }, 40_000);
});
