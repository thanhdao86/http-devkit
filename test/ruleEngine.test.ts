import { describe, expect, it } from 'vitest';
import { applyRequestActions, applyResponseActions, downgradeLocalHttps, findRule, matches } from '../src/proxy/RuleEngine';
import type { Rule } from '../src/shared/types';
import { headersToText, textToHeaders } from '../src/shared/types';

const rule = (p: Partial<Rule>): Rule => ({
  id: 'r',
  name: 'r',
  enabled: true,
  matcher: {},
  actions: [],
  ...p,
});

describe('matches', () => {
  it('plain text = contains (case-insensitive)', () => {
    expect(matches({ urlPattern: 'api/LOGIN' }, 'GET', 'https://x.com/api/login?a=1')).toBe(true);
    expect(matches({ urlPattern: 'logout' }, 'GET', 'https://x.com/api/login')).toBe(false);
  });
  it('glob is anchored over full URL', () => {
    expect(matches({ urlPattern: 'https://*.x.com/api/*' }, 'GET', 'https://a.x.com/api/v1')).toBe(true);
    expect(matches({ urlPattern: '*/api/v1' }, 'GET', 'https://a.x.com/api/v1/more')).toBe(false);
  });
  it('regex and method', () => {
    expect(matches({ urlPattern: 'users/\\d+$', isRegex: true, method: 'post' }, 'POST', 'http://h/users/12')).toBe(true);
    expect(matches({ urlPattern: 'users/\\d+$', isRegex: true, method: 'GET' }, 'POST', 'http://h/users/12')).toBe(false);
  });
  it('invalid regex never matches', () => {
    expect(matches({ urlPattern: '([', isRegex: true }, 'GET', 'http://h/([')).toBe(false);
  });
});

describe('findRule', () => {
  it('first enabled match wins', () => {
    const rules = [
      rule({ id: 'a', enabled: false, matcher: { urlPattern: 'x' } }),
      rule({ id: 'b', matcher: { urlPattern: 'x' } }),
      rule({ id: 'c', matcher: { urlPattern: 'x' } }),
    ];
    expect(findRule(rules, 'GET', 'http://x')?.id).toBe('b');
  });
});

describe('actions', () => {
  const req = { method: 'GET', url: 'http://old.host/a', headers: { 'X-Keep': '1', authorization: 't' }, body: 'hello world' };

  it('modifies request headers, url and body', () => {
    const out = applyRequestActions(
      rule({
        actions: [
          { type: 'setRequestHeader', name: 'X-Env', value: 'qa' },
          { type: 'removeRequestHeader', name: 'Authorization' },
          { type: 'rewriteUrl', find: 'old.host', replace: 'new.host' },
          { type: 'replaceRequestBody', find: 'world', replace: 'there' },
          { type: 'delay', ms: 50 },
        ],
      }),
      req,
    );
    expect(out.changed).toBe(true);
    expect(out.delayMs).toBe(50);
    expect(out.request.url).toBe('http://new.host/a');
    expect(out.request.headers).toEqual({ 'X-Keep': '1', 'x-env': 'qa' });
    expect(out.request.body).toBe('hello there');
  });

  it('rewrite to a local dev server switches https to http unless https:// is written', () => {
    const https = { ...req, url: 'https://gw.veep.me/be-anywhere/customer/calculate_fare?x=1' };
    const to = (replace: string, find = 'gw.veep.me/be-anywhere') =>
      applyRequestActions(rule({ actions: [{ type: 'rewriteUrl', find, replace }] }), https).request.url;
    expect(to('127.0.0.1:8081')).toBe('http://127.0.0.1:8081/customer/calculate_fare?x=1');
    expect(to('localhost:8081')).toBe('http://localhost:8081/customer/calculate_fare?x=1');
    expect(to('https://localhost:8443', 'https://gw.veep.me/be-anywhere')).toBe('https://localhost:8443/customer/calculate_fare?x=1');
    expect(to('stg.veep.me/be-anywhere')).toBe('https://stg.veep.me/be-anywhere/customer/calculate_fare?x=1');
    expect(downgradeLocalHttps('https://[::1]:3000/a')).toBe('http://[::1]:3000/a');
    expect(downgradeLocalHttps('https://10.0.2.2/a')).toBe('http://10.0.2.2/a');
  });

  it('mock response stops processing', () => {
    const out = applyRequestActions(
      rule({
        actions: [
          { type: 'mockResponse', status: 418, headers: 'Content-Type: application/json', body: '{"ok":1}' },
          { type: 'setRequestHeader', name: 'x', value: 'y' },
        ],
      }),
      req,
    );
    expect(out.response).toEqual({ statusCode: 418, headers: { 'content-type': 'application/json' }, body: '{"ok":1}' });
    expect(out.request.headers['x']).toBeUndefined();
  });

  it('response actions', () => {
    const res = applyResponseActions(
      rule({
        actions: [
          { type: 'setResponseStatus', status: 500 },
          { type: 'setResponseHeader', name: 'X-A', value: 'b' },
          { type: 'replaceResponseBody', find: '"admin":false', replace: '"admin":true' },
        ],
      }),
      { statusCode: 200, statusMessage: 'OK', headers: {}, body: '{"admin":false}' },
    );
    expect(res).toEqual({ statusCode: 500, statusMessage: undefined, headers: { 'x-a': 'b' }, body: '{"admin":true}' });
  });
});

describe('header text', () => {
  it('round-trips, including repeated headers', () => {
    const h = { 'set-cookie': ['a=1', 'b=2'], 'content-type': 'text/plain' };
    expect(textToHeaders(headersToText(h))).toEqual(h);
  });
});
