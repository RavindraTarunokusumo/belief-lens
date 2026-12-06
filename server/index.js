// Belief Lens proxy server. `createServer(options)` returns an (unstarted) node:http Server.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODULE_IDS, schemaFor } from '../shared/schemas.js';
import { TriageCache } from './cache.js';
import { DEFAULT_DATA_DIR, DEFAULT_UPSTREAM_BASE, REPO_ROOT, loadConfig } from './config.js';
import { loadApiKey } from './env.js';
import { HttpError, isAllowedHost, isAllowedOrigin, isJsonContentType, readJsonBody } from './guard.js';
import { Ledger } from './ledger.js';
import { buildRequestBody, parseModelJson, streamCompletion } from './openrouter.js';
import { buildMessages } from './prompts.js';
import { resolveRoute } from './routing.js';
import { SourcesCache, buildSourcesMessages, normalizeAnnotations, normalizeSourcesRequest, selectSources, sourcesCacheKey } from './sources.js';
import { sseHeaders, writeEvent } from './sse.js';
import { serveStatic } from './static.js';
import { TELEMETRY_EVENTS, Telemetry } from './telemetry.js';

/**
 * options: { config, dataDir, apiKey, upstreamBase, logger, upstreamTimeoutMs, devDir, distDir }
 * All optional; defaults come from config/models.json, env and .env.
 */
