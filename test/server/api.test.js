import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { parseModelJson } from '../../server/openrouter.js';
import { ARTICLE, RESULTS, TEST_KEY, VIDEO, post, startApp, startMock, stream, testConfig } from './helpers.js';

let mock;
let app;
const apps = [];
async function boot(opts = {}) {
  app = await startApp({ mock, ...opts });
  apps.push(app);
  return app;
}

before(async () => {
  mock = await startMock();
});
after(async () => {
  await mock.close();
});
beforeEach(() => {
  mock.requests.length = 0;
  mock.mode = 'ok';
  mock.results = {};
  mock.closedCount = 0;
  mock.onClosed = null;
  mock.onHang = null;
});
afterEach(async () => {
  while (apps.length) await apps.pop().close();
});

const names = (events) => events.map((e) => e.event);

describe('health', () => {
  it('reports hasKey true without leaking the key', async () => {
    await boot();
    const res = await fetch(`${app.base}/api/health`);
    const text = await res.text();
    const j = JSON.parse(text);
    assert.equal(j.ok, true);
    assert.equal(j.hasKey, true);
    assert.equal(j.phase, 2);
    assert.deepEqual(Object.keys(j.tiers).sort(), ['high', 'low']);
    assert.equal(j.budget.capUsd, 4);
    assert.ok(!text.includes(TEST_KEY));
    assert.ok(!text.includes('sk-or'));
  });

  it('reports hasKey false when no key is configured, and triage answers no_key', async () => {
    await boot({ apiKey: '' });
    const j = await (await fetch(`${app.base}/api/health`)).json();
    assert.equal(j.hasKey, false);
    const { events } = await stream(app, '/api/triage', { source: ARTICLE });
    assert.equal(events.length, 1);
    assert.equal(events[0].data.code, 'no_key');
    assert.equal(mock.requests.length, 0);
  });
});

