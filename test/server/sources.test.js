// "Find sources" (POST /api/sources) against the mock upstream, plus the pure helpers in server/sources.js.
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { cleanDate, normalizeAnnotations, normalizeUrl, selectSources, SourcesCache } from '../../server/sources.js';
import { ANNOTATIONS, ARTICLE, TEST_KEY, post, startApp, startMock, testConfig } from './helpers.js';

let mock;
const apps = [];
async function boot(opts = {}) {
  const app = await startApp({ mock, ...opts });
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
  mock.annotations = ANNOTATIONS;
});
afterEach(async () => {
  while (apps.length) await apps.pop().close();
});

const BODY = {
  claim: 'The agency report says Policy X cut costs by 12% in 2025.',
  context: 'Policy X was announced on Monday.',
  source: { url: ARTICLE.url, title: ARTICLE.title, siteName: ARTICLE.siteName },
};

async function find(app, body = BODY, opts) {
  const res = await post(app, '/api/sources', body, opts);
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
}

describe('POST /api/sources', () => {
  it('returns only URLs that came from search annotations; drops invented, self, same-site and non-http links', async () => {
    const app = await boot();
    mock.results.sources = {
      sources: [
        { url: 'https://invented.example.net/made-up-report', kind: 'official', published: '2025-06-01' },
        { url: 'https://stats.example.org/data/x/', kind: 'dataset', published: '2026-01' },
        { url: 'https://news.example.com/story', kind: 'news', published: '' },
        { url: 'https://agency.example.gov/reports/policy-x', kind: 'official', published: '2099-01-01' },
        { url: 'https://agency.example.gov/press/x', kind: 'official', published: '' },
        { url: 'javascript:alert(1)', kind: 'other', published: '' },
      ],
    };
    const { status, json, text } = await find(app);
    assert.equal(status, 200);
    assert.equal(json.cached, false);
    assert.deepEqual(
      json.sources.map((s) => s.url),
      ['https://stats.example.org/data/x', 'https://agency.example.gov/reports/policy-x'],
      'model order kept, invented URL / the article / duplicate domain / javascript: dropped',
    );
    assert.ok(!text.includes('invented.example.net'));
    assert.ok(!text.includes('javascript:'));
    const [stats, agency] = json.sources;
    assert.equal(stats.title, 'Policy X statistics', 'title comes from the search result');
    assert.equal(stats.domain, 'stats.example.org');
    assert.equal(stats.kind, 'dataset');
    assert.equal(stats.published, '2026-01');
    assert.equal(agency.published, '', 'future dates are dropped');
    assert.equal(json.usage.costUsd, mock.cost);

    // one low-tier call with exactly one web search, no page text
    assert.equal(mock.requests.length, 1);
    const up = mock.requests[0].body;
    assert.equal(up.model, 'mock/low-model');
    assert.equal(up.response_format.json_schema.name, 'sources');
    assert.equal(up.response_format.json_schema.strict, true);
    assert.equal(up.max_tokens, 800);
    assert.deepEqual(up.tools, [{ type: 'openrouter:web_search', parameters: { engine: 'exa', max_results: 5, max_uses: 1 } }]);
    const sent = JSON.stringify(up.messages);
    assert.ok(sent.includes(BODY.claim));
    assert.ok(!sent.includes('Critics say it is a disaster'), 'the article body is never sent for a source search');
    assert.equal(mock.requests[0].headers.authorization, `Bearer ${TEST_KEY}`);
    assert.ok(!text.includes(TEST_KEY));
  });

  it('caches per claim: a repeat costs nothing and makes no upstream call; spend is counted once', async () => {
    const app = await boot();
    const first = await find(app);
    const second = await find(app);
    assert.equal(first.json.cached, false);
    assert.equal(second.json.cached, true);
    assert.equal(second.json.usage.costUsd, 0);
    assert.deepEqual(second.json.sources, first.json.sources);
    assert.equal(mock.requests.length, 1);
    assert.equal(app.server.beliefLens.ledger.spentUsd, mock.cost);
    const stats = await (await fetch(`${app.base}/api/stats`)).json();
    assert.equal(stats.sources.runs, 1);
    // a different claim is a new search
    await find(app, { ...BODY, claim: 'Another claim.' });
    assert.equal(mock.requests.length, 2);
  });

  it('falls back to the search results in order when the model picks nothing usable', async () => {
    const app = await boot();
    mock.results.sources = { sources: [{ url: 'https://nowhere.example/x', kind: 'news', published: '' }] };
    const { json } = await find(app);
    assert.deepEqual(json.sources.map((s) => s.domain), ['agency.example.gov', 'stats.example.org']);
    assert.ok(json.sources.every((s) => s.kind === '' && s.published === ''), 'no model labels without a valid pick');
  });

  it('answers "no sources" (empty list) when the search returned nothing', async () => {
    const app = await boot();
    mock.annotations = [];
    mock.results.sources = { sources: [{ url: 'https://agency.example.gov/reports/policy-x', kind: 'official', published: '' }] };
    const { status, json } = await find(app);
    assert.equal(status, 200);
    assert.deepEqual(json.sources, [], 'a model URL with no matching search result is never returned');
  });

  it('refuses bad input, disabled config, missing key and exhausted budget without calling upstream', async () => {
    let app = await boot();
    assert.equal((await find(app, { ...BODY, claim: '' })).status, 400);
    assert.equal((await find(app, { ...BODY, claim: 'x'.repeat(601) })).status, 400);
    assert.equal((await find(app, 'null')).status, 400);

    app = await boot({ config: testConfig({ sources: { enabled: false } }) });
    let r = await find(app);
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, 'disabled');

    app = await boot({ apiKey: '' });
    r = await find(app);
    assert.equal(r.json.error.code, 'no_key');

    app = await boot({ ledger: { spentUsd: 10 } });
    r = await find(app);
    assert.equal(r.status, 429);
    assert.equal(r.json.error.code, 'budget_exceeded');
    assert.equal(mock.requests.length, 0);
  });

  it('summarizes upstream errors without leaking keys, and does not cache failures', async () => {
    const app = await boot();
    mock.mode = 'http401';
    const r = await find(app);
    assert.equal(r.status, 502);
    assert.equal(r.json.error.code, 'upstream_error');
    assert.ok(!r.text.includes('LEAKY'));
    mock.mode = 'ok';
    const again = await find(app);
    assert.equal(again.json.cached, false);
  });

  it('is behind the same origin guard and JSON content-type rule', async () => {
    const app = await boot();
    assert.equal((await post(app, '/api/sources', BODY, { origin: 'https://evil.example' })).status, 403);
    const res = await fetch(`${app.base}/api/sources`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(BODY) });
    assert.equal(res.status, 415);
    assert.equal(mock.requests.length, 0);
  });
});

