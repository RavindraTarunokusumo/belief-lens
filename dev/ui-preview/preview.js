// Visual-QA entry: mounts the overlay with a mock client that replays canned SSE-like streams.
// No network. Query params for demoing states:
//   ?fail=omissions            -> that module errors (upstream_error) on its first attempt, retry succeeds
//   ?fail=omissions:no_key     -> choose the error code (budget_exceeded|no_key|upstream_error|aborted|parse_error)
//   ?triage_fail=1             -> triage errors once
import { mountOverlay } from '../../extension/src/ui/index.js';
import { CANNED } from './canned.js';

const params = new URLSearchParams(location.search);
const [failModule, failCode = 'upstream_error'] = (params.get('fail') || '').split(':');
let failedOnce = new Set();

const rnd = (a, b) => a + Math.random() * (b - a);

/**
 * Replay `obj` as raw JSON text chunks. `totalMs` is the approximate streaming duration;
 * chunk sizes are derived from it so every module finishes in a different amount of time.
 */
function replay({ obj, kind, tier = 'low', escalated = false, totalMs, ttft = 250, handlers, cached = 0, prompt = 1800 }) {
  const text = JSON.stringify(obj);
  const ticks = Math.max(8, Math.round(totalMs / 40));
  const timers = [];
  let t = ttft;
  let pos = 0;
  const started = performance.now();
  timers.push(setTimeout(() => handlers.onMeta({ kind, tier, escalated, grounded: false, model: 'mock/model' }), Math.min(120, ttft / 2)));
  const avg = Math.ceil(text.length / ticks);
  while (pos < text.length) {
    const size = Math.max(2, Math.round(rnd(avg * 0.5, avg * 1.5)));
    const chunk = text.slice(pos, pos + size);
    pos += size;
    t += rnd(20, 60);
    timers.push(setTimeout(() => handlers.onDelta({ text: chunk }), t));
  }
  timers.push(
    setTimeout(
      () =>
        handlers.onDone({
          result: obj,
          usage: { promptTokens: prompt, completionTokens: Math.round(text.length / 3.6), cachedTokens: cached, costUsd: escalated ? 0.0183 : 0.00041 },
          latencyMs: Math.round(performance.now() - started),
          ttftMs: ttft,
        }),
      t + 40,
    ),
  );
  return () => timers.forEach(clearTimeout);
}

function failAfter(handlers, code, ms = 700) {
  const id = setTimeout(() => handlers.onError({ code, message: `mock ${code}` }), ms);
  return () => clearTimeout(id);
}

const DURATIONS = { core_claim: 1300, fact_spin: 3200, assumptions: 6500, omissions: 4200, rhetoric: 3600 };
let firstModuleDone = false;

const client = {
  runTriage(handlers) {
    if (params.get('triage_fail') && !failedOnce.has('triage')) {
      failedOnce.add('triage');
      return failAfter(handlers, 'upstream_error');
    }
    return replay({ obj: CANNED.triage, kind: 'triage', totalMs: 1100, ttft: 450, handlers, prompt: 900 });
  },
  runModule(id, triage, handlers) {
    if (!triage || typeof triage !== 'object') console.warn('[preview] runModule called without triage result');
    if (failModule === id && !failedOnce.has(id)) {
      failedOnce.add(id);
      return failAfter(handlers, failCode);
    }
    const escalated = id === 'assumptions';
    const cached = firstModuleDone ? 2350 : 0;
    firstModuleDone = true;
    return replay({
      obj: CANNED[id],
      kind: id,
      tier: escalated ? 'high' : 'low',
      escalated,
      totalMs: DURATIONS[id] || 3000,
      ttft: escalated ? 900 : 350,
      handlers,
      cached,
      prompt: 2900,
    });
  },
  telemetry(event, module) {
    console.debug('[telemetry]', event, module || '');
  },
  // "Find sources": canned results after a short delay (?fail=sources shows the error state once).
  findSources({ claim }, handlers) {
    if (failModule === 'sources' && !failedOnce.has('sources')) {
      failedOnce.add('sources');
      return failAfter(handlers, failCode, 900);
    }
    const id = setTimeout(() => {
      const sources = /harbor|port/i.test(claim)
        ? [
            { url: 'https://portalder.example.gov/board/minutes-2026-03', title: 'Harbor Board — meeting minutes, March 2026', domain: 'portalder.example.gov', kind: 'official', published: '2026-03-12', snippet: '' },
            { url: 'https://data.example.org/ports/alder-tonnage', title: 'Port Alder annual tonnage, 2010–2025', domain: 'data.example.org', kind: 'dataset', published: '2026-01', snippet: '' },
            { url: 'https://coastwire.example.com/2026/03/alder-lease', title: 'Port Alder board approves 40-year terminal lease', domain: 'coastwire.example.com', kind: 'news', published: '2026-03-13', snippet: '' },
          ]
        : [];
      handlers.onDone({ sources, usage: { promptTokens: 640, completionTokens: 90, cachedTokens: 0, costUsd: 0.0151 }, latencyMs: 1400, cached: false });
    }, 1400);
    return () => clearTimeout(id);
  },
  async health() {
    return { ok: true, phase: 2 };
  },
};

window.__beliefLens = mountOverlay({
  detection: { kind: 'article', label: 'Article · 6 min read' },
  client,
  sourceKind: 'article',
});
