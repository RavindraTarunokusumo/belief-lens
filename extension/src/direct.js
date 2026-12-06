// Direct OpenRouter BYOK engine for the MV3 background service worker and Settings test.
// Reuses the exact same prompts, routing, schemas, OpenRouter client, and source filtering as the
// local proxy. API keys live ONLY in chrome.storage.local and are never logged or returned.
import defaultConfig from '../../config/models.json' with { type: 'json' };
import { MODULE_IDS, schemaFor } from '../../shared/schemas.js';
import {
  SourcesCache,
  buildSourcesMessages,
  normalizeAnnotations,
  normalizeSourcesRequest,
  selectSources,
} from '../../shared/sources.js';
import { buildRequestBody, parseModelJson, sanitizeMessage, streamCompletion, summarizeUpstreamError } from '../../server/openrouter.js';
import { buildMessages } from '../../server/prompts.js';
import { resolveRoute } from '../../server/routing.js';
import { validateMessage } from './relay.js';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const REASONING_LEVELS = ['low', 'medium', 'high'];
export const DEFAULT_TIMEOUT_MS = 120_000;

export const STORAGE_KEYS = {
  mode: 'connectionMode',
  apiKey: 'openrouterApiKey',
  budgetCapUsd: 'budgetCapUsd',
  spentUsd: 'spentUsd',
  lowModel: 'lowModel',
  lowReasoning: 'lowReasoning',
  highModel: 'highModel',
  highReasoning: 'highReasoning',
  sourcesEnabled: 'sourcesEnabled',
};

export const DEFAULT_DIRECT_SETTINGS = Object.freeze({
  connectionMode: 'direct',
  openrouterApiKey: '',
  budgetCapUsd: Number(defaultConfig.budget?.capUsd) || 5.0,
  spentUsd: 0,
  lowModel: defaultConfig.tiers.low.model,
  lowReasoning: defaultConfig.tiers.low.reasoning?.effort || defaultConfig.defaults.reasoning.effort || 'medium',
  highModel: defaultConfig.tiers.high.model,
  highReasoning: defaultConfig.tiers.high.reasoning?.effort || 'high',
  sourcesEnabled: Boolean(defaultConfig.sources?.enabled ?? true),
});

const MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,119}$/;

export function normalizeModelId(raw, fallback = '') {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return MODEL_ID_RE.test(s) ? s : fallback;
}

export function normalizeReasoning(raw, fallback = 'medium') {
  return REASONING_LEVELS.includes(raw) ? raw : fallback;
}

export function normalizeCapUsd(raw, fallback = DEFAULT_DIRECT_SETTINGS.budgetCapUsd) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 10_000) return fallback;
  return Math.round(n * 100) / 100;
}

function maxTokensForEffort(effort, kind = 'module') {
  if (kind === 'triage') return effort === 'high' ? 4000 : effort === 'medium' ? 2000 : 1000;
  if (kind === 'sources') return effort === 'high' ? 4000 : effort === 'medium' ? 2000 : 800;
  return effort === 'high' ? 8000 : effort === 'medium' ? 4000 : 2000;
}

/** Merge saved user settings over config/models.json defaults. Pure and deterministic. */
export function buildDirectConfig(settings = {}, base = defaultConfig) {
  const lowModel = normalizeModelId(settings.lowModel, base.tiers.low.model);
  const highModel = normalizeModelId(settings.highModel, base.tiers.high.model);
  const lowReasoning = normalizeReasoning(settings.lowReasoning, base.tiers.low.reasoning?.effort || base.defaults.reasoning.effort);
  const highReasoning = normalizeReasoning(settings.highReasoning, base.tiers.high.reasoning?.effort || 'high');
  const capUsd = normalizeCapUsd(settings.budgetCapUsd, base.budget.capUsd);
  const sourcesEnabled = settings.sourcesEnabled !== undefined ? Boolean(settings.sourcesEnabled) : Boolean(base.sources?.enabled ?? true);

  return {
    ...base,
    tiers: {
      ...base.tiers,
      low: {
        ...base.tiers.low,
        model: lowModel,
        reasoning: { effort: lowReasoning },
        maxTokens: maxTokensForEffort(lowReasoning, 'module'),
      },
      high: {
        ...base.tiers.high,
        model: highModel,
        reasoning: { effort: highReasoning },
        maxTokens: maxTokensForEffort(highReasoning, 'module'),
      },
    },
    limits: {
      ...base.limits,
      maxTokens: {
        triage: maxTokensForEffort(lowReasoning, 'triage'),
        module: maxTokensForEffort(lowReasoning, 'module'),
      },
    },
    sources: {
      ...base.sources,
      enabled: sourcesEnabled,
      maxTokens: maxTokensForEffort(lowReasoning, 'sources'),
    },
    budget: {
      ...base.budget,
      capUsd,
    },
  };
}

