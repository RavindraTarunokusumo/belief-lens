import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { escalationTrigger, resolveRoute } from '../../server/routing.js';
import { parseEnvFile, loadApiKey } from '../../server/env.js';
import { buildRequestBody, sanitizeMessage, summarizeUpstreamError } from '../../server/openrouter.js';
import {
  ANALYST_PREAMBLE,
  TRUNCATION_NOTE,
  buildMessages,
  buildSourceBlock,
  renderSegments,
  truncateArticleText,
} from '../../server/prompts.js';
import { resolveInside } from '../../server/static.js';
import { sourceKey } from '../../server/cache.js';
import { ARTICLE, VIDEO, testConfig } from './helpers.js';

describe('routing', () => {
  const triage = { rhetoric_density: 2, verifiable_claim_count: 5, ideological_framing: 2 };

  it('phase 2 escalation: each anyOf threshold independently triggers (>=)', () => {
    const cfg = testConfig();
    assert.equal(escalationTrigger(cfg.routing.escalation.anyOf, triage), null);
    assert.equal(escalationTrigger(cfg.routing.escalation.anyOf, { ...triage, ideological_framing: 6 }), 'ideological_framing');
    assert.equal(escalationTrigger(cfg.routing.escalation.anyOf, { ...triage, ideological_framing: 5 }), null);
    assert.equal(escalationTrigger(cfg.routing.escalation.anyOf, { ...triage, rhetoric_density: 7 }), 'rhetoric_density');
    assert.equal(escalationTrigger(cfg.routing.escalation.anyOf, { ...triage, verifiable_claim_count: 20 }), 'verifiable_claim_count');
    assert.equal(escalationTrigger(cfg.routing.escalation.anyOf, null), null);
    assert.equal(escalationTrigger(cfg.routing.escalation.anyOf, { ideological_framing: 'abc' }), null);
  });

  it('escalates only modules listed in escalation.modules', () => {
    const cfg = testConfig();
    const hot = { ...triage, ideological_framing: 9 };
    for (const m of ['assumptions', 'omissions']) {
      const r = resolveRoute(cfg, m, hot);
      assert.equal(r.tier, 'high');
      assert.equal(r.escalated, true);
      assert.equal(r.model, cfg.tiers.high.model);
    }
    for (const m of ['core_claim', 'fact_spin', 'rhetoric']) {
      const r = resolveRoute(cfg, m, hot);
      assert.equal(r.tier, 'low');
      assert.equal(r.escalated, false);
    }
    assert.equal(resolveRoute(cfg, 'triage', hot).tier, 'low');
  });

  it('phase 1 never escalates; no triage means no escalation', () => {
    const p1 = testConfig({ phase: 1 });
    assert.equal(resolveRoute(p1, 'assumptions', { ideological_framing: 10 }).escalated, false);
    assert.equal(resolveRoute(testConfig(), 'assumptions', null).tier, 'low');
  });

  it('honours per-module base tiers; the rule firing always reports escalated (contract)', () => {
    const cfg = testConfig();
    cfg.routing.modules.assumptions = 'high';
    cfg.routing.modules.rhetoric = 'high';
    const r = resolveRoute(cfg, 'assumptions', { ideological_framing: 10 });
    assert.equal(r.tier, 'high');
    assert.equal(r.escalated, true);
    // Not an escalation module, so its configured tier is used as-is.
    const q = resolveRoute(cfg, 'rhetoric', { ideological_framing: 10 });
    assert.equal(q.tier, 'high');
    assert.equal(q.escalated, false);
  });

  it('grounding flag and web_search tool', () => {
    const cfg = testConfig({ grounding: { enabled: true, maxResults: 2 } });
    const f = resolveRoute(cfg, 'fact_spin');
    assert.equal(f.grounded, true);
    assert.deepEqual(f.tools, [{ type: 'openrouter:web_search', parameters: { max_results: 2, max_uses: 1 } }]);
    assert.equal(resolveRoute(cfg, 'rhetoric').grounded, false);
    assert.equal(resolveRoute(cfg, 'triage').grounded, false);
    assert.equal(resolveRoute(testConfig(), 'fact_spin').grounded, false);
  });

  it('buildRequestBody uses per-tier reasoning and maxTokens overrides when set, falling back to defaults/limits', () => {
    const cfg = testConfig();
    cfg.tiers.high.reasoning = { effort: 'high' };
    cfg.tiers.high.maxTokens = 8000;
    const msgs = [{ role: 'user', content: 'hi' }];

    const hiBody = buildRequestBody({ route: { tier: 'high', model: cfg.tiers.high.model }, messages: msgs, config: cfg, kind: 'assumptions' });
    assert.deepEqual(hiBody.reasoning, { effort: 'high' });
    assert.equal(hiBody.max_tokens, 8000);

    const loModBody = buildRequestBody({ route: { tier: 'low', model: cfg.tiers.low.model }, messages: msgs, config: cfg, kind: 'core_claim' });
    assert.deepEqual(loModBody.reasoning, cfg.defaults.reasoning);
    assert.equal(loModBody.max_tokens, cfg.limits.maxTokens.module);

    const loTriageBody = buildRequestBody({ route: { tier: 'low', model: cfg.tiers.low.model }, messages: msgs, config: cfg, kind: 'triage' });
    assert.deepEqual(loTriageBody.reasoning, cfg.defaults.reasoning);
    assert.equal(loTriageBody.max_tokens, cfg.limits.maxTokens.triage);
  });
});