export function createServer(options = {}) {
  const config = options.config ?? loadConfig();
  const dataDir = options.dataDir ?? process.env.BELIEF_LENS_DATA_DIR ?? DEFAULT_DATA_DIR;
  // The key lives only in this closure. Passing `apiKey` (even '') bypasses env/.env loading.
  const apiKey = 'apiKey' in options ? String(options.apiKey ?? '') : loadApiKey();
  const upstreamBase = options.upstreamBase ?? process.env.OPENROUTER_BASE_URL ?? DEFAULT_UPSTREAM_BASE;
  const log = options.logger ?? ((line) => console.log(line));
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 120_000;

  const ledger = new Ledger({ dir: dataDir, capUsd: config.budget.capUsd, logger: log });
  const telemetry = new Telemetry({ dir: dataDir, logger: log });
  const triageCache = new TriageCache();
  const sourcesCache = new SourcesCache(config.sources?.cacheSize);
  const staticRoots = {
    '/dev': options.devDir ?? path.join(REPO_ROOT, 'dev'),
    '/dist': options.distDir ?? path.join(REPO_ROOT, 'dist'),
  };

  const server = http.createServer((req, res) => {
    const started = performance.now();
    const method = req.method;
    const pathname = (req.url || '/').split('?')[0];
    res.on('close', () => {
      log(`${method} ${pathname} ${res.statusCode} ${Math.round(performance.now() - started)}ms`);
    });
    handle(req, res, pathname).catch((err) => {
      if (err instanceof HttpError) return sendJsonError(res, err.status, err.code, err.message);
      log(`[error] ${method} ${pathname}: ${err?.name || 'Error'}`);
      if (!res.headersSent) return sendJsonError(res, 500, 'bad_request', 'Internal error.');
      // Mid-stream failure: still end the SSE stream with exactly one terminal event.
      if (res.isSse) {
        writeEvent(res, 'error', { code: 'upstream_error', message: 'Internal proxy error.' });
      }
      res.end();
    });
  });

  function ownPort() {
    return server.address()?.port ?? config.server.port;
  }

  function sendJson(res, status, body, headers = {}) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    });
    res.end(payload);
  }

  function sendJsonError(res, status, code, message) {
    if (res.headersSent) return res.end();
    sendJson(res, status, { error: { code, message } });
  }

  async function handle(req, res, pathname) {
    const method = req.method;
    const origin = req.headers.origin;
    const guardOpts = {
      port: ownPort(),
      host: config.server.host,
      allowedExtensionIds: config.server.allowedExtensionIds,
    };

    if (!isAllowedHost(req.headers.host, guardOpts)) {
      return sendJsonError(res, 403, 'bad_request', 'Host not allowed.');
    }
    if (origin !== undefined) {
      if (!isAllowedOrigin(origin, guardOpts)) return sendJsonError(res, 403, 'bad_request', 'Origin not allowed.');
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        ...(origin !== undefined
          ? {
              'Access-Control-Allow-Origin': origin,
              'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
              'Access-Control-Allow-Headers': 'Content-Type',
              'Access-Control-Max-Age': '600',
            }
          : {}),
        Vary: 'Origin',
      });
      return res.end();
    }

    if (pathname.startsWith('/api/')) return handleApi(req, res, pathname);
    return handleStatic(req, res, pathname);
  }

  async function handleApi(req, res, pathname) {
    const method = req.method;
    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        phase: config.routing.phase,
        tiers: Object.fromEntries(Object.entries(config.tiers).map(([k, v]) => [k, v.model])),
        budget: ledger.snapshot(),
        hasKey: Boolean(apiKey),
        sources: Boolean(config.sources?.enabled),
      });
    }
    if (pathname === '/api/stats' && method === 'GET') return sendJson(res, 200, telemetry.stats());

    const isPost = ['/api/triage', '/api/module', '/api/telemetry', '/api/sources'].includes(pathname);
    if (!isPost) return sendJsonError(res, 404, 'bad_request', 'Not found.');
    if (method !== 'POST') return sendJsonError(res, 405, 'bad_request', 'Method not allowed.');
    if (!isJsonContentType(req.headers['content-type'])) {
      req.resume();
      return sendJsonError(res, 415, 'bad_request', 'Content-Type must be application/json.');
    }
    const body = await readJsonBody(req);

    if (pathname === '/api/telemetry') return handleTelemetry(res, body);
    if (pathname === '/api/sources') return findSources(res, body);
    if (pathname === '/api/triage') return runAnalysis(req, res, 'triage', body);
    return runAnalysis(req, res, body.module, body);
  }

  function handleTelemetry(res, body) {
    if (!TELEMETRY_EVENTS.includes(body.event)) throw new HttpError(400, 'bad_request', 'Unknown telemetry event.');
    if (body.module !== undefined && !MODULE_IDS.includes(body.module)) {
      throw new HttpError(400, 'bad_request', 'Unknown module.');
    }
    if (typeof body.url !== 'string') throw new HttpError(400, 'bad_request', 'url must be a string.');
    telemetry.recordEvent({ event: body.event, module: body.module, url: body.url });
    sendJson(res, 200, { ok: true });
  }

  function handleStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJsonError(res, 405, 'bad_request', 'Method not allowed.');
    if (!config.server.serveDevPages) return sendJsonError(res, 404, 'bad_request', 'Not found.');
    if (pathname === '/') {
      res.writeHead(302, { Location: '/dev/' });
      return res.end();
    }
    for (const [prefix, root] of Object.entries(staticRoots)) {
      if (pathname === prefix) {
        res.writeHead(302, { Location: `${prefix}/` });
        return res.end();
      }
      if (pathname.startsWith(`${prefix}/`)) {
        return serveStatic(req, res, { root, rel: pathname.slice(prefix.length) });
      }
    }
    return sendJsonError(res, 404, 'bad_request', 'Not found.');
  }

  /** SSE reply for a request that fails before any upstream call. */
  function refuse(res, status, code, message) {
    res.writeHead(status, sseHeaders(corsHeaders(res)));
    writeEvent(res, 'error', { code, message });
    res.end();
  }

  function corsHeaders(res) {
    const o = res.getHeader('Access-Control-Allow-Origin');
    return o ? { 'Access-Control-Allow-Origin': o, Vary: 'Origin' } : {};
  }

  async function runAnalysis(req, res, kind, body) {
    if (kind !== 'triage' && !MODULE_IDS.includes(kind)) {
      return refuse(res, 400, 'bad_request', 'Unknown or missing module.');
    }
    let source;
    try {
      source = normalizeSource(body.source);
    } catch (err) {
      return refuse(res, 400, 'bad_request', err.message);
    }
    if (!apiKey) return refuse(res, 200, 'no_key', 'The proxy has no OpenRouter API key configured.');
    if (ledger.isExceeded()) {
      return refuse(res, 200, 'budget_exceeded', 'The local spending cap has been reached; no request was sent.');
    }

    let triage = null;
    if (kind !== 'triage') triage = triageCache.get(source) ?? sanitizeTriage(body.triage);
    const route = resolveRoute(config, kind, triage);
    const maxChars = kind === 'triage' ? config.limits.triageMaxChars : config.limits.moduleMaxChars;
    const messages = buildMessages(kind, source, { maxChars, explicit: Boolean(config.caching?.explicit) });
    const upstreamBody = buildRequestBody({ route, messages, config, kind });

    // Abort upstream if the downstream client goes away before we finish.
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(upstreamTimeoutMs)]);

    res.writeHead(200, sseHeaders(corsHeaders(res)));
    res.isSse = true;
    writeEvent(res, 'meta', { kind, tier: route.tier, model: route.model, escalated: route.escalated, grounded: route.grounded });

    const result = await streamCompletion({
      baseUrl: upstreamBase,
      apiKey,
      body: upstreamBody,
      signal,
      onDelta: (text) => writeEvent(res, 'delta', { text }),
    });

    // Spend is recorded whenever upstream reported a cost, even if the output is unusable.
    if (result.usage.costUsd > 0) ledger.add(result.usage.costUsd);

    let terminal;
    if (result.error) {
      terminal = ['error', result.error];
    } else {
      try {
        const parsed = parseModelJson(result.text);
        const missing = schemaFor(kind).required.filter((k) => !(parsed && typeof parsed === 'object' && k in parsed));
        if (missing.length) throw new Error(`missing: ${missing.join(', ')}`);
        terminal = ['done', { result: parsed, usage: result.usage, latencyMs: result.latencyMs, ttftMs: result.ttftMs }];
      } catch (err) {
        const detail = String(err.message).startsWith('missing:') ? ` (${err.message})` : '';
        terminal = ['error', { code: 'parse_error', message: `The model did not return valid JSON for this schema${detail}.` }];
      }
    }

    const ok = terminal[0] === 'done';
    if (ok && kind === 'triage') triageCache.set(source, terminal[1].result);
    if (result.error?.code !== 'aborted') {
      telemetry.recordCall({ kind, tier: route.tier, model: route.model, latencyMs: result.latencyMs, ttftMs: result.ttftMs, usage: result.usage, url: source.url, ok });
      log(
        `[llm] kind=${kind} tier=${route.tier}${route.escalated ? ' (escalated)' : ''} status=${ok ? 'ok' : terminal[1].code} ` +
          `prompt=${result.usage.promptTokens} completion=${result.usage.completionTokens} cached=${result.usage.cachedTokens} ` +
          `cost=$${result.usage.costUsd.toFixed(6)} latency=${result.latencyMs}ms ttft=${result.ttftMs}ms`,
      );
    }
    writeEvent(res, terminal[0], terminal[1]);
    res.end();
  }

  /**
   * POST /api/sources: one low-tier call with one web search for a single claim. JSON in, JSON out.
   * Only URLs from the search tool's annotations are returned (see server/sources.js).
   */
  async function findSources(res, body) {
    const cfg = config.sources ?? {};
    let reqData;
    try {
      reqData = normalizeSourcesRequest(body);
    } catch (err) {
      return sendJsonError(res, 400, 'bad_request', err.message);
    }
    if (!cfg.enabled) return sendJsonError(res, 503, 'disabled', 'Source search is turned off in the proxy config.');

    const key = sourcesCacheKey(reqData);
    const hit = sourcesCache.get(key);
    if (hit) {
      return sendJson(res, 200, { sources: hit, usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 }, latencyMs: 0, cached: true });
    }
    if (!apiKey) return sendJsonError(res, 503, 'no_key', 'The proxy has no OpenRouter API key configured.');
    if (ledger.isExceeded()) {
      return sendJsonError(res, 429, 'budget_exceeded', 'The local spending cap has been reached; no request was sent.');
    }

    const tier = config.tiers[cfg.tier] ? cfg.tier : 'low';
    const maxShown = Math.max(1, Number(cfg.maxShown) || 3);
    const maxResults = Math.max(maxShown, Number(cfg.maxResults) || 5);
    const engine = typeof cfg.engine === 'string' && cfg.engine ? cfg.engine : 'exa';
    const route = {
      tier,
      model: config.tiers[tier].model,
      tools: [{ type: 'openrouter:web_search', parameters: { engine, max_results: maxResults, max_uses: 1 } }],
    };
    const upstreamBody = buildRequestBody({ route, messages: buildSourcesMessages(reqData, { maxShown }), config, kind: 'sources' });

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(upstreamTimeoutMs)]);
    const result = await streamCompletion({ baseUrl: upstreamBase, apiKey, body: upstreamBody, signal });

    if (result.usage.costUsd > 0) ledger.add(result.usage.costUsd);
    const ok = !result.error;
    if (result.error?.code !== 'aborted') {
      telemetry.recordCall({ kind: 'sources', tier, model: route.model, latencyMs: result.latencyMs, ttftMs: result.ttftMs, usage: result.usage, url: reqData.article.url, ok });
      log(
        `[llm] kind=sources tier=${tier} status=${ok ? 'ok' : result.error.code} annotations=${result.annotations.length} ` +
          `cost=$${result.usage.costUsd.toFixed(6)} latency=${result.latencyMs}ms`,
      );
    }
    if (result.error) {
      if (result.error.code === 'aborted') return res.end();
      return sendJsonError(res, 502, result.error.code, result.error.message);
    }

    // The model only ranks/labels; if its JSON is unusable we still have the search results.
    let picks = [];
    try {
      const parsed = parseModelJson(result.text);
      if (Array.isArray(parsed?.sources)) picks = parsed.sources;
    } catch {
      picks = [];
    }
    const sources = selectSources({ annotations: normalizeAnnotations(result.annotations), picks, article: reqData.article, max: maxShown });
    sourcesCache.set(key, sources);
    return sendJson(res, 200, { sources, usage: result.usage, latencyMs: result.latencyMs, cached: false });
  }

  server.beliefLens = { ledger, telemetry, triageCache, sourcesCache, hasKey: Boolean(apiKey) };
  return server;
}

/** Validate and normalise the Source object from a request body. Throws Error with a user-safe message. */
export function normalizeSource(src) {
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

/** Keep only numeric score fields from a client-supplied triage object (it is untrusted input). */
function sanitizeTriage(t) {
  if (!t || typeof t !== 'object') return null;
  const out = {};
  for (const k of ['rhetoric_density', 'verifiable_claim_count', 'ideological_framing']) {
    if (Number.isFinite(Number(t[k]))) out[k] = Number(t[k]);
  }
  return out;
}

function isMain() {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) {
  const config = loadConfig();
  const server = createServer({ config });
  const { host, port } = config.server;
  server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${port} is already in use.` : `Server error: ${err.code || err.name}`);
    process.exit(1);
  });
  server.listen(port, host, () => {
    console.log(`Belief Lens proxy listening on http://${host}:${port}  (phase ${config.routing.phase}, key ${server.beliefLens.hasKey ? 'loaded' : 'MISSING'})`);
    console.log(`Budget cap $${config.budget.capUsd.toFixed(2)}; spent so far $${server.beliefLens.ledger.spentUsd.toFixed(4)}`);
  });
}