/** Tiny bounded LRU for in-memory Stage 1 triage caching inside the service worker. */
class MemoryLru {
  constructor(max = 100) {
    this.max = max;
    this.map = new Map();
  }
  get(key) {
    if (!this.map.has(key)) return null;
    const v = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, v);
    return v;
  }
  set(key, value) {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
}

function sourceCacheKey(source) {
  const head = source.kind === 'video'
    ? (source.segments || []).slice(0, 6).map((s) => `${s.t}:${s.text}`).join('|')
    : String(source.text || '').slice(0, 2000);
  const len = source.kind === 'video' ? (source.segments || []).length : String(source.text || '').length;
  return `${source.kind}\u0000${source.url}\u0000${len}\u0000${head}`;
}

function claimCacheKey({ claim, context, article }) {
  return `${claim.toLowerCase()}\u0000${context}\u0000${article.url}`;
}

function sanitizeTriage(t) {
  if (!t || typeof t !== 'object') return null;
  const out = {};
  for (const k of ['rhetoric_density', 'verifiable_claim_count', 'ideological_framing']) {
    if (Number.isFinite(Number(t[k]))) out[k] = Number(t[k]);
  }
  return out;
}

function normalizeSource(src) {
  if (!src || typeof src !== 'object') throw new Error('source is required.');
  if (src.kind !== 'article' && src.kind !== 'video') throw new Error('source.kind must be "article" or "video".');
  const str = (v) => (typeof v === 'string' ? v : '');
  const segments = Array.isArray(src.segments)
    ? src.segments
        .filter((s) => s && typeof s.text === 'string' && Number.isFinite(Number(s.t)))
        .map((s) => ({ t: Number(s.t), text: s.text }))
    : [];
  const out = {
    kind: src.kind,
    url: str(src.url),
    title: str(src.title),
    siteName: str(src.siteName),
    byline: str(src.byline),
    publishedTime: str(src.publishedTime),
    lang: str(src.lang),
    text: src.kind === 'article' ? str(src.text) : '',
    segments: src.kind === 'video' ? segments : [],
    durationSec: Number(src.durationSec) || 0,
    wordCount: Number(src.wordCount) || 0,
  };
  if (out.kind === 'article' && !out.text.trim()) throw new Error('source.text is empty.');
  if (out.kind === 'video' && out.segments.length === 0) throw new Error('source.segments is empty.');
  return out;
}

const defaultTriageCache = new MemoryLru(100);
const defaultSourcesCache = new SourcesCache(250);

/**
 * Handle one content-script port message directly against OpenRouter (no local proxy).
 * Emits the exact same { event, data } sequence as relay.js.
 */