describe('request guard', () => {
  it('rejects an evil https origin with 403', async () => {
    await boot();
    const res = await fetch(`${app.base}/api/health`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    const r2 = await post(app, '/api/triage', { source: ARTICLE }, { origin: 'https://evil.example' });
    assert.equal(r2.status, 403);
    assert.equal(mock.requests.length, 0);
  });

  it('allows chrome-extension, same-origin and absent Origin; echoes CORS only for allowed', async () => {
    await boot();
    const ext = await fetch(`${app.base}/api/health`, { headers: { Origin: 'chrome-extension://abcdefghijklmnop' } });
    assert.equal(ext.status, 200);
    assert.equal(ext.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop');
    const same = await fetch(`${app.base}/api/health`, { headers: { Origin: app.base } });
    assert.equal(same.status, 200);
    assert.equal(same.headers.get('access-control-allow-origin'), app.base);
    const localhost = await fetch(`${app.base}/api/health`, { headers: { Origin: `http://localhost:${app.port}` } });
    assert.equal(localhost.status, 200);
    const none = await fetch(`${app.base}/api/health`);
    assert.equal(none.status, 200);
    assert.equal(none.headers.get('access-control-allow-origin'), null);
    // Same host, wrong port is not our origin.
    const wrongPort = await fetch(`${app.base}/api/health`, { headers: { Origin: 'http://127.0.0.1:1' } });
    assert.equal(wrongPort.status, 403);
  });

  it('restricts extension ids when allowedExtensionIds is set', async () => {
    const config = testConfig();
    config.server.allowedExtensionIds = ['goodid'];
    await boot({ config });
    const good = await fetch(`${app.base}/api/health`, { headers: { Origin: 'chrome-extension://goodid' } });
    assert.equal(good.status, 200);
    const bad = await fetch(`${app.base}/api/health`, { headers: { Origin: 'chrome-extension://otherid' } });
    assert.equal(bad.status, 403);
  });

  it('answers preflight for allowed origins and refuses others', async () => {
    await boot();
    const ok = await fetch(`${app.base}/api/triage`, {
      method: 'OPTIONS',
      headers: { Origin: 'chrome-extension://abc', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
    });
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('access-control-allow-origin'), 'chrome-extension://abc');
    assert.match(ok.headers.get('access-control-allow-headers'), /content-type/i);
    const bad = await fetch(`${app.base}/api/triage`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    assert.equal(bad.status, 403);
  });

  it('rejects a spoofed Host header (DNS rebinding)', async () => {
    await boot();
    const status = await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: app.port, path: '/api/health', headers: { Host: 'evil.example:8787' } }, (r) => {
          r.resume();
          resolve(r.statusCode);
        })
        .on('error', reject);
    });
    assert.equal(status, 403);
  });

  it('returns 415 for non-JSON content types', async () => {
    await boot();
    const res = await fetch(`${app.base}/api/triage`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(res.status, 415);
    const none = await fetch(`${app.base}/api/telemetry`, { method: 'POST', body: '{}' });
    assert.equal(none.status, 415);
  });

  it('accepts application/json with a charset parameter', async () => {
    await boot();
    const res = await post(app, '/api/telemetry', { event: 'analyze', url: 'https://x.test/' }, { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    assert.equal(res.status, 200);
  });

  it('returns 413 for bodies over 2 MB', async () => {
    await boot();
    const big = JSON.stringify({ source: { ...ARTICLE, text: 'a'.repeat(2.2 * 1024 * 1024) } });
    const res = await post(app, '/api/triage', big);
    assert.equal(res.status, 413);
    assert.equal(mock.requests.length, 0);
  });

  it('returns 400 for malformed JSON bodies', async () => {
    await boot();
    const res = await post(app, '/api/triage', '{not json');
    assert.equal(res.status, 400);
  });
});

describe('triage stream', () => {
  it('emits meta, deltas, then one done with parsed result and usage', async () => {
    await boot();
    const { status, events, res } = await stream(app, '/api/triage', { source: ARTICLE });
    assert.equal(status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const n = names(events);
    assert.equal(n[0], 'meta');
    assert.equal(n.at(-1), 'done');
    assert.equal(n.filter((x) => x === 'done' || x === 'error').length, 1);
    assert.ok(n.slice(1, -1).every((x) => x === 'delta'));
    assert.ok(n.filter((x) => x === 'delta').length > 3);

    const meta = events[0].data;
    assert.equal(meta.kind, 'triage');
    assert.equal(meta.tier, 'low');
    assert.equal(meta.escalated, false);
    assert.equal(meta.grounded, false);
    assert.equal(typeof meta.model, 'string');

    const joined = events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('');
    assert.deepEqual(JSON.parse(joined), RESULTS.triage);

    const done = events.at(-1).data;
    assert.deepEqual(done.result, RESULTS.triage);
    assert.deepEqual(done.usage, { promptTokens: 1500, completionTokens: 90, cachedTokens: 120, costUsd: 0.0042 });
    assert.ok(done.latencyMs >= 0);
    assert.ok(done.ttftMs >= 0 && done.ttftMs <= done.latencyMs);
  });

  it('sends the documented upstream request', async () => {
    await boot();
    await stream(app, '/api/triage', { source: ARTICLE });
    assert.equal(mock.requests.length, 1);
    const r = mock.requests[0];
    assert.equal(r.url, '/chat/completions');
    assert.equal(r.headers.authorization, `Bearer ${TEST_KEY}`);
    assert.equal(r.headers['http-referer'], 'http://127.0.0.1');
    assert.equal(r.headers['x-title'], 'Belief Lens');
    const b = r.body;
    const cfg = testConfig();
    assert.equal(b.model, cfg.tiers.low.model);
    assert.equal(b.stream, true);
    assert.deepEqual(b.usage, { include: true });
    assert.equal(b.response_format.type, 'json_schema');
    assert.equal(b.response_format.json_schema.name, 'triage');
    assert.equal(b.response_format.json_schema.strict, true);
    assert.equal(b.response_format.json_schema.schema.type, 'object');
    assert.equal(b.max_tokens, cfg.limits.maxTokens.triage);
    assert.equal(b.temperature, cfg.defaults.temperature);
    assert.deepEqual(b.reasoning, cfg.defaults.reasoning);
    assert.equal(b.tools, undefined);
  });

  it('truncates triage input but not module input', async () => {
    const config = testConfig();
    config.limits.triageMaxChars = 200;
    await boot({ config });
    const long = { ...ARTICLE, text: Array.from({ length: 40 }, (_, i) => `Paragraph number ${i} has some words in it.`).join('\n\n') };
    await stream(app, '/api/triage', { source: long });
    await stream(app, '/api/module', { module: 'core_claim', source: long });
    const triageSys = JSON.stringify(mock.requests[0].body.messages[0]);
    const moduleSys = JSON.stringify(mock.requests[1].body.messages[0]);
    assert.ok(triageSys.includes('[... truncated ...]'));
    assert.ok(!moduleSys.includes('[... truncated ...]'));
    assert.ok(moduleSys.includes('Paragraph number 39'));
  });

  it('adds cost to the ledger, persists it, and reports it in health', async () => {
    await boot();
    await stream(app, '/api/triage', { source: ARTICLE });
    const j = await (await fetch(`${app.base}/api/health`)).json();
    assert.equal(j.budget.spentUsd, 0.0042);
    const file = JSON.parse(fs.readFileSync(path.join(app.dir, 'ledger.json'), 'utf8'));
    assert.equal(file.spentUsd, 0.0042);
  });

  it('returns bad_request for a missing or invalid source', async () => {
    await boot();
    const a = await stream(app, '/api/triage', {});
    assert.equal(a.status, 400);
    assert.equal(a.events[0].data.code, 'bad_request');
    const b = await stream(app, '/api/triage', { source: { ...ARTICLE, text: '   ' } });
    assert.equal(b.events[0].data.code, 'bad_request');
    const c = await stream(app, '/api/module', { module: 'nope', source: ARTICLE });
    assert.equal(c.events[0].data.code, 'bad_request');
    assert.equal(mock.requests.length, 0);
  });
});

describe('module routing and prompt layout', () => {
  const triageWith = (scores) => ({ ...RESULTS.triage, ...scores });

  it('phase 2 escalates assumptions (not core_claim) when ideological_framing >= threshold, using cached triage', async () => {
    mock.results.triage = triageWith({ ideological_framing: 7 });
    await boot();
    await stream(app, '/api/triage', { source: ARTICLE });
    const cfg = testConfig();

    const asm = await stream(app, '/api/module', { module: 'assumptions', source: ARTICLE });
    assert.equal(asm.events[0].data.tier, 'high');
    assert.equal(asm.events[0].data.escalated, true);
    assert.equal(asm.events[0].data.model, cfg.tiers.high.model);
    assert.equal(mock.requests.at(-1).body.model, cfg.tiers.high.model);

    const core = await stream(app, '/api/module', { module: 'core_claim', source: ARTICLE });
    assert.equal(core.events[0].data.tier, 'low');
    assert.equal(core.events[0].data.escalated, false);
    assert.equal(mock.requests.at(-1).body.model, cfg.tiers.low.model);

    const om = await stream(app, '/api/module', { module: 'omissions', source: ARTICLE });
    assert.equal(om.events[0].data.tier, 'high');
  });

  it('server-side cached triage wins over a client-supplied triage', async () => {
    mock.results.triage = triageWith({ ideological_framing: 7 });
    await boot();
    await stream(app, '/api/triage', { source: ARTICLE });
    const r = await stream(app, '/api/module', { module: 'assumptions', source: ARTICLE, triage: triageWith({ ideological_framing: 0 }) });
    assert.equal(r.events[0].data.escalated, true);
  });

  it('falls back to body.triage when the server has no cached triage', async () => {
    await boot();
    const hi = await stream(app, '/api/module', { module: 'assumptions', source: ARTICLE, triage: triageWith({ rhetoric_density: 8 }) });
    assert.equal(hi.events[0].data.tier, 'high');
    const lo = await stream(app, '/api/module', { module: 'omissions', source: VIDEO, triage: triageWith({ rhetoric_density: 2, ideological_framing: 2 }) });
    assert.equal(lo.events[0].data.tier, 'low');
    assert.equal(lo.events[0].data.escalated, false);
  });

  it('phase 1 never escalates', async () => {
    mock.results.triage = triageWith({ ideological_framing: 10, rhetoric_density: 10, verifiable_claim_count: 50 });
    await boot({ config: testConfig({ phase: 1 }) });
    await stream(app, '/api/triage', { source: ARTICLE });
    const r = await stream(app, '/api/module', { module: 'assumptions', source: ARTICLE });
    assert.equal(r.events[0].data.tier, 'low');
    assert.equal(r.events[0].data.escalated, false);
  });

  it('applies per-tier reasoning and maxTokens overrides on escalated calls only', async () => {
    const cfg = testConfig();
    cfg.tiers.high.reasoning = { effort: 'high' };
    cfg.tiers.high.maxTokens = 8000;
    mock.results.triage = triageWith({ ideological_framing: 7 });
    await boot({ config: cfg });
    await stream(app, '/api/triage', { source: ARTICLE });

    await stream(app, '/api/module', { module: 'assumptions', source: ARTICLE });
    const escalatedReq = mock.requests.at(-1).body;
    assert.deepEqual(escalatedReq.reasoning, { effort: 'high' });
    assert.equal(escalatedReq.max_tokens, 8000);

    await stream(app, '/api/module', { module: 'core_claim', source: ARTICLE });
    const lowReq = mock.requests.at(-1).body;
    assert.deepEqual(lowReq.reasoning, cfg.defaults.reasoning);
    assert.equal(lowReq.max_tokens, cfg.limits.maxTokens.module);
  });

  it('keeps a byte-identical system message across all five modules (and explicit cache_control)', async () => {
    await boot();
    for (const m of ['core_claim', 'fact_spin', 'assumptions', 'omissions', 'rhetoric']) {
      const r = await stream(app, '/api/module', { module: m, source: VIDEO });
      assert.equal(r.events.at(-1).event, 'done', m);
    }
    assert.equal(mock.requests.length, 5);
    const systems = mock.requests.map((r) => JSON.stringify(r.body.messages[0]));
    assert.equal(new Set(systems).size, 1);
    const users = mock.requests.map((r) => r.body.messages[1].content);
    assert.equal(new Set(users).size, 5);
    const sys = mock.requests[0].body.messages[0];
    assert.equal(sys.role, 'system');
    assert.equal(sys.content.length, 2);
    assert.equal(sys.content[0].cache_control, undefined);
    assert.deepEqual(sys.content[1].cache_control, { type: 'ephemeral' });
    assert.ok(sys.content[1].text.includes('[t=0] Welcome back everyone.'));
    assert.ok(sys.content[1].text.includes('[t=12] Today we talk about X.'));
    assert.ok(sys.content[1].text.includes('[t=65] And it is a disaster.'));
    assert.ok(sys.content[1].text.includes('--- SOURCE TEXT ---'));
    assert.deepEqual(mock.requests[0].body.response_format.json_schema.name, 'core_claim');
  });

  it('uses a plain string system message when caching.explicit is false', async () => {
    await boot({ config: testConfig({ explicit: false }) });
    await stream(app, '/api/module', { module: 'rhetoric', source: ARTICLE });
    const sys = mock.requests[0].body.messages[0];
    assert.equal(typeof sys.content, 'string');
    assert.ok(sys.content.includes('Title: Policy X Will Fail, Experts Warn'));
  });

  it('adds the web plugin and meta.grounded for grounded modules only', async () => {
    await boot({ config: testConfig({ grounding: { enabled: true } }) });
    const f = await stream(app, '/api/module', { module: 'fact_spin', source: ARTICLE });
    assert.equal(f.events[0].data.grounded, true);
    assert.deepEqual(mock.requests.at(-1).body.tools, [{ type: 'openrouter:web_search', parameters: { max_results: 3, max_uses: 1 } }]);
    const c = await stream(app, '/api/module', { module: 'core_claim', source: ARTICLE });
    assert.equal(c.events[0].data.grounded, false);
    assert.equal(mock.requests.at(-1).body.tools, undefined);
  });
});

describe('budget', () => {
  it('refuses with budget_exceeded before calling upstream once spent >= cap', async () => {
    await boot({ ledger: { spentUsd: 4.0 } });
    const t = await stream(app, '/api/triage', { source: ARTICLE });
    assert.deepEqual(names(t.events), ['error']);
    assert.equal(t.events[0].data.code, 'budget_exceeded');
    const m = await stream(app, '/api/module', { module: 'core_claim', source: ARTICLE });
    assert.equal(m.events[0].data.code, 'budget_exceeded');
    assert.equal(mock.requests.length, 0);
  });

  it('crosses the cap after a call and then refuses; ledger survives a restart', async () => {
    mock.cost = 1.5;
    const config = testConfig({ capUsd: 1 });
    await boot({ config });
    const first = await stream(app, '/api/triage', { source: ARTICLE });
    assert.equal(first.events.at(-1).event, 'done');
    const second = await stream(app, '/api/triage', { source: ARTICLE });
    assert.equal(second.events[0].data.code, 'budget_exceeded');
    assert.equal(mock.requests.length, 1);

    const dir = app.dir;
    await app.close();
    apps.length = 0;
    await boot({ config, dataDir: dir });
    const third = await stream(app, '/api/triage', { source: ARTICLE });
    assert.equal(third.events[0].data.code, 'budget_exceeded');
    mock.cost = 0.0042;
  });
});

describe('upstream failures', () => {
  it('turns an upstream 401 into a sanitized upstream_error with no key material', async () => {
    mock.mode = 'http401';
    await boot();
    const { events, text } = await stream(app, '/api/triage', { source: ARTICLE });
    const last = events.at(-1);
    assert.equal(last.event, 'error');
    assert.equal(last.data.code, 'upstream_error');
    assert.match(last.data.message, /401/);
    assert.ok(last.data.message.length <= 260);
    assert.ok(!text.includes('sk-or-'), 'no sk-or- string in response');
    assert.ok(!text.includes(TEST_KEY));
    assert.equal(names(events).filter((n) => n === 'done' || n === 'error').length, 1);
  });

  it('reports malformed model JSON as parse_error and still bills the call', async () => {
    mock.mode = 'malformed';
    await boot();
    const { events } = await stream(app, '/api/triage', { source: ARTICLE });
    assert.equal(events.at(-1).event, 'error');
    assert.equal(events.at(-1).data.code, 'parse_error');
    assert.equal(names(events).filter((n) => n === 'done' || n === 'error').length, 1);
    const j = await (await fetch(`${app.base}/api/health`)).json();
    assert.equal(j.budget.spentUsd, 0.0042);
  });

  it('handles output that parses but is missing required fields', async () => {
    mock.results.triage = { tldr: 'only this' };
    await boot();
    const { events } = await stream(app, '/api/triage', { source: ARTICLE });
    assert.equal(events.at(-1).data.code, 'parse_error');
  });

  it('strips ```json fences and tolerates stray prose when parsing model output', () => {
    assert.deepEqual(parseModelJson('```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(parseModelJson('Here you go: {"a":1}'), { a: 1 });
    assert.throws(() => parseModelJson('nope'));
  });

  it('turns a mid-stream upstream error into a sanitized upstream_error', async () => {
    mock.mode = 'midError';
    await boot();
    const { events, text } = await stream(app, '/api/triage', { source: ARTICLE });
    assert.equal(events.at(-1).event, 'error');
    assert.equal(events.at(-1).data.code, 'upstream_error');
    assert.ok(!text.includes('sk-or-'));
  });

  it('reports an unreachable upstream as upstream_error', async () => {
    await boot({ upstreamBase: 'http://127.0.0.1:1' });
    const { events } = await stream(app, '/api/triage', { source: ARTICLE });
    assert.equal(events.at(-1).data.code, 'upstream_error');
  });

  it('aborts the upstream request when the client disconnects', async () => {
    mock.mode = 'hang';
    await boot();
    const hung = new Promise((r) => (mock.onHang = r));
    const closed = new Promise((r) => (mock.onClosed = r));
    const ac = new AbortController();
    const res = await fetch(`${app.base}/api/triage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: ARTICLE }),
      signal: ac.signal,
    });
    await hung;
    await res.body.getReader().read(); // meta/delta flowing
    ac.abort();
    await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('upstream not aborted')), 3000))]);
    assert.ok(mock.closedCount >= 1);
  });
});

describe('telemetry and stats', () => {
  it('stores hashed urls only and aggregates stats', async () => {
    await boot();
    const url = 'https://news.example.com/story?secret=1';
    for (const event of ['pill_shown', 'analyze']) {
      const r = await post(app, '/api/telemetry', { event, url });
      assert.deepEqual(await r.json(), { ok: true });
    }
    await stream(app, '/api/triage', { source: ARTICLE });
    await stream(app, '/api/module', { module: 'rhetoric', source: ARTICLE });
    await stream(app, '/api/module', { module: 'rhetoric', source: ARTICLE });
    await post(app, '/api/telemetry', { event: 'module_open', module: 'rhetoric', url: ARTICLE.url });

    const file = fs.readFileSync(path.join(app.dir, 'telemetry.jsonl'), 'utf8');
    assert.ok(!file.includes('news.example.com'));
    assert.ok(!file.includes('secret=1'));
    assert.ok(file.split('\n').filter(Boolean).every((l) => JSON.parse(l).ts));

    const s = await (await fetch(`${app.base}/api/stats`)).json();
    assert.equal(s.modules.rhetoric.runs, 2);
    assert.equal(s.modules.rhetoric.opens, 1);
    assert.equal(s.modules.rhetoric.clickThrough, 0.5);
    assert.equal(s.modules.core_claim.runs, 0);
    assert.equal(s.modules.core_claim.clickThrough, null);
    assert.equal(s.triage.runs, 1);
    assert.equal(s.llmCalls, 3);
    assert.equal(s.totalCostUsd, 0.0126);
    assert.equal(s.cachedTokens, 360);
    assert.equal(s.pages, 1);
    assert.equal(Object.keys(s.costPerPage).length, 1);
    assert.equal(s.events.pill_shown, 1);
    assert.ok(s.modules.rhetoric.meanLatencyMs >= 0);
  });

  it('validates telemetry bodies', async () => {
    await boot();
    assert.equal((await post(app, '/api/telemetry', { event: 'bogus', url: 'x' })).status, 400);
    assert.equal((await post(app, '/api/telemetry', { event: 'analyze', url: 5 })).status, 400);
    assert.equal((await post(app, '/api/telemetry', { event: 'module_run', module: 'nope', url: 'x' })).status, 400);
  });
});

describe('static serving', () => {
  const rawGet = (port, rawPath) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: rawPath }, (r) => {
          let body = '';
          r.on('data', (c) => (body += c));
          r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body }));
        })
        .on('error', reject);
    });

  it('blocks path traversal (raw, encoded and backslash forms)', async () => {
    await boot();
    for (const p of [
      '/dev/../package.json',
      '/dev/%2e%2e/package.json',
      '/dev/..%2fpackage.json',
      '/dev/%2e%2e%2f%2e%2e%2fpackage.json',
      '/dist/..%2f..%2fserver/index.js',
      '/dev/..%5cpackage.json',
      '/dev/%00',
      '/dev/%',
    ]) {
      const r = await rawGet(app.port, p);
      assert.ok(r.status === 403 || r.status === 404 || r.status === 400, `${p} -> ${r.status}`);
      assert.ok(!r.body.includes('belief-lens'), `${p} leaked package.json`);
      assert.ok(!r.body.includes('createServer'), `${p} leaked source`);
    }
  });

  it('serves files with correct content types and index.html for directories', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-static-'));
    const devDir = path.join(tmp, 'dev');
    const distDir = path.join(tmp, 'dist');
    fs.mkdirSync(path.join(devDir, 'sub'), { recursive: true });
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'index.html'), '<h1>dev</h1>');
    fs.writeFileSync(path.join(devDir, 'sub', 'index.html'), '<h1>sub</h1>');
    fs.writeFileSync(path.join(devDir, 't.css'), 'a{}');
    fs.writeFileSync(path.join(devDir, 't.svg'), '<svg/>');
    fs.writeFileSync(path.join(devDir, 't.json'), '{}');
    fs.writeFileSync(path.join(devDir, 't.png'), Buffer.from([137, 80, 78, 71]));
    fs.writeFileSync(path.join(distDir, 't.js'), 'console.log(1)');
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'top secret');
    await boot({ devDir, distDir });
    const cases = [
      ['/dev/t.css', /text\/css/],
      ['/dev/t.svg', /image\/svg\+xml/],
      ['/dev/t.json', /application\/json/],
      ['/dev/t.png', /image\/png/],
      ['/dist/t.js', /javascript/],
      ['/dev/', /text\/html/],
      ['/dev/sub/', /text\/html/],
    ];
    for (const [p, re] of cases) {
      const r = await rawGet(app.port, p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers['content-type'], re, p);
    }
    assert.equal((await rawGet(app.port, '/dev/')).body, '<h1>dev</h1>');
    assert.equal((await rawGet(app.port, '/dev/missing.html')).status, 404);
    assert.equal((await rawGet(app.port, '/dev')).status, 302);
    const root302 = await rawGet(app.port, '/');
    assert.equal(root302.status, 302);
    assert.equal(root302.headers.location, '/dev/');
    // Traversal into a real sibling file is blocked.
    const t = await rawGet(app.port, '/dev/..%2fsecret.txt');
    assert.notEqual(t.status, 200);
    assert.ok(!t.body.includes('top secret'));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('serves nothing when serveDevPages is false', async () => {
    await boot({ config: testConfig({ serveDevPages: false }) });
    assert.equal((await rawGet(app.port, '/dev/')).status, 404);
  });
});