describe('prompts', () => {
  it('preamble states the core rules', () => {
    assert.match(ANALYST_PREAMBLE, /never declare/i);
    assert.match(ANALYST_PREAMBLE, /verbatim|EXACTLY/);
    assert.match(ANALYST_PREAMBLE, /25 words/);
    assert.match(ANALYST_PREAMBLE, /\[t=/);
    assert.match(ANALYST_PREAMBLE, /-1/);
    assert.match(ANALYST_PREAMBLE, /ONLY one JSON object/);
  });

  it('source block is deterministic, blinds site/url, and has metadata then the delimiter', () => {
    const a = buildSourceBlock(ARTICLE, 1000);
    assert.equal(a, buildSourceBlock(structuredClone(ARTICLE), 1000));
    const lines = a.split('\n');
    assert.deepEqual(lines.slice(0, 5).map((l) => l.split(':')[0]), ['Kind', 'Title', 'Byline', 'Published', 'Language']);
    assert.equal(lines[6], '--- SOURCE TEXT ---');
    assert.ok(!a.includes(ARTICLE.siteName), 'siteName must be blinded');
    assert.ok(!a.includes(ARTICLE.url), 'url must be blinded');
    assert.ok(a.includes('Critics say it is a disaster.'));
  });

  it('renders video segments as [t=int] lines with collapsed whitespace', () => {
    const out = renderSegments(VIDEO.segments, 10_000);
    assert.equal(out, '[t=0] Welcome back everyone.\n[t=12] Today we talk about X.\n[t=65] And it is a disaster.');
  });

  it('truncates at paragraph / segment boundaries with a note', () => {
    const text = 'aaaa aaaa\n\nbbbb bbbb\n\ncccc cccc';
    const out = truncateArticleText(text, 22);
    assert.equal(out, `aaaa aaaa\n\nbbbb bbbb\n\n${TRUNCATION_NOTE}`);
    assert.equal(truncateArticleText(text, 1000), text);
    const long = 'word '.repeat(100).trim();
    const hard = truncateArticleText(long, 50);
    assert.ok(hard.endsWith(TRUNCATION_NOTE));
    assert.ok(hard.length < 50 + TRUNCATION_NOTE.length + 3);
    const v = renderSegments(VIDEO.segments, 40);
    assert.equal(v, `[t=0] Welcome back everyone.\n${TRUNCATION_NOTE}`);
  });

  it('builds the message pair for every kind', () => {
    for (const kind of ['triage', 'core_claim', 'fact_spin', 'assumptions', 'omissions', 'rhetoric']) {
      const [sys, user] = buildMessages(kind, ARTICLE, { maxChars: 5000, explicit: true });
      assert.equal(sys.role, 'system');
      assert.equal(user.role, 'user');
      assert.ok(user.content.length > 100, kind);
    }
    const [, triage] = buildMessages('triage', ARTICLE, { maxChars: 5000, explicit: false });
    assert.match(triage.content, /two neutral sentences/);
    assert.match(triage.content, /recommended_modules/);
  });
});

describe('env and sanitising', () => {
  it('parses .env text', () => {
    const p = parseEnvFile('# c\n\nOPENROUTER_API_KEY="abc def"\nexport OTHER=1 # trailing\nBAD LINE\nSINGLE=\'x\'\n');
    assert.equal(p.OPENROUTER_API_KEY, 'abc def');
    assert.equal(p.OTHER, '1');
    assert.equal(p.SINGLE, 'x');
  });

  it('process env beats the file; missing file yields empty key', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-env-'));
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, 'OPENROUTER_API_KEY=from-file\n');
    assert.equal(loadApiKey({ env: {}, envFile: file }), 'from-file');
    assert.equal(loadApiKey({ env: { OPENROUTER_API_KEY: 'from-env' }, envFile: file }), 'from-env');
    assert.equal(loadApiKey({ env: {}, envFile: path.join(dir, 'nope') }), '');
  });

  it('redacts keys and caps length', () => {
    const msg = sanitizeMessage('bad key sk-or-v1-abc_DEF-123 and mysecret\nnewline ' + 'x'.repeat(400), 'mysecret');
    assert.ok(!msg.includes('sk-or-'));
    assert.ok(!msg.includes('mysecret'));
    assert.ok(!msg.includes('\n'));
    assert.ok(msg.length <= 200);
    const s = summarizeUpstreamError(402, JSON.stringify({ error: { message: 'No credits sk-or-v1-zzz' } }), '');
    assert.equal(s, 'Upstream returned HTTP 402: No credits [redacted]');
    assert.equal(summarizeUpstreamError(500, '<html>boom</html>', ''), 'Upstream returned HTTP 500');
  });
});

describe('misc units', () => {
  it('resolveInside rejects escapes', () => {
    const root = path.resolve(os.tmpdir(), 'bl-root');
    assert.ok(resolveInside(root, '/a/b.txt').startsWith(root + path.sep));
    assert.equal(resolveInside(root, '/../x'), null);
    assert.equal(resolveInside(root, '/%2e%2e/x'), null);
    assert.equal(resolveInside(root, '/a%00'), null);
    assert.equal(resolveInside(root, '/%E0%A4%A'), null);
    assert.ok(resolveInside(root, '/') === root);
  });

  it('sourceKey is stable and content sensitive', () => {
    assert.equal(sourceKey(ARTICLE), sourceKey(structuredClone(ARTICLE)));
    assert.notEqual(sourceKey(ARTICLE), sourceKey({ ...ARTICLE, text: ARTICLE.text + '!' }));
    assert.notEqual(sourceKey(VIDEO), sourceKey({ ...VIDEO, segments: VIDEO.segments.slice(1) }));
  });
});
