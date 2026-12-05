// Local telemetry: JSON lines in <dataDir>/telemetry.jsonl. Raw URLs are never stored.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MODULE_IDS } from '../shared/schemas.js';

export const TELEMETRY_EVENTS = ['pill_shown', 'analyze', 'module_run', 'module_open', 'run_all'];

export function hashUrl(url) {
  return crypto.createHash('sha256').update(String(url ?? '')).digest('hex');
}

const round = (n, d = 6) => Math.round(n * 10 ** d) / 10 ** d;
const mean = (arr) => (arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null);

export class Telemetry {
  constructor({ dir, logger = () => {} }) {
    this.file = path.join(dir, 'telemetry.jsonl');
    this.logger = logger;
  }

  #append(record) {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`);
    } catch (err) {
      this.logger(`[telemetry] write failed: ${err.code || 'error'}`);
    }
  }

  recordEvent({ event, module, url }) {
    this.#append({ type: 'event', event, ...(module ? { module } : {}), urlHash: hashUrl(url) });
  }

  recordCall({ kind, tier, model, latencyMs, ttftMs, usage, url, ok }) {
    this.#append({
      type: 'llm',
      kind,
      tier,
      model,
      ok: Boolean(ok),
      latencyMs,
      ttftMs,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      cachedTokens: usage.cachedTokens,
      costUsd: usage.costUsd,
      urlHash: hashUrl(url),
    });
  }

  #readAll() {
    let raw = '';
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try { out.push(JSON.parse(line)); } catch { /* skip torn line */ }
    }
    return out;
  }

  stats() {
    const records = this.#readAll();
    const calls = records.filter((r) => r.type === 'llm');
    const events = records.filter((r) => r.type === 'event');

    const summarize = (list) => ({
      runs: list.length,
      meanLatencyMs: mean(list.map((c) => c.latencyMs)),
      meanTtftMs: mean(list.map((c) => c.ttftMs)),
      costUsd: round(list.reduce((a, c) => a + (c.costUsd || 0), 0)),
      promptTokens: list.reduce((a, c) => a + (c.promptTokens || 0), 0),
      completionTokens: list.reduce((a, c) => a + (c.completionTokens || 0), 0),
      cachedTokens: list.reduce((a, c) => a + (c.cachedTokens || 0), 0),
    });

    const modules = {};
    for (const id of MODULE_IDS) {
      const s = summarize(calls.filter((c) => c.kind === id));
      const opens = events.filter((e) => e.event === 'module_open' && e.module === id).length;
      modules[id] = { ...s, opens, clickThrough: s.runs ? round(opens / s.runs, 4) : null };
    }

    const eventCounts = Object.fromEntries(TELEMETRY_EVENTS.map((e) => [e, events.filter((r) => r.event === e).length]));

    const perPage = {};
    for (const c of calls) perPage[c.urlHash] = (perPage[c.urlHash] || 0) + (c.costUsd || 0);
    const costPerPage = Object.fromEntries(Object.entries(perPage).map(([k, v]) => [k, round(v)]));
    const pageCosts = Object.values(costPerPage);

    return {
      triage: summarize(calls.filter((c) => c.kind === 'triage')),
      modules,
      sources: summarize(calls.filter((c) => c.kind === 'sources')),
      events: eventCounts,
      totalCostUsd: round(calls.reduce((a, c) => a + (c.costUsd || 0), 0)),
      costPerPage,
      pages: pageCosts.length,
      meanCostPerPageUsd: pageCosts.length ? round(pageCosts.reduce((a, b) => a + b, 0) / pageCosts.length) : null,
      cachedTokens: calls.reduce((a, c) => a + (c.cachedTokens || 0), 0),
      llmCalls: calls.length,
    };
  }
}
