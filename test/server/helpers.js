// Shared test helpers: mock OpenRouter upstream, server bootstrap, SSE client.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../server/index.js';

export const TEST_KEY = 'sk-or-v1-TESTKEY0123456789abcdef';

export const RESULTS = {
  triage: {
    content_type: 'Opinion/Editorial',
    tldr: 'A columnist argues policy X will fail. The piece cites two reports.',
    rhetoric_density: 3,
    verifiable_claim_count: 4,
    ideological_framing: 2,
    recommended_modules: ['assumptions'],
  },
  core_claim: { original_hook: 'Hook', neutral_claim: 'A claim.', removed_framing: [], anchor: { quote: 'Hook', t: -1 } },
  fact_spin: { facts: [], spin: [] },
  assumptions: { thesis: 'Thesis.', assumptions: [] },
  omissions: { missing_context: [], unmentioned_stakeholders: [], counterarguments: [] },
  rhetoric: { overall_tone: 'measured', techniques: [] },
  sources: { sources: [] },
};

/** url_citation annotations the mock attaches to `sources` calls (what the web search tool returned). */
export const ANNOTATIONS = [
  { type: 'url_citation', url_citation: { url: 'https://agency.example.gov/reports/policy-x', title: 'Policy X impact report', content: 'The agency report on Policy X…', start_index: 0, end_index: 10 } },
  { type: 'url_citation', url_citation: { url: 'https://stats.example.org/data/x', title: 'Policy X statistics', content: 'Table 1…', start_index: 0, end_index: 10 } },
  { type: 'url_citation', url_citation: { url: 'https://news.example.com/story', title: 'Policy X Will Fail, Experts Warn', content: 'the analysed article itself', start_index: 0, end_index: 10 } },
  { type: 'url_citation', url_citation: { url: 'https://agency.example.gov/press/x', title: 'Press release', content: 'same domain as the first', start_index: 0, end_index: 10 } },
  { type: 'url_citation', url_citation: { url: 'javascript:alert(1)', title: 'bad', content: '', start_index: 0, end_index: 10 } },
];

/** Self-contained config fixture: tests never depend on config/models.json values. */
export function testConfig(patch = {}) {
  return {
    tiers: {
      high: { model: 'mock/high-model', label: 'High' },
      low: { model: 'mock/low-model', label: 'Low' },
    },
    defaults: { temperature: 0.2, reasoning: { effort: 'low' } },
    routing: {
      phase: patch.phase ?? 2,
      triage: 'low',
      modules: { core_claim: 'low', fact_spin: 'low', assumptions: 'low', omissions: 'low', rhetoric: 'low' },
      escalation: {
        modules: ['assumptions', 'omissions'],
        to: 'high',
        anyOf: { ideological_framing_gte: 6, rhetoric_density_gte: 7, verifiable_claim_count_gte: 20 },
      },
    },
    limits: { triageMaxChars: 6000, moduleMaxChars: 120000, maxTokens: { triage: 600, module: 2000 } },
    caching: { explicit: patch.explicit ?? true },
    grounding: { enabled: false, modules: ['fact_spin', 'omissions'], maxResults: 3, ...(patch.grounding ?? {}) },
    sources: { enabled: true, tier: 'low', engine: 'exa', maxResults: 5, maxShown: 3, maxTokens: 800, cacheSize: 50, ...(patch.sources ?? {}) },
    budget: { capUsd: patch.capUsd ?? 4 },
    server: { host: '127.0.0.1', port: 8787, allowedExtensionIds: [], serveDevPages: patch.serveDevPages ?? true },
  };
}

/**
 * Mock upstream. Behaviour per request is chosen by `mock.mode`:
 *  ok | http401 | malformed | midError | hang
 * `mock.results[kind]` overrides the JSON returned for a given schema name.
 */
