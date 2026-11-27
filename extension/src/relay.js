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

/** Returns a clean http(s) URL (origin + path) or the default. */
export function resolveProxyUrl(raw) {
  if (typeof raw !== 'string') return DEFAULT_PROXY_URL;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return DEFAULT_PROXY_URL;
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return DEFAULT_PROXY_URL;
  }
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