export async function handleDirectPortMessage(
  msg,
  post,
  signal,
  {
    settings = {},
    addSpend = async () => {},
    baseUrl = OPENROUTER_BASE_URL,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    triageCache = defaultTriageCache,
    sourcesCache = defaultSourcesCache,
  } = {},
) {
  const v = validateMessage(msg);
  if (!v.ok) {
    post({ event: 'error', data: { code: 'bad_request', message: v.message } });
    return;
  }

  const config = buildDirectConfig(settings);
  const apiKey = typeof settings.openrouterApiKey === 'string' ? settings.openrouterApiKey.trim() : '';
  const spentUsd = Math.max(0, Number(settings.spentUsd) || 0);
  const capUsd = config.budget.capUsd;

  if (v.kind === 'telemetry') {
    // Direct mode never sends telemetry anywhere.
    post({ event: 'done', data: { ok: true } });
    return;
  }

  if (v.kind === 'health') {
    post({
      event: 'health',
      data: {
        ok: true,
        mode: 'direct',
        phase: config.routing.phase,
        tiers: { low: config.tiers.low.model, high: config.tiers.high.model },
        reasoning: {
          low: config.tiers.low.reasoning.effort,
          high: config.tiers.high.reasoning.effort,
        },
        budget: { spentUsd: Math.round(spentUsd * 1e6) / 1e6, capUsd },
        hasKey: Boolean(apiKey),
        sources: Boolean(config.sources?.enabled),
      },
    });
    return;
  }

  const combinedSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

  if (v.kind === 'json') {
    // Find sources
    let reqData;
    try {
      reqData = normalizeSourcesRequest(v.body);
    } catch (err) {
      post({ event: 'error', data: { code: 'bad_request', message: err.message } });
      return;
    }
    if (!config.sources?.enabled) {
      post({ event: 'error', data: { code: 'disabled', message: 'Source search is turned off in Settings.' } });
      return;
    }
    const key = claimCacheKey(reqData);
    const hit = sourcesCache.get(key);
    if (hit) {
      post({
        event: 'done',
        data: {
          sources: hit,
          usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 },
          latencyMs: 0,
          cached: true,
        },
      });
      return;
    }
    if (!apiKey) {
      post({ event: 'error', data: { code: 'no_key', message: 'No OpenRouter API key is saved yet. Open Settings to add your key.' } });
      return;
    }
    if (spentUsd >= capUsd) {
      post({ event: 'error', data: { code: 'budget_exceeded', message: 'The local spending cap has been reached; no request was sent.' } });
      return;
    }

    const tier = config.tiers[config.sources.tier] ? config.sources.tier : 'low';
    const maxShown = Math.max(1, Number(config.sources.maxShown) || 3);
    const maxResults = Math.max(maxShown, Number(config.sources.maxResults) || 5);
    const engine = typeof config.sources.engine === 'string' && config.sources.engine ? config.sources.engine : 'exa';
    const route = {
      tier,
      model: config.tiers[tier].model,
      tools: [{ type: 'openrouter:web_search', parameters: { engine, max_results: maxResults, max_uses: 1 } }],
    };
    const upstreamBody = buildRequestBody({
      route,
      messages: buildSourcesMessages(reqData, { maxShown }),
      config,
      kind: 'sources',
    });

    const result = await streamCompletion({
      baseUrl,
      apiKey,
      body: upstreamBody,
      signal: combinedSignal,
      fetchImpl,
    });
    if (result.usage.costUsd > 0) await addSpend(result.usage.costUsd);
    if (result.error) {
      post({ event: 'error', data: result.error });
      return;
    }

    let picks = [];
    try {
      const parsed = parseModelJson(result.text);
      if (Array.isArray(parsed?.sources)) picks = parsed.sources;
    } catch {
      picks = [];
    }
    const sources = selectSources({
      annotations: normalizeAnnotations(result.annotations),
      picks,
      article: reqData.article,
      max: maxShown,
    });
    sourcesCache.set(key, sources);
    post({ event: 'done', data: { sources, usage: result.usage, latencyMs: result.latencyMs, cached: false } });
    return;
  }

  // Stream: triage or module
  const kind = msg.type === 'triage' ? 'triage' : v.body.module;
  if (kind !== 'triage' && !MODULE_IDS.includes(kind)) {
    post({ event: 'error', data: { code: 'bad_request', message: 'Unknown or missing module.' } });
    return;
  }
  let source;
  try {
    source = normalizeSource(v.body.source);
  } catch (err) {
    post({ event: 'error', data: { code: 'bad_request', message: err.message } });
    return;
  }
  if (!apiKey) {
    post({ event: 'error', data: { code: 'no_key', message: 'No OpenRouter API key is saved yet. Open Settings to add your key.' } });
    return;
  }
  if (spentUsd >= capUsd) {
    post({ event: 'error', data: { code: 'budget_exceeded', message: 'The local spending cap has been reached; no request was sent.' } });
    return;
  }

  const sKey = sourceCacheKey(source);
  const triage = kind === 'triage' ? null : (triageCache.get(sKey) ?? sanitizeTriage(v.body.triage));
  const route = resolveRoute(config, kind, triage);
  const maxChars = kind === 'triage' ? config.limits.triageMaxChars : config.limits.moduleMaxChars;
  const messages = buildMessages(kind, source, { maxChars, explicit: Boolean(config.caching?.explicit) });
  const upstreamBody = buildRequestBody({ route, messages, config, kind });

  post({
    event: 'meta',
    data: { kind, tier: route.tier, model: route.model, escalated: route.escalated, grounded: route.grounded },
  });

  const result = await streamCompletion({
    baseUrl,
    apiKey,
    body: upstreamBody,
    signal: combinedSignal,
    fetchImpl,
    onDelta: (text) => post({ event: 'delta', data: { text } }),
  });

  if (result.usage.costUsd > 0) await addSpend(result.usage.costUsd);

  if (result.error) {
    post({ event: 'error', data: result.error });
    return;
  }

  try {
    const parsed = parseModelJson(result.text);
    const missing = schemaFor(kind).required.filter((k) => !(parsed && typeof parsed === 'object' && k in parsed));
    if (missing.length) throw new Error(`missing: ${missing.join(', ')}`);
    if (kind === 'triage') triageCache.set(sKey, parsed);
    post({
      event: 'done',
      data: { result: parsed, usage: result.usage, latencyMs: result.latencyMs, ttftMs: result.ttftMs },
    });
  } catch (err) {
    const detail = String(err.message).startsWith('missing:') ? ` (${err.message})` : '';
    post({
      event: 'error',
      data: { code: 'parse_error', message: `The model did not return valid JSON for this schema${detail}.` },
    });
  }
}

