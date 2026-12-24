import { describe, expect, it } from 'vitest';
import { parseCompanionOutput, parseCompanionState } from '../src/adb/AdbManager';
import { migrateDeviceConfig } from '../src/shared/types';

const live =
  'SERVICE dev.devproxy.vpn/.ProxyVpnService 1a2b pid=1234 user=0\n  Client:\n    DEVKIT_STATE {"running":true,"port":8000,"packages":[],"transparent":true,"selectionChangedAt":5,"stoppedAt":0,"startedAt":9,"caTrusted":"system","appVersion":6}\n';
const file =
  '{"running":true,"port":8000,"packages":["vn.oneoffice.oneoffice"],"transparent":true,"selectionChangedAt":7,"stoppedAt":12,"startedAt":9,"caTrusted":"none","appVersion":6}';

describe('companion state', () => {
  it('parses the live dumpsys line', () => {
    const s = parseCompanionState(live)!;
    expect(s).toMatchObject({ running: true, port: 8000, packages: [], caTrusted: 'system', appVersion: 6, selectionChangedAt: 5 });
  });

  it('returns undefined when the service is not running and there is no state file', () => {
    expect(parseCompanionOutput('No services match\nDEVKIT_FILE cat: /sdcard/...: No such file or directory')).toBeUndefined();
    expect(parseCompanionState('garbage DEVKIT_STATE {not json}')).toBeUndefined();
  });

  it('prefers the live state over the file', () => {
    const s = parseCompanionOutput(`${live}DEVKIT_FILE ${file}`)!;
    expect(s.running).toBe(true);
    expect(s.caTrusted).toBe('system');
  });

  it('falls back to the state file and marks it not running', () => {
    const s = parseCompanionOutput(`No services match\nDEVKIT_FILE ${file}`)!;
    expect(s).toMatchObject({ running: false, packages: ['vn.oneoffice.oneoffice'], stoppedAt: 12, caTrusted: 'none' });
  });

  it('normalises unknown CA values', () => {
    expect(parseCompanionState('DEVKIT_STATE {"running":false,"caTrusted":"weird"}')!.caTrusted).toBe('unknown');
  });
});

describe('migrateDeviceConfig', () => {
  it('maps old "all" (global proxy) to the VPN for every app', () => {
    expect(migrateDeviceConfig({ mode: 'all', packages: ['a'], transparent: false })).toEqual({ packages: [] });
  });
  it('keeps the old selected apps', () => {
    expect(migrateDeviceConfig({ mode: 'apps', packages: ['a', 'b'], transparent: true })).toEqual({ packages: ['a', 'b'] });
  });
  it('passes new configs through and tolerates junk', () => {
    expect(migrateDeviceConfig({ packages: ['x'], changedAt: 3 })).toEqual({ packages: ['x'], changedAt: 3, legacyProxy: undefined });
    expect(migrateDeviceConfig(undefined)).toEqual({ packages: [], changedAt: undefined, legacyProxy: undefined });
  });
});