describe('sources helpers', () => {
  it('normalizeAnnotations accepts nested and flat url_citation shapes, http(s) only, deduped', () => {
    const out = normalizeAnnotations([
      { type: 'url_citation', url_citation: { url: 'https://a.example/x', title: ' A  title ', content: 'snip' } },
      { type: 'url_citation', url: 'https://www.a.example/x/', title: 'dup' },
      { type: 'url_citation', url: 'https://b.example/y?utm_source=z', title: 'B' },
      { type: 'url_citation', url: 'ftp://c.example/z' },
      { type: 'url_citation', url: 'https://user:pw@d.example/' },
      { type: 'file', url: 'https://e.example/' },
      null,
    ]);
    assert.deepEqual(out.map((a) => a.url), ['https://a.example/x', 'https://b.example/y?utm_source=z']);
    assert.equal(out[0].title, 'A title');
    assert.equal(normalizeUrl('https://b.example/y?utm_source=z'), 'b.example/y');
  });

  it('selectSources drops syndicated copies by title and caps the list', () => {
    const annotations = normalizeAnnotations(
      ['a', 'b', 'c', 'd', 'e'].map((d) => ({ type: 'url_citation', url: `https://${d}.example/p`, title: d === 'b' ? 'Wire: Policy X Will Fail, Experts Warn' : `Doc ${d}` })),
    );
    const out = selectSources({ annotations, picks: [], article: { url: 'https://news.example.com/story', title: 'Policy X Will Fail, Experts Warn' }, max: 3 });
    assert.deepEqual(out.map((s) => s.domain), ['a.example', 'c.example', 'd.example']);
  });

  it('cleanDate keeps YYYY[-MM[-DD]] in the past only', () => {
    const now = new Date('2026-11-28T00:00:00Z');
    assert.equal(cleanDate('2026-03-12', now), '2026-03-12');
    assert.equal(cleanDate('2026-03', now), '2026-03');
    assert.equal(cleanDate('2027', now), '');
    assert.equal(cleanDate('March 2026', now), '');
    assert.equal(cleanDate('2026-13-01', now), '');
  });

  it('SourcesCache is a bounded LRU', () => {
    const c = new SourcesCache(2);
    c.set('a', 1);
    c.set('b', 2);
    c.get('a');
    c.set('c', 3);
    assert.equal(c.get('b'), null);
    assert.equal(c.get('a'), 1);
    assert.equal(c.get('c'), 3);
  });
});