/**
 * Live connection test for Direct BYOK mode:
 *  1. Checks the OpenRouter key via GET /key (verifies auth + reads optional credit info).
 *  2. Sends a minimal completion probe to the configured Low Tier model and High Tier model
 *     (deduped if both tiers use the exact same model + reasoning level) to confirm model access.
 */
export async function testDirectConnection({
  apiKey,
  lowModel,
  lowReasoning = 'medium',
  highModel,
  highReasoning = 'high',
  baseUrl = OPENROUTER_BASE_URL,
  fetchImpl = fetch,
  signal,
  timeoutMs = 60_000,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    return { ok: false, key: { ok: false, error: 'Enter an OpenRouter API key first.' }, low: null, high: null, totalCostUsd: 0 };
  }
  const lowM = normalizeModelId(lowModel);
  const highM = normalizeModelId(highModel);
  if (!lowM || !highM) {
    return { ok: false, key: { ok: false, error: 'Enter valid OpenRouter model IDs (e.g. openai/gpt-6.1-terra).' }, low: null, high: null, totalCostUsd: 0 };
  }
  const lowR = normalizeReasoning(lowReasoning, 'medium');
  const highR = normalizeReasoning(highReasoning, 'high');
  const base = baseUrl.replace(/\/+$/, '');
  const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);

  // 1. Validate API key via GET /key
  let keyInfo;
  try {
    const res = await fetchImpl(`${base}/key`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: sig,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      return {
        ok: false,
        key: { ok: false, error: summarizeUpstreamError(res.status, text, key) },
        low: null,
        high: null,
        totalCostUsd: 0,
      };
    }
    let data = {};
    try {
      const j = JSON.parse(text);
      data = j && typeof j.data === 'object' && j.data ? j.data : j;
    } catch {
      data = {};
    }
    keyInfo = {
      ok: true,
      label: typeof data.label === 'string' ? data.label : '',
      limitRemaining: Number.isFinite(Number(data.limit_remaining)) ? Number(data.limit_remaining) : null,
      limit: Number.isFinite(Number(data.limit)) ? Number(data.limit) : null,
    };
  } catch (err) {
    return {
      ok: false,
      key: { ok: false, error: `Could not reach OpenRouter: ${sanitizeMessage(err?.name || 'network error', key)}` },
      low: null,
      high: null,
      totalCostUsd: 0,
    };
  }

  // 2. Minimal live probe for a model + reasoning effort
  async function probeTier(model, effort) {
    const t0 = performance.now();
    try {
      const res = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'HTTP-Referer': 'http://127.0.0.1',
          'X-Title': 'Belief Lens',
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'Reply with OK.' }],
          max_tokens: effort === 'high' ? 1024 : effort === 'medium' ? 512 : 128,
          temperature: 0,
          reasoning: { effort },
          usage: { include: true },
        }),
        signal: sig,
      });
      const text = await res.text().catch(() => '');
      const latencyMs = Math.round(performance.now() - t0);
      if (!res.ok) {
        return { ok: false, model, reasoning: effort, latencyMs, costUsd: 0, error: summarizeUpstreamError(res.status, text, key) };
      }
      let parsed = {};
      try {
        parsed = JSON.parse(text);
      } catch {
        return { ok: false, model, reasoning: effort, latencyMs, costUsd: 0, error: 'Model returned non-JSON response.' };
      }
      if (parsed.error) {
        return {
          ok: false,
          model,
          reasoning: effort,
          latencyMs,
          costUsd: 0,
          error: sanitizeMessage(parsed.error.message || parsed.error.code || 'Model error', key),
        };
      }
      const costUsd = Number.isFinite(Number(parsed.usage?.cost)) ? Number(parsed.usage.cost) : 0;
      const hasChoice = Array.isArray(parsed.choices) && parsed.choices.length > 0;
      return hasChoice
        ? { ok: true, model, reasoning: effort, latencyMs, costUsd }
        : { ok: false, model, reasoning: effort, latencyMs, costUsd, error: 'Model returned no completion choices.' };
    } catch (err) {
      return {
        ok: false,
        model,
        reasoning: effort,
        latencyMs: Math.round(performance.now() - t0),
        costUsd: 0,
        error: sanitizeMessage(err?.name === 'TimeoutError' ? 'Model probe timed out.' : err?.message || 'Network error', key),
      };
    }
  }

  const sameTier = lowM === highM && lowR === highR;
  let low;
  let high;
  if (sameTier) {
    low = await probeTier(lowM, lowR);
    high = { ...low, reused: true };
  } else {
    [low, high] = await Promise.all([probeTier(lowM, lowR), probeTier(highM, highR)]);
  }
  const totalCostUsd = (low.costUsd || 0) + (high.reused ? 0 : high.costUsd || 0);
  return { ok: keyInfo.ok && low.ok && high.ok, key: keyInfo, low, high, totalCostUsd };
}
