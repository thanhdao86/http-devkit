import { describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as mockttp from 'mockttp';
import { parseDevices, subjectHashOld } from '../src/adb/AdbManager';
import { BreakpointManager } from '../src/proxy/BreakpointManager';
import { TrafficStore } from '../src/proxy/TrafficStore';

describe('TrafficStore', () => {
  const add = (s: TrafficStore, id: string) =>
    s.addRequest({ id, method: 'GET', url: `http://h/${id}`, protocol: 'http', headers: {}, startTime: Date.now() });

  it('evicts oldest beyond max and reports removals', () => {
    const s = new TrafficStore(3, 1000);
    const batches: any[] = [];
    s.on('batch', (b) => batches.push(b));
    for (const id of ['a', 'b', 'c', 'd', 'e']) add(s, id);
    s.flush();
    expect(s.all().map((e) => e.id)).toEqual(['c', 'd', 'e']);
    expect(batches[0].removed.sort()).toEqual(['a', 'b']);
    expect(batches[0].upserts.map((e: any) => e.id)).toEqual(['c', 'd', 'e']);
  });

  it('keeps tags added before the request is recorded', () => {
    const s = new TrafficStore();
    s.addTag('x', 'mock: A');
    add(s, 'x');
    expect(s.all()[0].tags).toEqual(['mock: A']);
  });

  it('shows binary bodies as base64', () => {
    const s = new TrafficStore();
    s.addRequest({ id: 'b', method: 'POST', url: 'http://h/', protocol: 'http', headers: {}, body: Buffer.from([0, 1, 2, 255]), startTime: 0 });
    expect(s.getDetail('b')!.reqBody).toEqual({ data: 'AAEC/w==', encoding: 'base64', size: 4, truncated: false });
  });
});

describe('BreakpointManager', () => {
  it('auto-continues after timeout', async () => {
    const b = new BreakpointManager(20);
    const r = await b.pauseRequest('1', { method: 'GET', url: 'u', headers: {}, body: '' });
    expect(r).toEqual({ action: 'continue' });
    expect(b.list()).toEqual([]);
  });

  it('only breaks on enabled matching phase', () => {
    const b = new BreakpointManager();
    b.setBreakpoints([{ id: '1', enabled: true, matcher: { urlPattern: '/x' }, onRequest: false, onResponse: true }]);
    expect(b.shouldBreak('request', 'GET', 'http://h/x')).toBe(false);
    expect(b.shouldBreak('response', 'GET', 'http://h/x')).toBe(true);
    expect(b.shouldBreak('response', 'GET', 'http://h/y')).toBe(false);
  });
});

describe('parseDevices', () => {
  it('parses adb devices -l', () => {
    const out = `List of devices attached
emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1
R58M12ABC              unauthorized usb:1-1 transport_id:2

`;
    expect(parseDevices(out)).toEqual([
      { serial: 'emulator-5554', state: 'device', model: 'sdk gphone64 arm64' },
      { serial: 'R58M12ABC', state: 'unauthorized', model: undefined },
    ]);
  });
});

describe('subjectHashOld', () => {
  it('matches `openssl x509 -subject_hash_old` (Android system CA file name)', async () => {
    const { cert } = await mockttp.generateCACertificate({ subject: { commonName: 'DevProxy CA (local dev only)', organizationName: 'DevProxy' } });
    let expected: string;
    try {
      const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'h-')), 'c.pem');
      fs.writeFileSync(f, cert);
      expected = execFileSync('openssl', ['x509', '-in', f, '-noout', '-subject_hash_old']).toString().trim();
    } catch {
      return; // openssl not available
    }
    expect(subjectHashOld(cert)).toBe(expected);
  });
});