export async function startMock() {
  const mock = {
    requests: [],
    mode: 'ok',
    results: {},
    annotations: ANNOTATIONS,
    cost: 0.0042,
    cachedTokens: 120,
    closedCount: 0,
    onHang: null,
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      mock.requests.push({ url: req.url, headers: req.headers, body });
      res.on('close', () => {
        if (!res.writableEnded) {
          mock.closedCount += 1;
          mock.onClosed?.();
        }
      });
      respond(mock, body, res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  mock.baseUrl = `http://127.0.0.1:${server.address().port}`;
  mock.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return mock;
}

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}
const delta = (content) => ({ id: 'gen-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content } }] });

function respond(mock, body, res) {
  const kind = body.response_format?.json_schema?.name;
  if (mock.mode === 'http401') {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: `Invalid API key sk-or-v1-LEAKY123abc rejected\nfor user`, code: 401 } }));
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.write(': OPENROUTER PROCESSING\n\n');
  let text;
  if (mock.mode === 'malformed') text = '{"content_type": "Opinion/Edi';
  else text = JSON.stringify(mock.results[kind] ?? RESULTS[kind]);

  // Split the JSON text into small pieces so objects are cut mid-token.
  const pieces = text.match(/[\s\S]{1,7}/g) ?? [];
  if (mock.mode === 'hang') {
    sse(res, delta(pieces[0] ?? '{'));
    mock.onHang?.();
    return; // never finish
  }
  (async () => {
    sse(res, delta(''));
    for (let i = 0; i < pieces.length; i++) {
      const line = `data: ${JSON.stringify(delta(pieces[i]))}\n\n`;
      if (i === 1) {
        // Split one SSE line across two TCP writes to exercise line buffering.
        res.write(line.slice(0, 11));
        await new Promise((r) => setTimeout(r, 5));
        res.write(line.slice(11));
      } else res.write(line);
      if (i % 3 === 0) await new Promise((r) => setTimeout(r, 2));
      if (mock.mode === 'midError' && i === 2) {
        sse(res, { error: { message: 'Provider disconnected sk-or-v1-LEAKY999zzz', code: 502 } });
        return res.end();
      }
    }
    sse(res, { choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }] });
    if (kind === 'sources' && mock.annotations?.length) {
      sse(res, { choices: [{ index: 0, delta: { annotations: mock.annotations } }] });
    }
    sse(res, {
      choices: [],
      usage: {
        prompt_tokens: 1500,
        completion_tokens: 90,
        cost: mock.cost,
        prompt_tokens_details: { cached_tokens: mock.cachedTokens },
      },
    });
    res.write('data: [DONE]\n\n');
    res.end();
  })();
}

export async function startApp({ mock, config = testConfig(), apiKey = TEST_KEY, dataDir, upstreamBase, ledger, devDir, distDir } = {}) {
  // Hard rule: tests must never fall through to the real upstream.
  if (!mock && !upstreamBase) throw new Error('startApp requires a mock or an explicit upstreamBase');
  const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'belief-lens-test-'));
  if (ledger) fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify(ledger));
  const server = createServer({ config, dataDir: dir, apiKey, upstreamBase: upstreamBase ?? mock?.baseUrl, logger: () => {}, devDir, distDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    server,
    port,
    dir,
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

export function parseSSE(text) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const name = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      return { event: name, data: JSON.parse(data) };
    });
}

export async function post(app, route, body, { origin, headers = {} } = {}) {
  return fetch(`${app.base}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

export async function stream(app, route, body, opts) {
  const res = await post(app, route, body, opts);
  const text = await res.text();
  return { status: res.status, events: parseSSE(text), res, text };
}

export const ARTICLE = {
  kind: 'article',
  url: 'https://news.example.com/story',
  title: 'Policy X Will Fail, Experts Warn',
  siteName: 'Example News',
  byline: 'A. Writer',
  publishedTime: '2026-01-02T00:00:00Z',
  lang: 'en',
  text: 'Policy X was announced on Monday.\n\nCritics say it is a disaster.\n\nSupporters disagree.',
  segments: [],
  durationSec: 0,
  wordCount: 15,
};

export const VIDEO = {
  kind: 'video',
  url: 'https://www.youtube.com/watch?v=abc',
  title: 'The truth about X',
  siteName: 'YouTube',
  byline: 'Chan Nel',
  publishedTime: '',
  lang: 'en',
  text: '',
  segments: [
    { t: 0.4, text: 'Welcome back everyone.' },
    { t: 12.9, text: 'Today we talk about X.' },
    { t: 65, text: 'And it is  a  disaster.' },
  ],
  durationSec: 600,
  wordCount: 12,
};
