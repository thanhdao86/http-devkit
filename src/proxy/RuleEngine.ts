import type {
  EditableRequest,
  EditableResponse,
  HeaderMap,
  Matcher,
  Rule,
} from '../shared/types';
import { textToHeaders } from '../shared/types';

// ---------- matching ----------

const regexCache = new Map<string, RegExp | null>();

function compile(pattern: string, isRegex: boolean): RegExp | null {
  const key = (isRegex ? 'r:' : 'g:') + pattern;
  if (regexCache.has(key)) return regexCache.get(key)!;
  let re: RegExp | null;
  try {
    if (isRegex) {
      re = new RegExp(pattern, 'i');
    } else {
      // glob: `*` = anything, everything else literal, anchored on the full URL
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      re = new RegExp(`^${escaped}$`, 'i');
    }
  } catch {
    re = null; // invalid user regex never matches
  }
  regexCache.set(key, re);
  return re;
}

export function matches(matcher: Matcher, method: string, url: string): boolean {
  if (matcher.method && matcher.method.toUpperCase() !== method.toUpperCase()) return false;
  const pattern = matcher.urlPattern?.trim();
  if (!pattern) return true;
  if (matcher.isRegex || pattern.includes('*')) {
    const re = compile(pattern, !!matcher.isRegex);
    return !!re && re.test(url);
  }
  return url.toLowerCase().includes(pattern.toLowerCase());
}

export function findRule(rules: Rule[], method: string, url: string): Rule | undefined {
  return rules.find((r) => r.enabled && matches(r.matcher, method, url));
}

// ---------- applying actions ----------

export interface RequestOutcome {
  request: EditableRequest;
  delayMs: number;
  /** set when the rule answers the request itself */
  response?: EditableResponse;
  fail?: 'close' | 'reset';
  changed: boolean;
}

function setHeader(headers: HeaderMap, name: string, value: string): HeaderMap {
  const lower = name.toLowerCase();
  const out: HeaderMap = {};
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() !== lower) out[k] = v;
  out[lower] = value;
  return out;
}

function removeHeader(headers: HeaderMap, name: string): HeaderMap {
  const lower = name.toLowerCase();
  const out: HeaderMap = {};
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() !== lower) out[k] = v;
  return out;
}

function replaceText(body: string, find: string | undefined, replace: string): string {
  if (!find) return replace;
  return body.split(find).join(replace);
}

const LOCAL_HOST = /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|10\.0\.2\.2|host\.docker\.internal)$/i;

/** https://localhost:8081/x → http://localhost:8081/x (only for loopback/dev hosts). */
export function downgradeLocalHttps(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !LOCAL_HOST.test(u.hostname)) return url;
    return 'http:' + url.slice(url.indexOf(':') + 1);
  } catch {
    return url;
  }
}

export function applyRequestActions(rule: Rule, input: EditableRequest): RequestOutcome {
  let req: EditableRequest = { ...input, headers: { ...input.headers } };
  let delayMs = 0;
  let changed = false;
  for (const a of rule.actions) {
    switch (a.type) {
      case 'delay':
        delayMs += Math.max(0, Number(a.ms) || 0);
        break;
      case 'setRequestHeader':
        req.headers = setHeader(req.headers, a.name, a.value);
        changed = true;
        break;
      case 'removeRequestHeader':
        req.headers = removeHeader(req.headers, a.name);
        changed = true;
        break;
      case 'rewriteUrl': {
        let url = req.url;
        if (a.isRegex) {
          try {
            url = url.replace(new RegExp(a.find), a.replace);
          } catch {
            /* invalid regex: ignore */
          }
        } else {
          url = url.split(a.find).join(a.replace);
        }
        if (url !== req.url) {
          // "gw.example.com" → "localhost:8081" keeps the app's https://, but a local dev
          // server almost always speaks plain HTTP: use http:// unless https:// was written
          if (!/https:\/\//i.test(a.replace)) url = downgradeLocalHttps(url);
          req.url = url;
          changed = true;
        }
        break;
      }
      case 'replaceRequestBody':
        req.body = replaceText(req.body, a.find, a.replace);
        changed = true;
        break;
      case 'mockResponse':
        return {
          request: req,
          delayMs,
          changed,
          response: {
            statusCode: Number(a.status) || 200,
            headers: textToHeaders(a.headers || ''),
            body: a.body ?? '',
          },
        };
      case 'fail':
        return { request: req, delayMs, changed, fail: a.mode };
      default:
        break; // response-phase actions are handled in applyResponseActions
    }
  }
  return { request: req, delayMs, changed };
}

export function hasResponseActions(rule: Rule): boolean {
  return rule.actions.some(
    (a) => a.type === 'setResponseStatus' || a.type === 'setResponseHeader' || a.type === 'replaceResponseBody',
  );
}

export function applyResponseActions(rule: Rule, input: EditableResponse): EditableResponse {
  let res: EditableResponse = { ...input, headers: { ...input.headers } };
  for (const a of rule.actions) {
    switch (a.type) {
      case 'setResponseStatus':
        res.statusCode = Number(a.status) || res.statusCode;
        res.statusMessage = undefined;
        break;
      case 'setResponseHeader':
        res.headers = setHeader(res.headers, a.name, a.value);
        break;
      case 'replaceResponseBody':
        res.body = replaceText(res.body, a.find, a.replace);
        break;
      default:
        break;
    }
  }
  return res;
}
