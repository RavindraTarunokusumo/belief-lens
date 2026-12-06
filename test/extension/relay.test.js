import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  validateMessage,
  handlePortMessage,
  resolveProxyUrl,
  DEFAULT_PROXY_URL,
} from '../../extension/src/relay.js';

const source = {
  kind: 'article',
  url: 'https://example.com/a',
  title: 'T',
  siteName: '',
  byline: '',
  publishedTime: '',
  lang: 'en',
  text: 'hello',
  segments: [],
  durationSec: 0,
  wordCount: 1,
};

test('validateMessage rejects unknown type, bad module id, bad source', () => {
  assert.equal(validateMessage(null).ok, false);
  assert.equal(validateMessage({}).ok, false);
  assert.equal(validateMessage({ type: 'fetch', path: 'http://evil' }).ok, false);
  assert.equal(validateMessage({ type: 'module', module: 'nope', source }).ok, false);
  assert.equal(validateMessage({ type: 'module', module: '../../x', source }).ok, false);
  assert.equal(validateMessage({ type: 'triage', source: { kind: 'x' } }).ok, false);
  assert.equal(validateMessage({ type: 'telemetry', event: 'hack', url: 'u' }).ok, false);
  assert.equal(
    validateMessage({ type: 'telemetry', event: 'analyze', module: 'bad', url: 'u' }).ok,
    false,
  );
});

test('validateMessage maps accepted messages to fixed paths', () => {
  assert.equal(validateMessage({ type: 'triage', source }).path, '/api/triage');
  const m = validateMessage({ type: 'module', module: 'omissions', source, triage: { a: 1 } });
  assert.equal(m.path, '/api/module');
  assert.deepEqual(m.body, { module: 'omissions', source, triage: { a: 1 } });
  assert.equal(validateMessage({ type: 'health' }).path, '/api/health');
  assert.equal(
    validateMessage({ type: 'telemetry', event: 'run_all', url: 'u' }).path,
    '/api/telemetry',
  );
});

test('resolveProxyUrl normalizes loopback URLs and rejects remote hosts or credentials', () => {
  assert.equal(resolveProxyUrl('http://localhost:9000/'), 'http://localhost:9000');
  assert.equal(resolveProxyUrl('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
  assert.equal(resolveProxyUrl('http://[::1]:8787/'), 'http://[::1]:8787');
  assert.equal(resolveProxyUrl('https://evil.example.com/proxy'), DEFAULT_PROXY_URL);
  assert.equal(resolveProxyUrl('http://user:pass@127.0.0.1:8787'), DEFAULT_PROXY_URL);
  assert.equal(resolveProxyUrl('javascript:alert(1)'), DEFAULT_PROXY_URL);
  assert.equal(resolveProxyUrl('nonsense'), DEFAULT_PROXY_URL);
  assert.equal(resolveProxyUrl(undefined), DEFAULT_PROXY_URL);
});

test('validateMessage checks sources requests and never forwards the page text', () => {
  assert.equal(validateMessage({ type: 'sources', claim: '', source }).ok, false);
  assert.equal(validateMessage({ type: 'sources', claim: 'x'.repeat(601), source }).ok, false);
  assert.equal(validateMessage({ type: 'sources', claim: 'c', context: 5, source }).ok, false);
  assert.equal(validateMessage({ type: 'sources', claim: 'c', source: null }).ok, false);
  const v = validateMessage({ type: 'sources', claim: 'A claim', context: 'q', source });
  assert.equal(v.path, '/api/sources');
  assert.deepEqual(v.body, { claim: 'A claim', context: 'q', source: { url: source.url, title: 'T', siteName: '' } });
});

test('handlePortMessage relays sources as one done, or one error carrying the proxy code', async () => {
  let reply = { status: 200, body: { sources: [{ url: 'https://a.example/' }], usage: {}, cached: false } };
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(reply.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const posted = [];
    await handlePortMessage({ type: 'sources', claim: 'c', source }, (m) => posted.push(m), new AbortController().signal, url);
    assert.deepEqual(posted, [{ event: 'done', data: reply.body }]);
    reply = { status: 429, body: { error: { code: 'budget_exceeded', message: 'cap' } } };
    const failed = [];
    await handlePortMessage({ type: 'sources', claim: 'c', source }, (m) => failed.push(m), new AbortController().signal, url);
    assert.equal(failed.length, 1);
    assert.equal(failed[0].event, 'error');
    assert.equal(failed[0].data.code, 'budget_exceeded');
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('handlePortMessage posts a single bad_request error for invalid messages', async () => {
  const posted = [];
  await handlePortMessage({ type: 'nope' }, (m) => posted.push(m), new AbortController().signal, DEFAULT_PROXY_URL);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].event, 'error');
  assert.equal(posted[0].data.code, 'bad_request');
});

test('handlePortMessage relays triage/module/health/telemetry to the proxy', async () => {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push([req.method, req.url, body ? JSON.parse(body) : null]);
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"ok":true}');
    }
    if (req.url === '/api/telemetry') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"ok":true}');
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('event: meta\ndata: {"kind":"triage"}\n\nevent: done\ndata: {"result":{}}\n\n');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const sig = new AbortController().signal;
  try {
    const run = async (msg) => {
      const posted = [];
      await handlePortMessage(msg, (m) => posted.push(m), sig, url);
      return posted;
    };
    const t = await run({ type: 'triage', source });
    assert.deepEqual(t.map((m) => m.event), ['meta', 'done']);
    const mod = await run({ type: 'module', module: 'rhetoric', source });
    assert.deepEqual(mod.map((m) => m.event), ['meta', 'done']);
    const h = await run({ type: 'health' });
    assert.deepEqual(h, [{ event: 'health', data: { ok: true } }]);
    const tel = await run({ type: 'telemetry', event: 'analyze', url: 'https://example.com/a' });
    assert.equal(tel.at(-1).event, 'done');
    assert.deepEqual(
      seen.map((s) => s[1]),
      ['/api/triage', '/api/module', '/api/health', '/api/telemetry'],
    );
    assert.deepEqual(seen[3][2], { event: 'analyze', url: 'https://example.com/a' });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});
