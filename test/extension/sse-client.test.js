import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { streamFromProxy, getJson, createSseParser } from '../../extension/src/sse-client.js';

function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => {
          server.closeAllConnections?.();
          return new Promise((r) => server.close(r));
        },
      });
    });
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function collect(opts) {
  const events = [];
  await streamFromProxy({ ...opts, onEvent: (name, data) => events.push([name, data]) });
  return events;
}

const STREAM =
  'event: meta\ndata: {"kind":"triage","tier":"low"}\n\n' +
  'event: delta\ndata: {"text":"hel"}\n\n' +
  'event: delta\ndata: {"text":"lo"}\n\n' +
  'event: done\ndata: {"result":{"a":1}}\n\n';

test('parser: every split position yields identical events', () => {
  const expected = [
    ['meta', { kind: 'triage', tier: 'low' }],
    ['delta', { text: 'hel' }],
    ['delta', { text: 'lo' }],
    ['done', { result: { a: 1 } }],
  ];
  for (const text of [STREAM, STREAM.replace(/\n/g, '\r\n')]) {
    for (let i = 0; i <= text.length; i++) {
      const got = [];
      const p = createSseParser((n, d) => got.push([n, d]));
      p.feed(text.slice(0, i));
      p.feed(text.slice(i));
      p.end();
      assert.deepEqual(got, expected, `split at ${i}`);
    }
  }
});

test('parser: comments, multi-line data and non-JSON data', () => {
  const got = [];
  const p = createSseParser((n, d) => got.push([n, d]));
  p.feed(': keepalive\n\nevent: x\ndata: line1\ndata: line2\n\n');
  p.end();
  assert.deepEqual(got, [['x', 'line1\nline2']]);
});

test('streams events over HTTP with chunks split mid-line and mid-event', async () => {
  const srv = await serve(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    assert.equal(req.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(body), { hi: 1 });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const pieces = [STREAM.slice(0, 9), STREAM.slice(9, 40), STREAM.slice(40, 41), STREAM.slice(41)];
    for (const piece of pieces) {
      res.write(piece);
      await wait(15);
    }
    res.end();
  });
  try {
    const events = await collect({ proxyUrl: srv.url, path: '/api/triage', body: { hi: 1 } });
    assert.deepEqual(
      events.map((e) => e[0]),
      ['meta', 'delta', 'delta', 'done'],
    );
    assert.deepEqual(events[3][1], { result: { a: 1 } });
  } finally {
    await srv.close();
  }
});

test('stream ending without a terminal event yields exactly one error', async () => {
  const srv = await serve((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('event: meta\ndata: {}\n\nevent: delta\ndata: {"text":"x"}\n\n');
  });
  try {
    const events = await collect({ proxyUrl: srv.url, path: '/p', body: {} });
    assert.deepEqual(
      events.map((e) => e[0]),
      ['meta', 'delta', 'error'],
    );
    assert.equal(events[2][1].code, 'upstream_error');
  } finally {
    await srv.close();
  }
});

test('events after a terminal event are ignored', async () => {
  const srv = await serve((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('event: done\ndata: {"result":{}}\n\nevent: error\ndata: {"code":"x","message":"y"}\n\n');
  });
  try {
    const events = await collect({ proxyUrl: srv.url, path: '/p', body: {} });
    assert.deepEqual(events.map((e) => e[0]), ['done']);
  } finally {
    await srv.close();
  }
});

test('non-2xx JSON body becomes an error with its message', async () => {
  const srv = await serve((req, res) => {
    req.resume();
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'forbidden', message: 'Origin not allowed' } }));
  });
  try {
    const events = await collect({ proxyUrl: srv.url, path: '/p', body: {} });
    assert.equal(events.length, 1);
    assert.equal(events[0][0], 'error');
    assert.equal(events[0][1].code, 'upstream_error');
    assert.equal(events[0][1].message, 'Origin not allowed');
  } finally {
    await srv.close();
  }
});

test('network failure becomes an upstream_error', async () => {
  const srv = await serve(() => {});
  const url = srv.url;
  await srv.close();
  const events = await collect({ proxyUrl: url, path: '/p', body: {} });
  assert.equal(events.length, 1);
  assert.equal(events[0][1].code, 'upstream_error');
});

test('abort mid-stream yields exactly one aborted error', async () => {
  const srv = await serve((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: meta\ndata: {}\n\n');
    // never finishes
  });
  try {
    const ac = new AbortController();
    const events = [];
    const p = streamFromProxy({
      proxyUrl: srv.url,
      path: '/p',
      body: {},
      signal: ac.signal,
      onEvent: (n, d) => {
        events.push([n, d]);
        if (n === 'meta') setTimeout(() => ac.abort(), 10);
      },
    });
    await p;
    assert.deepEqual(events.map((e) => e[0]), ['meta', 'error']);
    assert.equal(events[1][1].code, 'aborted');
  } finally {
    await srv.close();
  }
});

test('already-aborted signal yields aborted', async () => {
  const srv = await serve(() => {});
  try {
    const ac = new AbortController();
    ac.abort();
    const events = await collect({ proxyUrl: srv.url, path: '/p', body: {}, signal: ac.signal });
    assert.equal(events.length, 1);
    assert.equal(events[0][1].code, 'aborted');
  } finally {
    await srv.close();
  }
});

test('getJson returns parsed JSON and throws on errors', async () => {
  const srv = await serve((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true,"phase":2}');
    } else {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":"boom"}');
    }
  });
  try {
    assert.deepEqual(await getJson({ proxyUrl: srv.url, path: '/api/health' }), {
      ok: true,
      phase: 2,
    });
    await assert.rejects(getJson({ proxyUrl: srv.url, path: '/nope' }), /boom/);
  } finally {
    await srv.close();
  }
});
