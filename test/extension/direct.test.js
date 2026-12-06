// Unit tests for Direct OpenRouter BYOK engine and connection test (extension/src/direct.js).
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  buildDirectConfig,
  handleDirectPortMessage,
  normalizeCapUsd,
  normalizeModelId,
  testDirectConnection,
} from '../../extension/src/direct.js';
import { SourcesCache } from '../../shared/sources.js';
import { ANNOTATIONS, ARTICLE, TEST_KEY, startMock } from '../server/helpers.js';

let mock;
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

function baseSettings(patch = {}) {
  return {
    connectionMode: 'direct',
    openrouterApiKey: TEST_KEY,
    budgetCapUsd: 5.0,
    spentUsd: 0,
    lowModel: 'mock/low-model',
    lowReasoning: 'medium',
    highModel: 'mock/high-model',
    highReasoning: 'high',
    sourcesEnabled: true,
    ...patch,
  };
}

describe('buildDirectConfig and validators', () => {
  it('applies user model, reasoning, spend cap, and sources overrides with safe maxTokens headroom', () => {
    const cfg = buildDirectConfig({
      lowModel: 'openai/gpt-6-luna',
      lowReasoning: 'low',
      highModel: 'openai/gpt-6.1-terra',
      highReasoning: 'high',
      budgetCapUsd: 12.5,
      sourcesEnabled: false,
    });
    assert.equal(cfg.tiers.low.model, 'openai/gpt-6-luna');
    assert.deepEqual(cfg.tiers.low.reasoning, { effort: 'low' });
    assert.equal(cfg.tiers.low.maxTokens, 2000);
    assert.equal(cfg.limits.maxTokens.triage, 1000);
    assert.equal(cfg.tiers.high.model, 'openai/gpt-6.1-terra');
    assert.deepEqual(cfg.tiers.high.reasoning, { effort: 'high' });
    assert.equal(cfg.tiers.high.maxTokens, 8000);
    assert.equal(cfg.budget.capUsd, 12.5);
    assert.equal(cfg.sources.enabled, false);
  });

  it('rejects malformed model IDs and out-of-range caps', () => {
    assert.equal(normalizeModelId('bad model with spaces', 'fallback/x'), 'fallback/x');
    assert.equal(normalizeModelId('openai/gpt-6.1-terra'), 'openai/gpt-6.1-terra');
    assert.equal(normalizeCapUsd(-1, 5), 5);
    assert.equal(normalizeCapUsd(999999, 5), 5);
    assert.equal(normalizeCapUsd('2.555', 5), 2.56);
  });
});

