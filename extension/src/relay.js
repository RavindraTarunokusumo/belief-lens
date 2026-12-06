// Shared by background.js (service worker) and dev/chrome-shim.js.
// handlePortMessage validates one port message, calls the proxy and reports
// events through post({event, data}). It never forwards arbitrary paths.

import { MODULE_IDS } from '../../shared/schemas.js';
import { streamFromProxy, getJson, postJson } from './sse-client.js';

export const DEFAULT_PROXY_URL = 'http://127.0.0.1:8787';
export const PORT_NAME = 'belief-lens';
export const TELEMETRY_EVENTS = ['pill_shown', 'analyze', 'module_run', 'module_open', 'run_all'];

/** Events after which the port should be closed. */
export function isTerminalEvent(name) {
  return name === 'done' || name === 'error' || name === 'health';
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Validates and normalizes a local proxy URL: http(s) on loopback only, no credentials.
 * Returns normalized origin + path (no trailing slash), or null if rejected.
 */
export function parseProxyUrl(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null;
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** Returns a clean loopback http(s) URL (origin + path) or the default. */
export function resolveProxyUrl(raw) {
  return parseProxyUrl(raw) ?? DEFAULT_PROXY_URL;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function validSource(s) {
  return (
    isObj(s) &&
    (s.kind === 'article' || s.kind === 'video') &&
    typeof s.url === 'string' &&
    typeof s.title === 'string' &&
    typeof s.text === 'string' &&
    Array.isArray(s.segments)
  );
}

/**
 * Validate a port message. Returns { ok: true, kind, path, body? } or
 * { ok: false, message }.
 */
export function validateMessage(msg) {
  if (!isObj(msg) || typeof msg.type !== 'string') {
    return { ok: false, message: 'Malformed message' };
  }
  switch (msg.type) {
    case 'triage':
      if (!validSource(msg.source)) return { ok: false, message: 'Invalid source' };
      return { ok: true, kind: 'stream', path: '/api/triage', body: { source: msg.source } };
    case 'module': {
      if (typeof msg.module !== 'string' || !MODULE_IDS.includes(msg.module)) {
        return { ok: false, message: 'Unknown module id' };
      }
      if (!validSource(msg.source)) return { ok: false, message: 'Invalid source' };
      if (msg.triage != null && !isObj(msg.triage)) {
        return { ok: false, message: 'Invalid triage' };
      }
      const body = { module: msg.module, source: msg.source };
      if (msg.triage != null) body.triage = msg.triage;
      return { ok: true, kind: 'stream', path: '/api/module', body };
    }
    case 'telemetry': {
      if (!TELEMETRY_EVENTS.includes(msg.event)) return { ok: false, message: 'Unknown event' };
      if (msg.module != null && !MODULE_IDS.includes(msg.module)) {
        return { ok: false, message: 'Unknown module id' };
      }
      if (typeof msg.url !== 'string') return { ok: false, message: 'Invalid url' };
      const body = { event: msg.event, url: msg.url };
      if (msg.module != null) body.module = msg.module;
      return { ok: true, kind: 'telemetry', path: '/api/telemetry', body };
    }
    case 'health':
      return { ok: true, kind: 'health', path: '/api/health' };
    case 'sources': {
      if (typeof msg.claim !== 'string' || !msg.claim.trim() || msg.claim.length > 600) {
        return { ok: false, message: 'Invalid claim' };
      }
      if (msg.context != null && typeof msg.context !== 'string') return { ok: false, message: 'Invalid context' };
      if (!isObj(msg.source) || typeof msg.source.url !== 'string') return { ok: false, message: 'Invalid source' };
      const s = msg.source;
      const str = (v) => (typeof v === 'string' ? v : '');
      const body = {
        claim: msg.claim,
        context: str(msg.context).slice(0, 400),
        // only what the search needs: never the page text
        source: { url: s.url, title: str(s.title), siteName: str(s.siteName) },
      };
      return { ok: true, kind: 'json', path: '/api/sources', body };
    }
    default:
      return { ok: false, message: `Unknown message type: ${msg.type}` };
  }
}

export async function handlePortMessage(msg, post, signal, proxyUrl) {
  const v = validateMessage(msg);
  if (!v.ok) {
    post({ event: 'error', data: { code: 'bad_request', message: v.message } });
    return;
  }
  const base = resolveProxyUrl(proxyUrl);
  if (v.kind === 'stream') {
    await streamFromProxy({
      proxyUrl: base,
      path: v.path,
      body: v.body,
      signal,
      onEvent: (event, data) => post({ event, data }),
    });
  } else if (v.kind === 'json') {
    // one JSON reply relayed as a single terminal 'done' or 'error'
    try {
      const data = await postJson({ proxyUrl: base, path: v.path, body: v.body, signal });
      post({ event: 'done', data });
    } catch (err) {
      post({ event: 'error', data: { code: err.code || 'upstream_error', message: err.message } });
    }
  } else if (v.kind === 'health') {
    try {
      const data = await getJson({ proxyUrl: base, path: v.path, signal });
      post({ event: 'health', data });
    } catch (err) {
      post({ event: 'error', data: { code: 'upstream_error', message: err.message } });
    }
  } else {
    // telemetry: fire-and-forget, failures are silent
    try {
      await postJson({ proxyUrl: base, path: v.path, body: v.body, signal });
    } catch {
      // ignore
    }
    post({ event: 'done', data: { ok: true } });
  }
}
