// POST JSON to the local proxy and parse the text/event-stream response.
// Works in the service worker, in pages and in Node (global fetch).
// Guarantees exactly one terminal event ('done' | 'error') per call.

function joinUrl(base, path) {
  return String(base).replace(/\/+$/, '') + path;
}

function errorMessageFromBody(text, status) {
  try {
    const j = JSON.parse(text);
    const m =
      (j && j.error && typeof j.error === 'object' && j.error.message) ||
      (j && typeof j.error === 'string' && j.error) ||
      (j && j.message);
    if (m) return String(m);
  } catch {
    // not JSON
  }
  const t = String(text || '').trim().slice(0, 200);
  return t ? `HTTP ${status}: ${t}` : `HTTP ${status}`;
}

function isAbort(err, signal) {
  return (signal && signal.aborted) || (err && err.name === 'AbortError');
}

/** Incremental SSE parser. feed(chunkString) / end(). */
export function createSseParser(dispatch) {
  let buf = '';
  let event = '';
  let data = [];

  const flush = () => {
    if (data.length || event) {
      const raw = data.join('\n');
      let parsed = raw;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // leave as string
      }
      dispatch(event || 'message', parsed);
    }
    event = '';
    data = [];
  };

  const line = (l) => {
    if (l === '') return flush();
    if (l.startsWith(':')) return;
    const i = l.indexOf(':');
    const field = i === -1 ? l : l.slice(0, i);
    let value = i === -1 ? '' : l.slice(i + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  };

  return {
    feed(chunk) {
      buf += chunk;
      // Hold back a trailing \r: it may be the first half of \r\n.
      let hold = '';
      if (buf.endsWith('\r')) {
        hold = '\r';
        buf = buf.slice(0, -1);
      }
      const parts = buf.split(/\r\n|\n|\r/);
      buf = parts.pop() + hold;
      for (const p of parts) line(p);
    },
    end() {
      if (buf) line(buf.replace(/\r$/, ''));
      buf = '';
      flush();
    },
  };
}

export async function streamFromProxy({ proxyUrl, path, body, onEvent, signal }) {
  let terminal = false;
  const emit = (name, data) => {
    if (terminal) return;
    if (name === 'done' || name === 'error') terminal = true;
    try {
      onEvent(name, data);
    } catch {
      // a throwing listener must not break the stream
    }
  };
  const fail = (code, message) => emit('error', { code, message });

  let res;
  try {
    res = await fetch(joinUrl(proxyUrl, path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body ?? {}),
      signal,
    });
  } catch (err) {
    if (isAbort(err, signal)) return fail('aborted', 'Request aborted');
    return fail(
      'upstream_error',
      `Could not reach the Belief Lens proxy at ${proxyUrl}. Is it running?`,
    );
  }

  if (!res.ok) {
    let text = '';
    try {
      text = await res.text();
    } catch {
      // ignore
    }
    return fail('upstream_error', errorMessageFromBody(text, res.status));
  }
  if (!res.body) return fail('upstream_error', 'Proxy returned an empty response');

  const parser = createSseParser(emit);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.feed(decoder.decode(value, { stream: true }));
      if (terminal) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        return;
      }
    }
    parser.feed(decoder.decode());
    parser.end();
  } catch (err) {
    if (isAbort(err, signal)) return fail('aborted', 'Request aborted');
    return fail('upstream_error', 'Connection to the proxy was interrupted');
  }
  if (signal && signal.aborted) return fail('aborted', 'Request aborted');
  fail('upstream_error', 'Stream ended before a result was received');
}

/** GET JSON (health). Throws Error with a readable message on failure. */
export async function getJson({ proxyUrl, path, signal }) {
  let res;
  try {
    res = await fetch(joinUrl(proxyUrl, path), { method: 'GET', signal });
  } catch {
    throw new Error(`Could not reach the Belief Lens proxy at ${proxyUrl}. Is it running?`);
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new Error(errorMessageFromBody(text, res.status));
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Proxy returned a response that is not JSON');
  }
}

/** POST JSON, expect a JSON reply (telemetry, sources). Throws Error (with `.code` from the proxy's error body when present) on failure. */
export async function postJson({ proxyUrl, path, body, signal }) {
  let res;
  try {
    res = await fetch(joinUrl(proxyUrl, path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal,
    });
  } catch (err) {
    const e = new Error(isAbort(err, signal) ? 'Request aborted' : `Could not reach the Belief Lens proxy at ${proxyUrl}. Is it running?`);
    e.code = isAbort(err, signal) ? 'aborted' : 'upstream_error';
    throw e;
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    const e = new Error(errorMessageFromBody(text, res.status));
    try {
      const code = JSON.parse(text)?.error?.code;
      if (typeof code === 'string') e.code = code;
    } catch {
      // not JSON
    }
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}
