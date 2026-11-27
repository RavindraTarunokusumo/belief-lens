// Belief Lens — Shadow-DOM corner overlay.
//   mountOverlay({ detection, client, sourceKind }) => { unmount(), update(detection) }
// See docs/CONTRACT.md §2 (SSE events) and §5 (client + UI interfaces).

import { MODULES, CONTENT_TYPES } from '../../../shared/schemas.js';
import css from './styles.css';
import { icon } from './icons.js';
import { ensureFonts } from './fonts.js';
import { h, clear, renderModule, techniqueLabel } from './render.js';
import { parsePartialJson } from './partial-json.js';
import { clearHighlights, ensureMarks, forgetRegistry, HOST_ATTR } from './anchors.js';

export { parsePartialJson } from './partial-json.js';

const HOST_STYLE =
  'all: initial !important; position: fixed !important; right: 16px !important; bottom: 16px !important; ' +
  'z-index: 2147483647 !important; display: block !important;';
const HOST_HIDDEN_STYLE = 'all: initial !important; display: none !important;';

const MOD_BY_ID = Object.fromEntries(MODULES.map((m) => [m.id, m]));
const MOD_IDS = MODULES.map((m) => m.id);
const RENDER_MS = 40; // coalesce streaming re-renders

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const nf = (n) => Number(n || 0).toLocaleString('en-US');

const ERROR_COPY = {
  budget_exceeded: 'The analysis budget is used up for now, so requests are paused to protect your spend.',
  no_key: 'No API key is configured on the proxy yet. Add your OpenRouter key there and restart it.',
  upstream_error: 'The model provider hit a snag. Give it another try in a moment.',
  aborted: 'This request was cancelled before it finished.',
  parse_error: "The model's reply couldn't be read cleanly. Trying again usually helps.",
  bad_request: "That request couldn't be processed. Try reloading the page and running it again.",
};

function errorText(err) {
  const code = err && err.code;
  if (code && ERROR_COPY[code]) return ERROR_COPY[code];
  const msg = err && typeof err.message === 'string' ? err.message.trim() : '';
  return msg ? `Something went wrong: ${msg.slice(0, 160)}` : 'Something went wrong. Please try again.';
}

function formatCost(c) {
  const n = Number(c);
  if (!Number.isFinite(n) || n <= 0) return '$0';
  return `$${n < 0.01 ? n.toFixed(4) : n.toFixed(3)}`;
}

/** Key-value rows for a finished module (DESIGN.md `.facts`): tokens, cost, time, tier. */
function usageFacts(mod) {
  const u = isObj(mod.usage) ? mod.usage : {};
  const rows = [];
  const tok = [];
  if (u.promptTokens != null) tok.push(`${nf(u.promptTokens)} in${u.cachedTokens ? ` (${nf(u.cachedTokens)} cached)` : ''}`);
  if (u.completionTokens != null) tok.push(`${nf(u.completionTokens)} out`);
  if (tok.length) rows.push(['Tokens', tok.join(' · ')]);
  if (u.costUsd != null) rows.push(['Cost', formatCost(u.costUsd)]);
  if (Number.isFinite(mod.latencyMs)) rows.push(['Time', `${(mod.latencyMs / 1000).toFixed(1)}s`]);
  const tier = mod.meta && mod.meta.tier;
  if (tier === 'high' || tier === 'low') rows.push(['Model', `${tier === 'high' ? 'High' : 'Low'} tier${mod.meta.escalated ? ' · escalated' : ''}`]);
  return rows;
}

const freshMod = () => ({
  status: 'idle', // idle | streaming | done | error
  open: false,
  text: '',
  result: null,
  meta: null,
  usage: null,
  latencyMs: null,
  error: null,
  abort: null,
  run: 0,
});
// Reset in place but keep the run counter monotonic so stale handlers can never match a new run.
const resetMod = (m) => Object.assign(m, freshMod(), { run: m.run });
const freshTriage = () => ({ text: '', result: null, meta: null, error: null, abort: null });

