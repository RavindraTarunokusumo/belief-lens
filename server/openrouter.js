// OpenRouter upstream client: request building, SSE parsing, error sanitising.
import { schemaFor } from '../shared/schemas.js';

/** Error text that is safe to show: single line, key-like strings redacted, <= 200 chars. */
export function sanitizeMessage(text, apiKey = '') {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (apiKey) s = s.split(apiKey).join('[redacted]');
  s = s.replace(/sk-or-[\w-]+/g, '[redacted]');
  return s.length > 200 ? `${s.slice(0, 197)}...` : s;
}

/** Status + short sanitised message from an upstream error body; never the verbatim body. */
export function summarizeUpstreamError(status, bodyText, apiKey) {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed?.error?.message ?? parsed?.message ?? '';
    if (typeof detail !== 'string') detail = '';
  } catch {
    detail = '';
  }
  const msg = sanitizeMessage(detail, apiKey);
  return `Upstream returned HTTP ${status}${msg ? `: ${msg}` : ''}`;
}

export function buildRequestBody({ route, messages, config, kind }) {
  const tierConfig = config.tiers?.[route.tier];
  const maxTokens =
    kind === 'triage'
      ? config.limits.maxTokens.triage
      : kind === 'sources'
        ? (config.sources?.maxTokens ?? 400)
        : (tierConfig?.maxTokens ?? config.limits.maxTokens.module);
  const reasoning = tierConfig?.reasoning ?? config.defaults.reasoning;
  const body = {
    model: route.model,
    messages,
    stream: true,
    usage: { include: true },
    response_format: {
      type: 'json_schema',
      json_schema: { name: kind, strict: true, schema: schemaFor(kind) },
    },
    max_tokens: maxTokens,
    temperature: config.defaults.temperature,
    reasoning,
  };
  if (route.tools) body.tools = route.tools;
  return body;
}

function normalizeUsage(u) {
  return {
    promptTokens: Number(u?.prompt_tokens) || 0,
    completionTokens: Number(u?.completion_tokens) || 0,
    cachedTokens: Number(u?.prompt_tokens_details?.cached_tokens) || 0,
    costUsd: Number.isFinite(Number(u?.cost)) ? Number(u.cost) : 0,
  };
}

const EMPTY_USAGE = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 };

/**
 * Streams one chat completion. Resolves (never rejects) with
 * { text, usage, ttftMs, latencyMs, annotations, error? } where error is { code, message } with sanitised text.
 * `annotations` collects raw url_citation annotations from web search (delta or message form).
 * `signal` aborts the request (client disconnect or timeout).
 */
export async function streamCompletion({ baseUrl, apiKey, body, signal, onDelta = () => {}, fetchImpl = fetch }) {
  const t0 = performance.now();
  let text = '';
  let usage = null;
  let ttftMs = null;
  let error = null;
  const annotations = [];
  const finish = () => ({
    text,
    usage: usage ?? { ...EMPTY_USAGE },
    ttftMs: ttftMs ?? 0,
    latencyMs: Math.round(performance.now() - t0),
    annotations,
    ...(error ? { error } : {}),
  });

  let res;
  try {
    res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'HTTP-Referer': 'http://127.0.0.1',
        'X-Title': 'Belief Lens',
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    error = signal?.aborted
      ? abortError(signal)
      : { code: 'upstream_error', message: `Could not reach upstream: ${sanitizeMessage(err?.cause?.code || err?.name || 'network error', apiKey)}` };
    return finish();
  }

  if (!res.ok) {
    let bodyText = '';
    try {
      bodyText = (await res.text()).slice(0, 4000);
    } catch { /* ignore */ }
    error = { code: 'upstream_error', message: summarizeUpstreamError(res.status, bodyText, apiKey) };
    return finish();
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let done = false;

  const handleLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) return; // blank / comment (": OPENROUTER PROCESSING")
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      done = true;
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return;
    }
    if (chunk.usage) usage = normalizeUsage(chunk.usage);
    if (chunk.error) {
      error = { code: 'upstream_error', message: `Upstream error: ${sanitizeMessage(chunk.error.message ?? chunk.error.code ?? 'unknown', apiKey)}` };
      done = true;
      return;
    }
    const choice = chunk.choices?.[0];
    for (const ann of [choice?.delta?.annotations, choice?.message?.annotations]) {
      if (Array.isArray(ann)) annotations.push(...ann);
    }
    const content = choice?.delta?.content;
    if (typeof content === 'string' && content.length > 0) {
      if (ttftMs === null) ttftMs = Math.round(performance.now() - t0);
      text += content;
      onDelta(content);
    }
  };

  try {
    while (!done) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const l of lines) {
        handleLine(l);
        if (done) break;
      }
    }
    buffer += decoder.decode();
    if (!done && buffer) handleLine(buffer);
  } catch (err) {
    error = signal?.aborted
      ? abortError(signal)
      : { code: 'upstream_error', message: `Upstream stream failed: ${sanitizeMessage(err?.cause?.code || err?.name || 'error', apiKey)}` };
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
  return finish();
}

function abortError(signal) {
  const timedOut = signal.reason?.name === 'TimeoutError';
  return timedOut
    ? { code: 'upstream_error', message: 'Upstream request timed out.' }
    : { code: 'aborted', message: 'Request aborted.' };
}

/** Parse accumulated model output as JSON, tolerating ```json fences and stray prose. */
export function parseModelJson(text) {
  let s = String(text ?? '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence) s = fence[1].trim();
  try {
    return JSON.parse(s);
  } catch {
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a >= 0 && b > a) return JSON.parse(s.slice(a, b + 1));
    throw new Error('not json');
  }
}