describe('handleDirectPortMessage', () => {
  it('runs triage and escalates assumptions to high tier using cached triage, recording spend', async () => {
    const triageCache = new Map();
    const spent = [];
    const triEvents = [];
    mock.results.triage = {
      content_type: 'Opinion/Editorial',
      tldr: 'Direct mode summary.',
      rhetoric_density: 8,
      verifiable_claim_count: 3,
      ideological_framing: 7,
      recommended_modules: ['assumptions'],
    };

    await handleDirectPortMessage(
      { type: 'triage', source: ARTICLE },
      (e) => triEvents.push(e),
      new AbortController().signal,
      {
        settings: baseSettings(),
        addSpend: async (c) => spent.push(c),
        baseUrl: mock.baseUrl,
        triageCache,
        sourcesCache: new SourcesCache(10),
      },
    );

    assert.equal(triEvents[0].event, 'meta');
    assert.equal(triEvents[0].data.tier, 'low');
    assert.equal(triEvents.at(-1).event, 'done');
    assert.equal(triEvents.at(-1).data.result.tldr, 'Direct mode summary.');
    assert.equal(spent.length, 1);
    assert.equal(mock.requests[0].body.model, 'mock/low-model');
    assert.deepEqual(mock.requests[0].body.reasoning, { effort: 'medium' });

    const modEvents = [];
    await handleDirectPortMessage(
      { type: 'module', module: 'assumptions', source: ARTICLE },
      (e) => modEvents.push(e),
      new AbortController().signal,
      {
        settings: baseSettings(),
        addSpend: async (c) => spent.push(c),
        baseUrl: mock.baseUrl,
        triageCache,
        sourcesCache: new SourcesCache(10),
      },
    );

    assert.equal(modEvents[0].event, 'meta');
    assert.equal(modEvents[0].data.tier, 'high');
    assert.equal(modEvents[0].data.escalated, true);
    assert.equal(modEvents.at(-1).event, 'done');
    assert.equal(mock.requests[1].body.model, 'mock/high-model');
    assert.deepEqual(mock.requests[1].body.reasoning, { effort: 'high' });
    assert.equal(spent.length, 2);
  });

  it('refuses calls cleanly when API key is missing or budget cap is reached', async () => {
    const noKey = [];
    await handleDirectPortMessage(
      { type: 'triage', source: ARTICLE },
      (e) => noKey.push(e),
      new AbortController().signal,
      { settings: baseSettings({ openrouterApiKey: '' }), baseUrl: mock.base },
    );
    assert.equal(noKey.length, 1);
    assert.equal(noKey[0].event, 'error');
    assert.equal(noKey[0].data.code, 'no_key');

    const capped = [];
    await handleDirectPortMessage(
      { type: 'triage', source: ARTICLE },
      (e) => capped.push(e),
      new AbortController().signal,
      { settings: baseSettings({ spentUsd: 5.0, budgetCapUsd: 5.0 }), baseUrl: mock.base },
    );
    assert.equal(capped.length, 1);
    assert.equal(capped[0].event, 'error');
    assert.equal(capped[0].data.code, 'budget_exceeded');
    assert.equal(mock.requests.length, 0);
  });

  it('runs Find sources directly, filters to url_citation annotations, and caches repeats', async () => {
    const sourcesCache = new SourcesCache(10);
    const spent = [];
    const msg = {
      type: 'sources',
      claim: 'Policy X cut costs by 12%.',
      context: 'Policy X quote.',
      source: { url: ARTICLE.url, title: ARTICLE.title, siteName: ARTICLE.siteName },
    };
    mock.results.sources = {
      sources: [
        { url: 'https://invented.example/fake', kind: 'official', published: '2026-01' },
        { url: 'https://agency.example.gov/reports/policy-x', kind: 'official', published: '2026-01' },
      ],
    };

    const first = [];
    await handleDirectPortMessage(msg, (e) => first.push(e), new AbortController().signal, {
      settings: baseSettings(),
      addSpend: async (c) => spent.push(c),
      baseUrl: mock.baseUrl,
      sourcesCache,
    });
    assert.equal(first.length, 1);
    assert.equal(first[0].event, 'done');
    assert.equal(first[0].data.cached, false);
    assert.deepEqual(
      first[0].data.sources.map((s) => s.url),
      ['https://agency.example.gov/reports/policy-x'],
    );
    assert.equal(spent.length, 1);

    const second = [];
    await handleDirectPortMessage(msg, (e) => second.push(e), new AbortController().signal, {
      settings: baseSettings(),
      addSpend: async (c) => spent.push(c),
      baseUrl: mock.baseUrl,
      sourcesCache,
    });
    assert.equal(second[0].data.cached, true);
    assert.equal(mock.requests.length, 1);
    assert.equal(spent.length, 1);
  });

  it('telemetry makes zero network requests in direct mode', async () => {
    const events = [];
    await handleDirectPortMessage(
      { type: 'telemetry', event: 'analyze', url: ARTICLE.url },
      (e) => events.push(e),
      new AbortController().signal,
      { settings: baseSettings(), baseUrl: mock.base },
    );
    assert.deepEqual(events, [{ event: 'done', data: { ok: true } }]);
    assert.equal(mock.requests.length, 0);
  });
});

describe('testDirectConnection', () => {
  it('verifies key and probes both tiers (and dedupes identical tiers)', async () => {
    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/key')) {
        return new Response(JSON.stringify({ data: { label: 'my-key', limit_remaining: 4.5 } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'OK' } }], usage: { cost: 0.0001 } }),
        { status: 200 },
      );
    };

    const res = await testDirectConnection({
      apiKey: TEST_KEY,
      lowModel: 'openai/gpt-6.1-terra',
      lowReasoning: 'medium',
      highModel: 'openai/gpt-6.1-terra',
      highReasoning: 'high',
      fetchImpl: fakeFetch,
    });
    assert.equal(res.ok, true);
    assert.equal(res.key.ok, true);
    assert.equal(res.key.label, 'my-key');
    assert.equal(res.key.limitRemaining, 4.5);
    assert.equal(res.low.ok, true);
    assert.equal(res.high.ok, true);
    assert.equal(calls.length, 3); // /key + low probe + high probe

    // Identical model + reasoning should probe only once
    calls.length = 0;
    const same = await testDirectConnection({
      apiKey: TEST_KEY,
      lowModel: 'openai/gpt-6.1-terra',
      lowReasoning: 'medium',
      highModel: 'openai/gpt-6.1-terra',
      highReasoning: 'medium',
      fetchImpl: fakeFetch,
    });
    assert.equal(same.ok, true);
    assert.equal(same.high.reused, true);
    assert.equal(calls.length, 2);
  });

  it('fails fast and redacts key on 401 from /key', async () => {
    const fakeFetch = async () =>
      new Response(JSON.stringify({ error: { message: `Invalid key ${TEST_KEY}` } }), { status: 401 });
    const res = await testDirectConnection({
      apiKey: TEST_KEY,
      lowModel: 'openai/gpt-6.1-terra',
      highModel: 'openai/gpt-6.1-terra',
      fetchImpl: fakeFetch,
    });
    assert.equal(res.ok, false);
    assert.equal(res.key.ok, false);
    assert.ok(!res.key.error.includes(TEST_KEY), 'API key never leaks in error message');
    assert.equal(res.low, null);
  });
});