export function mountOverlay({ detection, client, sourceKind } = {}) {
  // A re-injected content script must not stack overlays.
  try {
    document.querySelectorAll(`[${HOST_ATTR}]`).forEach((n) => n.remove());
  } catch {
    /* ignore */
  }

  let det = detection && typeof detection === 'object' ? detection : { kind: 'article', label: 'Analyze this page' };
  let kind = sourceKind || det.kind || 'article';
  let alive = true;
  let view = 'pill'; // 'pill' | 'panel'
  let stage = 'idle'; // idle | triage | ready | error
  let triageRun = 0;
  let tri = freshTriage();
  let suggested = new Set();
  let triageSig = '';
  const mods = Object.fromEntries(MOD_IDS.map((id) => [id, freshMod()]));
  const timers = new Map();

  const tel = (event, module) => {
    try {
      client && client.telemetry && client.telemetry(event, module);
    } catch {
      /* telemetry is fire-and-forget */
    }
  };
  // Stage 0 must make zero network requests ("Nothing is sent anywhere until you press the
  // button"), so the pill impression is held and only reported once the user opens the panel.
  let pillShownPending = false;
  const notePillShown = () => {
    pillShownPending = true;
  };
  const flushPillShown = () => {
    if (!pillShownPending) return;
    pillShownPending = false;
    tel('pill_shown');
  };

  // ---------- scheduling ----------
  function schedule(key, fn) {
    if (timers.has(key)) return;
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        if (alive) safe(fn);
      }, RENDER_MS),
    );
  }
  function cancel(key) {
    if (timers.has(key)) {
      clearTimeout(timers.get(key));
      timers.delete(key);
    }
  }
  function safe(fn) {
    try {
      fn();
    } catch (e) {
      try {
        console.debug('[belief-lens] render error', e);
      } catch {
        /* ignore */
      }
    }
  }

  // ---------- static DOM ----------
  ensureFonts(document);
  const host = document.createElement('div');
  host.setAttribute(HOST_ATTR, '1');
  host.setAttribute('style', HOST_STYLE);
  const shadow = host.attachShadow({ mode: 'open' });
  const styleEl = document.createElement('style');
  styleEl.textContent = css;
  shadow.appendChild(styleEl);

  const rootEl = h('div', { class: 'root' });
  shadow.appendChild(rootEl);

  // pill
  const pillIconHolder = h('span', { class: 'pill-icon' });
  const pillLabel = h('span', { class: 'pill-label' });
  const pillBtn = h(
    'button',
    { class: 'pill', type: 'button', 'aria-expanded': 'false', onclick: () => showPanel(true) },
    pillIconHolder,
    pillLabel,
    h('span', { class: 'pill-dot', 'aria-hidden': 'true' }),
  );

  // panel header
  const brandMark = h('span', { class: 'brand-mark', 'aria-hidden': 'true' });
  brandMark.innerHTML =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
    '<circle cx="7" cy="7" r="5"/><path d="M10.8 10.8 14.5 14.5"/></svg>';
  const minBtn = h('button', { class: 'icon-btn', type: 'button', title: 'Minimize', 'aria-label': 'Minimize Belief Lens', onclick: () => showPanel(false) }, icon('minus'));
  const closeBtn = h('button', { class: 'icon-btn', type: 'button', title: 'Close', 'aria-label': 'Close Belief Lens', onclick: () => dismiss() }, icon('x'));
  const header = h(
    'header',
    { class: 'panel-head' },
    h('div', { class: 'brand' }, brandMark, h('span', { class: 'wordmark', text: 'Belief Lens' })),
    h('div', { class: 'head-actions' }, minBtn, closeBtn),
  );

  // intro (stage 0 inside the panel)
  const introKicker = h('span', { class: 'tag grey kicker', style: '--i:0' });
  const analyzeBtn = h(
    'button',
    { class: 'btn primary big', type: 'button', style: '--i:3', onclick: () => startTriage() },
    h('span', { text: 'Analyze page' }),
  );
  const intro = h(
    'section',
    { class: 'intro' },
    introKicker,
    h('h2', { class: 'intro-title', style: '--i:1', text: 'How is this piece built?' }),
    h('p', { class: 'lede', style: '--i:2', text: 'A reading companion for framing, unstated premises and what a piece leaves out. It maps structure; it does not judge who is right.' }),
    analyzeBtn,
    h('p', { class: 'fine', style: '--i:4' }, h('b', { text: 'Nothing is sent' }), ' until you press the button.'),
  );

  // stage 1 card
  const triageCard = h('section', { class: 'card', hidden: true, 'aria-live': 'polite' });

  // control bar
  const runAllBtn = h('button', { class: 'btn primary', type: 'button', onclick: () => runAll() });
  const hintEl = h('p', { class: 'hint', 'aria-live': 'polite' });
  const railFill = h('span', { class: 'rail-fill' });
  const countEl = h('output', { class: 'count' });
  const progressEl = h('div', { class: 'progress', title: 'Analyses complete' }, h('span', { class: 'rail', 'aria-hidden': 'true' }, railFill), countEl);
  const mpills = {};
  const pillsWrap = h('div', { class: 'pills', role: 'group', 'aria-label': 'Analyses' });
  for (const m of MODULES) {
    const btn = h(
      'button',
      {
        class: 'mpill',
        type: 'button',
        style: `--accent:${m.accent}`,
        'aria-pressed': 'false',
        onclick: () => onPillClick(m.id),
        onmouseenter: () => setHint(m.id),
        onfocus: () => setHint(m.id),
        onmouseleave: () => setHint(null),
        onblur: () => setHint(null),
      },
      h('span', { class: 'sw', 'aria-hidden': 'true' }),
      h('span', { class: 'mpill-label', text: m.short }),
      h('span', { class: 'mpill-state' }),
    );
    mpills[m.id] = btn;
    pillsWrap.appendChild(btn);
  }
  const controls = h('section', { class: 'controls', hidden: true }, runAllBtn, pillsWrap, h('div', { class: 'ctl-foot' }, hintEl, progressEl));

  // drawers
  const drawersEl = h('section', { class: 'drawers', hidden: true });
  const drawers = {};
  MODULES.forEach((m, i) => {
    const statusEl = h('span', { class: 'status' });
    const tierSlot = h('span', { class: 'tier-slot' });
    const toggle = h(
      'button',
      { class: 'drawer-toggle', type: 'button', 'aria-expanded': 'false', onclick: () => toggleDrawer(m.id) },
      h('span', { class: 'sw', 'aria-hidden': 'true' }),
      h('span', { class: 'drawer-title' }, h('span', { class: 't', text: m.label }), tierSlot),
      statusEl,
      icon('caret-down', 'caret'),
    );
    const content = h('div', { class: 'drawer-content' });
    const bodyWrap = h('div', { class: 'drawer-body' }, h('div', { class: 'drawer-inner' }, content));
    const el = h('article', { class: 'drawer', style: `--accent:${m.accent};--i:${i}`, hidden: true }, h('div', { class: 'drawer-head' }, toggle), bodyWrap);
    drawers[m.id] = { el, toggle, statusEl, tierSlot, content, bodyWrap };
    drawersEl.appendChild(el);
  });

  const foot = h('p', { class: 'foot', hidden: true, text: 'Describes framing and structure, not verdicts. Read the source and decide for yourself.' });
  const live = h('div', { class: 'sr-only', 'aria-live': 'polite' });
  const bodyEl = h('div', { class: 'panel-body' }, intro, triageCard, controls, drawersEl, foot);
  const panel = h('section', { class: 'panel', role: 'dialog', 'aria-label': 'Belief Lens analysis', tabindex: '-1', hidden: true }, header, bodyEl, live);
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      showPanel(false);
    }
  });
  rootEl.append(pillBtn, panel);

  document.documentElement.appendChild(host);

  // Re-rendering removes the clicked button (Analyze / Retry); keep focus inside the panel so Escape still works.
  function keepFocus(force) {
    try {
      if (view === 'panel' && (force || !shadow.activeElement)) panel.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }

  // ---------- view ----------
  function showPanel(open) {
    if (open) flushPillShown();
    view = open ? 'panel' : 'pill';
    renderView();
    try {
      (open ? (stage === 'idle' ? analyzeBtn : panel) : pillBtn).focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }

  function renderView() {
    panel.hidden = view !== 'panel';
    pillBtn.hidden = view === 'panel';
    pillBtn.setAttribute('aria-expanded', String(view === 'panel'));
  }

  function renderPill() {
    pillLabel.textContent = det.label || 'Analyze this page';
    clear(pillIconHolder);
    pillIconHolder.appendChild(icon(kind === 'video' ? 'play-circle' : 'article'));
    pillBtn.setAttribute('aria-label', `Belief Lens: ${det.label || 'ready'}. Open analysis panel`);
    clear(introKicker);
    introKicker.append(icon(kind === 'video' ? 'play-circle' : 'article'), document.createTextNode(det.label || 'Ready to analyze'));
  }

  function renderStage() {
    intro.hidden = stage !== 'idle';
    triageCard.hidden = stage === 'idle';
    controls.hidden = stage !== 'ready';
    const anyRun = MOD_IDS.some((id) => mods[id].status !== 'idle');
    drawersEl.hidden = stage !== 'ready' || !anyRun;
    foot.hidden = stage !== 'ready';
  }

  function dismiss() {
    abortAll();
    clearHighlights(document.body);
    forgetRegistry();
    host.setAttribute('style', HOST_HIDDEN_STYLE);
  }

  // ---------- Stage 1 ----------
  function triageData() {
    return tri.result && isObj(tri.result) ? tri.result : parsePartialJson(tri.text);
  }

  function renderTriage() {
    if (stage === 'idle') return;
    const d = triageData();
    const running = stage === 'triage';
    const type = typeof d.content_type === 'string' && CONTENT_TYPES.includes(d.content_type) ? d.content_type : '';
    const tldr = typeof d.tldr === 'string' ? d.tldr.trim() : '';

    suggested = new Set(Array.isArray(d.recommended_modules) ? d.recommended_modules.filter((x) => MOD_BY_ID[x]) : []);

    // Skip the rebuild when nothing visible changed (keeps shimmer/caret animations running).
    const sig = `${stage}|${type}|${tldr}|${stage === 'error' ? tri.error && tri.error.code : ''}`;
    if (sig === triageSig) {
      renderControls();
      return;
    }
    triageSig = sig;

    clear(triageCard);
    triageCard.appendChild(
      h(
        'div',
        { class: 'card-top' },
        h('span', { class: 'eyebrow', text: 'At a glance' }),
        type ? h('span', { class: 'tag', text: type }) : running ? h('span', { class: 'shimmer tagsk' }) : null,
      ),
    );
    if (tldr) {
      triageCard.appendChild(h('p', { class: running ? 'tldr streaming' : 'tldr', text: tldr }));
    } else if (running) {
      triageCard.appendChild(
        h('div', { class: 'skel tldr-skel', 'aria-label': 'Reading the page' }, h('div', { class: 'shimmer w1' }), h('div', { class: 'shimmer w2' }), h('div', { class: 'shimmer w3' })),
      );
    }
    if (stage === 'error') {
      triageCard.appendChild(errorBox(tri.error, () => startTriage()));
    }
    renderControls();
  }

  function startTriage() {
    if (stage === 'triage') return;
    abortAll(); // also invalidates any older run
    clearHighlights(document.body);
    forgetRegistry();
    for (const id of MOD_IDS) {
      resetMod(mods[id]);
      drawers[id].bodySig = null;
    }
    tri = freshTriage();
    triageSig = '';
    stage = 'triage';
    const run = ++triageRun;
    tel('analyze');
    renderAll();
    keepFocus(true);
    const live_ = () => alive && run === triageRun;
    const handlers = {
      onMeta: (ev) => {
        if (!live_()) return;
        tri.meta = ev;
      },
      onDelta: (ev) => {
        if (!live_()) return;
        if (ev && typeof ev.text === 'string') tri.text += ev.text;
        schedule('triage', renderTriage);
      },
      onDone: (ev) => {
        if (!live_()) return;
        cancel('triage');
        tri.result = isObj(ev && ev.result) ? ev.result : parsePartialJson(tri.text);
        tri.abort = null;
        stage = 'ready';
        safe(renderAll);
        announce('Overview ready');
      },
      onError: (ev) => {
        if (!live_()) return;
        cancel('triage');
        tri.error = isObj(ev) ? ev : { code: '', message: '' };
        tri.abort = null;
        stage = 'error';
        safe(renderAll);
      },
    };
    try {
      tri.abort = client.runTriage(handlers);
    } catch (e) {
      handlers.onError({ code: 'upstream_error', message: e && e.message });
    }
  }

  // ---------- control bar ----------
  function setHint(id) {
    clear(hintEl);
    if (!id) {
      if (suggested.size) {
        hintEl.append(h('span', { class: 'sug-key', 'aria-hidden': 'true' }), document.createTextNode('Highlighted analyses are suggested for this piece.'));
      } else {
        hintEl.textContent = 'Run one analysis, or all five at once.';
      }
      return;
    }
    const m = MOD_BY_ID[id];
    hintEl.textContent = `${m.blurb}${suggested.has(id) ? ' Suggested for this piece.' : ''}`;
  }

  function renderControls() {
    const remaining = MOD_IDS.filter((id) => mods[id].status === 'idle' || mods[id].status === 'error').length;
    const running = MOD_IDS.some((id) => mods[id].status === 'streaming');
    const allDone = MOD_IDS.every((id) => mods[id].status === 'done');
    clear(runAllBtn);
    runAllBtn.disabled = remaining === 0;
    if (allDone) runAllBtn.append(icon('check-circle'), document.createTextNode('All 5 complete'));
    else if (remaining === 0 && running) runAllBtn.append(icon('lightning'), document.createTextNode('Running all 5…'));
    else if (remaining < MOD_IDS.length) runAllBtn.append(icon('lightning'), document.createTextNode(`Run remaining ${remaining}`));
    else runAllBtn.append(icon('lightning'), document.createTextNode('Run All 5'));
    const doneN = MOD_IDS.filter((id) => mods[id].status === 'done').length;
    railFill.style.setProperty('--p', String(doneN / MOD_IDS.length));
    countEl.textContent = `${doneN}/${MOD_IDS.length}`;

    for (const m of MODULES) {
      const btn = mpills[m.id];
      const mod = mods[m.id];
      const isSug = suggested.has(m.id);
      btn.classList.toggle('suggested', isSug);
      btn.setAttribute('aria-pressed', String(mod.open && mod.status !== 'idle'));
      const tip = `${m.label}: ${m.blurb}${isSug ? ' Suggested for this piece.' : ''}`;
      btn.setAttribute('title', tip);
      btn.setAttribute('aria-label', `${m.label}${isSug ? ' (suggested)' : ''}${mod.status === 'streaming' ? ', running' : mod.status === 'done' ? ', done' : ''}`);
      const st = btn.querySelector('.mpill-state');
      clear(st);
      if (mod.status === 'streaming') st.appendChild(h('span', { class: 'dot pulse' }));
      else if (mod.status === 'done') st.appendChild(icon('check-circle', 'tick'));
      else if (mod.status === 'error') st.appendChild(icon('warning', 'tick err'));
    }
    setHint(null);
  }

  function onPillClick(id) {
    const mod = mods[id];
    if (mod.status === 'idle' || mod.status === 'error') runModule(id, { user: true });
    else setOpen(id, !mod.open, true);
  }

  // Run All keeps the list scannable: only the first analysis it starts opens; the rest stream as
  // collapsed rows with live status, and opening one is a real click-through (module_open telemetry).
  function runAll() {
    tel('run_all');
    drawersEl.classList.add('stagger');
    setTimeout(() => drawersEl.classList.remove('stagger'), 1200);
    let opened = false;
    for (const id of MOD_IDS) {
      if (mods[id].status === 'idle' || mods[id].status === 'error') {
        runModule(id, { user: false, open: !opened || mods[id].open });
        opened = true;
      }
    }
  }

  // ---------- Stage 2 ----------
  function setOpen(id, open, user) {
    const mod = mods[id];
    const was = mod.open;
    mod.open = open;
    if (open && !was && user) tel('module_open', id);
    safe(() => renderDrawer(id));
    safe(renderControls);
    if (open) {
      setTimeout(() => {
        try {
          drawers[id].el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        } catch {
          /* ignore */
        }
      }, 60);
    }
  }

  function toggleDrawer(id) {
    setOpen(id, !mods[id].open, true);
  }

  function runModule(id, { user = false, open = true } = {}) {
    const mod = mods[id];
    if (!MOD_BY_ID[id] || mod.status === 'streaming' || mod.status === 'done') return;
    if (stage !== 'ready' || !tri.result) return;
    // retry: drop highlights from the previous attempt
    clearHighlights(document.body, id);
    forgetRegistry(id);
    const wasOpen = mod.open;
    drawers[id].bodySig = null;
    Object.assign(mod, freshMod(), { open: open || user, run: mod.run + 1, status: 'streaming' });
    const run = mod.run;
    const live_ = () => alive && mods[id] === mod && mod.run === run;
    tel('module_run', id);
    if (user && !wasOpen) tel('module_open', id);
    renderStage();
    renderDrawer(id);
    renderControls();
    if (user) {
      setTimeout(() => {
        try {
          drawers[id].el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        } catch {
          /* ignore */
        }
      }, 60);
    }
    keepFocus();

    const handlers = {
      onMeta: (ev) => {
        if (!live_()) return;
        mod.meta = isObj(ev) ? ev : null;
        schedule(`mod:${id}`, () => renderDrawer(id));
      },
      onDelta: (ev) => {
        if (!live_()) return;
        if (ev && typeof ev.text === 'string') mod.text += ev.text;
        schedule(`mod:${id}`, () => renderDrawer(id));
      },
      onDone: (ev) => {
        if (!live_()) return;
        cancel(`mod:${id}`);
        mod.result = isObj(ev && ev.result) ? ev.result : parsePartialJson(mod.text);
        mod.usage = ev && ev.usage;
        mod.latencyMs = ev && Number.isFinite(ev.latencyMs) ? ev.latencyMs : null;
        mod.abort = null;
        mod.status = 'done';
        safe(() => renderDrawer(id));
        flash(id);
        safe(renderControls);
        if (id === 'rhetoric') safe(highlightRhetoric);
        announce(`${MOD_BY_ID[id].label} ready`);
      },
      onError: (ev) => {
        if (!live_()) return;
        cancel(`mod:${id}`);
        mod.error = isObj(ev) ? ev : { code: '', message: '' };
        mod.abort = null;
        mod.status = 'error';
        mod.open = true;
        safe(() => renderDrawer(id));
        safe(renderControls);
      },
    };
    try {
      mod.abort = client.runModule(id, tri.result, handlers);
    } catch (e) {
      handlers.onError({ code: 'upstream_error', message: e && e.message });
    }
  }

  function highlightRhetoric() {
    if (kind === 'video') return;
    const res = mods.rhetoric.result;
    clearHighlights(document.body, 'rhetoric');
    forgetRegistry('rhetoric');
    const accent = MOD_BY_ID.rhetoric.accent;
    for (const t of Array.isArray(res && res.techniques) ? res.techniques : []) {
      const quote = t && t.anchor && typeof t.anchor.quote === 'string' ? t.anchor.quote.trim() : '';
      if (quote) ensureMarks(document.body, quote, { module: 'rhetoric', color: accent, label: techniqueLabel(t.technique) });
    }
  }

  function errorBox(err, onRetry) {
    return h(
      'div',
      { class: 'error-box', role: 'alert' },
      icon('warning'),
      h(
        'div',
        { class: 'err-text' },
        h('span', { text: errorText(err) }),
        h('button', { class: 'btn ghost', type: 'button', onclick: onRetry }, icon('arrow-clockwise'), h('span', { text: 'Retry' })),
      ),
    );
  }

  function skeleton() {
    return h('div', { class: 'skel', 'aria-label': 'Analyzing' }, h('div', { class: 'shimmer w1' }), h('div', { class: 'shimmer w2' }), h('div', { class: 'shimmer w3' }));
  }

  const STATUS_TEXT = { idle: 'Ready', streaming: 'Analyzing', done: 'Done', error: 'Failed' };

  function renderDrawer(id) {
    const d = drawers[id];
    const mod = mods[id];
    const def = MOD_BY_ID[id];

    d.el.hidden = mod.status === 'idle';
    d.el.classList.toggle('open', mod.open);
    d.toggle.setAttribute('aria-expanded', String(mod.open));
    d.bodyWrap.setAttribute('aria-hidden', String(!mod.open));

    // status chip: rebuilt only when the status changes (keeps the pulse animation running)
    if (d.statusKey !== mod.status) {
      d.statusKey = mod.status;
      clear(d.statusEl);
      d.statusEl.className = `${mod.status === 'streaming' ? 'badge' : 'tag'} status ${mod.status}`;
      if (mod.status === 'streaming') d.statusEl.appendChild(h('span', { class: 'dot pulse' }));
      else if (mod.status === 'done') d.statusEl.appendChild(icon('check-circle'));
      else if (mod.status === 'error') d.statusEl.appendChild(icon('warning'));
      d.statusEl.appendChild(document.createTextNode(STATUS_TEXT[mod.status]));
    }

    // tier badge
    const deep = !!(mod.meta && mod.meta.escalated);
    if (d.deep !== deep) {
      d.deep = deep;
      clear(d.tierSlot);
      if (deep) {
        d.tierSlot.appendChild(
          h('span', { class: 'tag tier', title: 'Escalated to the high-tier reasoning model for this piece' }, icon('lightning'), document.createTextNode('Deep')),
        );
      }
    }

    if (!mod.open && mod.status === 'streaming') return; // render lazily when opened

    const data = mod.status === 'done' && isObj(mod.result) ? mod.result : parsePartialJson(mod.text);
    // Skip the rebuild when nothing visible changed (avoids restarting animations / churning the DOM).
    let sig;
    try {
      sig = `${mod.status}|${kind}|${mod.error && mod.error.code}|${JSON.stringify(data)}`;
    } catch {
      sig = null;
    }
    if (sig !== null && sig === d.bodySig) return;
    d.bodySig = sig;
    const el = renderModule(id, data, {
      moduleLabel: def.label,
      accent: def.accent,
      kind,
      done: mod.status === 'done',
    });

    clear(d.content);
    if (el) d.content.appendChild(el);
    else if (mod.status === 'streaming') d.content.appendChild(skeleton());
    if (mod.status === 'error') d.content.appendChild(errorBox(mod.error, () => runModule(id, { user: false })));
    if (mod.status === 'done') {
      const rows = usageFacts(mod);
      if (rows.length) d.content.appendChild(h('dl', { class: 'facts meta' }, rows.map(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])));
    }
  }

  // DESIGN.md feedback flash: a newly completed row pulses --o50 once.
  function flash(id) {
    const el = drawers[id] && drawers[id].el;
    if (!el) return;
    el.classList.remove('flash');
    void el.offsetWidth; // restart the animation if it is already running
    el.classList.add('flash');
    setTimeout(() => {
      try {
        el.classList.remove('flash');
      } catch {
        /* ignore */
      }
    }, 1100);
  }

  function announce(text) {
    live.textContent = text;
  }

  function renderAll() {
    safe(renderPill);
    safe(renderView);
    safe(renderStage);
    safe(renderTriage);
    for (const id of MOD_IDS) safe(() => renderDrawer(id));
    safe(renderControls);
  }

  // ---------- lifecycle ----------
  function abortAll() {
    triageRun++;
    try {
      if (typeof tri.abort === 'function') tri.abort();
    } catch {
      /* ignore */
    }
    tri.abort = null;
    for (const id of MOD_IDS) {
      const m = mods[id];
      m.run++; // invalidates in-flight handlers
      try {
        if (typeof m.abort === 'function') m.abort();
      } catch {
        /* ignore */
      }
      m.abort = null;
    }
    for (const k of Array.from(timers.keys())) cancel(k);
  }

  function unmount() {
    if (!alive) return;
    abortAll();
    alive = false;
    clearHighlights(document.body);
    forgetRegistry();
    try {
      host.remove();
    } catch {
      /* ignore */
    }
  }

  function update(next) {
    if (!alive) return;
    abortAll();
    clearHighlights(document.body);
    forgetRegistry();
    if (next && typeof next === 'object') {
      det = next;
      kind = next.kind || kind;
    }
    stage = 'idle';
    tri = freshTriage();
    triageSig = '';
    suggested = new Set();
    for (const id of MOD_IDS) {
      resetMod(mods[id]);
      drawers[id].bodySig = null;
    }
    view = 'pill';
    host.setAttribute('style', HOST_STYLE);
    renderAll();
    notePillShown();
  }

  renderAll();
  notePillShown();

  return { unmount, update };
}
