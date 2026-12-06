// Belief Lens — Shadow-DOM analysis UI.
//   mountOverlay({ detection, client, sourceKind, mode, page, initialState, onDock, onUndock, onMinimize, onClose, onState })
//     => { unmount(), update(detection), restore(snapshot, { show }), dismiss(), exportState() }
// mode 'floating' (default): corner pill + floating card in the page (content script).
// mode 'embedded': the full panel inside Chrome's native side panel page (sidepanel.js); `page` proxies the tab.
// See docs/CONTRACT.md §2 (SSE events) and §5 (client + UI interfaces).

import { MODULES, CONTENT_TYPES } from '../../../shared/schemas.js';
import css from './styles.css';
import { icon } from './icons.js';
import { ensureFonts } from './fonts.js';
import { h, clear, renderModule, techniqueLabel } from './render.js';
import { parsePartialJson } from './partial-json.js';
import { HOST_ATTR } from './anchors.js';
import { localPage, quotesIn } from './page.js';

export { parsePartialJson } from './partial-json.js';

const HOST_STYLE =
  'all: initial !important; position: fixed !important; right: 16px !important; bottom: 16px !important; ' +
  'z-index: 2147483647 !important; display: block !important;';
const HOST_HIDDEN_STYLE = 'all: initial !important; display: none !important;';
// Embedded (side panel page): fill that document's viewport exactly, independent of <body> layout.
const HOST_EMBEDDED_STYLE = 'all: initial; display: block; position: fixed; top: 0; right: 0; bottom: 0; left: 0;';
// Sidebar view: the host docks to the right edge at full viewport height (overlaying the page, never reflowing it).
const HOST_SIDEBAR_STYLE =
  'all: initial !important; position: fixed !important; top: 0 !important; right: 0 !important; bottom: 0 !important; ' +
  'z-index: 2147483647 !important; display: block !important;';
const PREF_KEY = 'beliefLensSidebar';
const THEME_KEY = 'beliefLensDark';
const SIDEBAR_W = 440; // px; also drives the panel width via --sidebar-w
const MIN_PAGE_W = 480; // below this much remaining width the sidebar overlays instead of squeezing the page
const PUSH_ATTR = 'data-belief-lens-push';
const PUSH_STYLE_ATTR = 'data-belief-lens-style';

/**
 * Push the host page aside while the sidebar is open: a right margin on <html> narrows the page's
 * normal flow, and position:relative makes <html> the containing block for absolutely positioned app
 * roots (e.g. YouTube's ytd-app), so they narrow too. One injected rule keyed on an attribute, so turning
 * it off restores the page's own styles exactly. Page CSS cannot move position:fixed chrome (it is
 * viewport-relative) or change layouts chosen by viewport media queries; those parts stay under the sheet.
 */
const pagePush = {
  active: false,
  ensureStyle() {
    if (document.querySelector(`style[${PUSH_STYLE_ATTR}]`)) return;
    const st = document.createElement('style');
    st.setAttribute(PUSH_STYLE_ATTR, '');
    st.textContent =
      `html[${PUSH_ATTR}] { margin-right: ${SIDEBAR_W}px !important; position: relative !important; transition: margin-right .6s cubic-bezier(.16,1,.3,1) !important; }` +
      `html[${PUSH_ATTR}="off"] { margin-right: 0 !important; }`;
    (document.head || document.documentElement).appendChild(st);
  },
  set(on) {
    const de = document.documentElement;
    if (!de) return;
    if (on === this.active) return;
    this.active = on;
    try {
      if (on) {
        this.ensureStyle();
        de.setAttribute(PUSH_ATTR, 'off'); // start from 0 so the margin animates in
        void de.offsetWidth;
        de.setAttribute(PUSH_ATTR, 'on');
      } else {
        de.setAttribute(PUSH_ATTR, 'off'); // animate back to 0, then drop the hook entirely
        setTimeout(() => {
          if (!this.active && de.getAttribute(PUSH_ATTR) === 'off') de.removeAttribute(PUSH_ATTR);
        }, 650);
      }
      // Pages that size themselves in JS (e.g. YouTube's player) re-measure on resize.
      const nudge = () => {
        try {
          window.dispatchEvent(new Event('resize'));
        } catch {
          /* ignore */
        }
      };
      nudge();
      setTimeout(nudge, 650);
    } catch {
      /* never break the host page */
    }
  },
  remove() {
    this.active = false;
    try {
      const de = document.documentElement;
      const was = de && de.hasAttribute(PUSH_ATTR);
      if (was) de.removeAttribute(PUSH_ATTR);
      document.querySelectorAll(`style[${PUSH_STYLE_ATTR}]`).forEach((n) => n.remove());
      if (was) window.dispatchEvent(new Event('resize'));
    } catch {
      /* ignore */
    }
  },
};

const viewportW = () => {
  const w = Number(globalThis.innerWidth) || (document.documentElement && document.documentElement.clientWidth) || 0;
  return w > 0 ? w : 1280;
};

/** Remembered view preferences (chrome.storage.sync; local to the browser profile, never a network call). */
const prefs = {
  async getSidebar() {
    try {
      const area = globalThis.chrome && chrome.storage && chrome.storage.sync;
      if (!area || typeof area.get !== 'function') return false;
      const got = await area.get({ [PREF_KEY]: false });
      return !!(got && got[PREF_KEY]);
    } catch {
      return false;
    }
  },
  setSidebar(v) {
    try {
      const area = globalThis.chrome && chrome.storage && chrome.storage.sync;
      if (area && typeof area.set === 'function') Promise.resolve(area.set({ [PREF_KEY]: !!v })).catch(() => {});
    } catch {
      /* preference is best-effort */
    }
  },
  async getDark() {
    try {
      const area = globalThis.chrome && chrome.storage && chrome.storage.sync;
      if (area && typeof area.get === 'function') {
        const got = await area.get({ [THEME_KEY]: false });
        return !!(got && got[THEME_KEY]);
      }
      if (globalThis.localStorage) return globalThis.localStorage.getItem(THEME_KEY) === '1';
      return false;
    } catch {
      return false;
    }
  },
  setDark(v) {
    try {
      const area = globalThis.chrome && chrome.storage && chrome.storage.sync;
      if (area && typeof area.set === 'function') {
        Promise.resolve(area.set({ [THEME_KEY]: !!v })).catch(() => {});
        return;
      }
      if (globalThis.localStorage) globalThis.localStorage.setItem(THEME_KEY, v ? '1' : '0');
    } catch {
      /* preference is best-effort */
    }
  },
};

const MOD_BY_ID = Object.fromEntries(MODULES.map((m) => [m.id, m]));
const MOD_IDS = MODULES.map((m) => m.id);
const RENDER_MS = 40; // coalesce streaming re-renders

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const nf = (n) => Number(n || 0).toLocaleString('en-US');

const ERROR_COPY = {
  budget_exceeded: 'The local budget cap is reached, so requests are paused to protect your spend. Raise or reset it in Settings.',
  no_key: 'No OpenRouter API key is configured yet. Open Settings to add your key.',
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

/** Key-value rows for a finished module (`.facts` list): tokens, cost, time, tier. */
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
  // "Find sources" lookups for this module's claims (cached answers cost nothing and are not counted)
  const looked = Object.values(isObj(mod.sources) ? mod.sources : {}).filter((s) => s && s.status === 'done' && !s.cached);
  if (looked.length) {
    const cost = looked.reduce((a, s) => a + (Number(s.usage && s.usage.costUsd) || 0), 0);
    rows.push(['Sources', `${looked.length} search${looked.length === 1 ? '' : 'es'} · ${formatCost(cost)}`]);
  }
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
  sources: {}, // fact index -> { status: loading|done|error, items, usage, cached, error, abort }
});
// Reset in place but keep the run counter monotonic so stale handlers can never match a new run.
const resetMod = (m) => Object.assign(m, freshMod(), { run: m.run });
const freshTriage = () => ({ text: '', result: null, meta: null, error: null, abort: null });

export function mountOverlay({
  detection,
  client,
  sourceKind,
  mode = 'floating',
  page = localPage(),
  initialState = null,
  onDock = null, // floating: (snapshot) => Promise<boolean>; true = Chrome's side panel took over
  onUndock = null, // embedded: (snapshot) => void
  onMinimize = null, // embedded: (snapshot) => void
  onClose = null, // embedded: () => void
  onState = null, // embedded: (snapshot) => void, after every settled change
} = {}) {
  const embedded = mode === 'embedded';
  // A re-injected content script must not stack overlays.
  try {
    document.querySelectorAll(`[${HOST_ATTR}]`).forEach((n) => n.remove());
    pagePush.remove(); // a previous copy of the content script may have left the page pushed
  } catch {
    /* ignore */
  }

  let det = detection && typeof detection === 'object' ? detection : { kind: 'article', label: 'Analyze this page' };
  let kind = sourceKind || det.kind || 'article';
  let alive = true;
  let view = embedded ? 'panel' : 'pill'; // 'pill' | 'panel'
  let docked = false; // floating mode: preference for the sidebar view
  let cssDocked = false; // floating mode: in-page sidebar (fallback when the native side panel is unavailable)
  let native = false; // floating mode: hidden because Chrome's side panel shows this analysis
  let dismissed = false;
  let dark = false;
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
    if (!embedded) pillShownPending = true;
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

  // Reject untrusted programmatic clicks (isTrusted === false in browsers) to stop host-page clickjacking.
  const onTrusted = (fn) => (e) => {
    if (e && e.isTrusted === false) return;
    fn(e);
  };

  function createLensSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const mk = (tag, attrs) => {
      const node = typeof document.createElementNS === 'function' ? document.createElementNS(ns, tag) : document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      return node;
    };
    const svg = mk('svg', { class: 'lens-draw', viewBox: '0 0 44 44', fill: 'none', 'aria-hidden': 'true' });
    svg.appendChild(mk('circle', { class: 'lens-circle', cx: '20', cy: '20', r: '17', pathLength: '100', transform: 'rotate(45 20 20)' }));
    svg.appendChild(mk('line', { class: 'lens-handle', x1: '32.02', y1: '32.02', x2: '37.5', y2: '37.5', pathLength: '100' }));
    return svg;
  }

  function createBrandSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const mk = (tag, attrs) => {
      const node = typeof document.createElementNS === 'function' ? document.createElementNS(ns, tag) : document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      return node;
    };
    const svg = mk('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round' });
    svg.appendChild(mk('circle', { cx: '7', cy: '7', r: '5' }));
    svg.appendChild(mk('path', { d: 'M10.8 10.8 14.5 14.5' }));
    return svg;
  }

  // ---------- static DOM ----------
  ensureFonts(document);
  const host = document.createElement('div');
  host.setAttribute(HOST_ATTR, '1');
  host.setAttribute('style', embedded ? HOST_EMBEDDED_STYLE : HOST_STYLE);
  // Closed Shadow DOM prevents host-page JavaScript from reading/modifying overlay UI or clicking paid actions.
  const shadow = host.attachShadow({ mode: 'closed' });
  const styleEl = document.createElement('style');
  styleEl.textContent = css;
  shadow.appendChild(styleEl);

  const rootEl = h('div', { class: embedded ? 'root embedded' : 'root', style: `--sidebar-w:${SIDEBAR_W}px` });
  shadow.appendChild(rootEl);

  // pill
  const pillIconHolder = h('span', { class: 'pill-icon' });
  const pillLabel = h('span', { class: 'pill-label' });
  const pillBtn = h(
    'button',
    { class: 'pill', type: 'button', 'aria-expanded': 'false', onclick: onTrusted(() => showPanel(true)) },
    pillIconHolder,
    pillLabel,
    h('span', { class: 'pill-dot', 'aria-hidden': 'true' }),
  );

  // panel header
  const brandMark = h('span', { class: 'brand-mark', 'aria-hidden': 'true' }, createBrandSvg());
  const themeBtn = h('button', { class: 'icon-btn theme', type: 'button', 'aria-pressed': 'false', onclick: onTrusted(() => toggleTheme()) });
  const dockBtn = h('button', { class: 'icon-btn dock', type: 'button', 'aria-pressed': 'false', onclick: onTrusted(() => toggleDock()) });
  const minBtn = h('button', { class: 'icon-btn min', type: 'button', title: 'Minimize', 'aria-label': 'Minimize Belief Lens', onclick: onTrusted(() => minimize()) }, icon('minus'));
  const closeBtn = h('button', { class: 'icon-btn close', type: 'button', title: 'Close', 'aria-label': 'Close Belief Lens', onclick: onTrusted(() => closeAll()) }, icon('x'));
  const header = h(
    'header',
    { class: 'panel-head' },
    h('div', { class: 'brand' }, brandMark, h('span', { class: 'wordmark', text: 'Belief Lens' })),
    h('div', { class: 'head-actions' }, themeBtn, dockBtn, minBtn, closeBtn),
  );

  // intro (stage 0 inside the panel)
  const introKicker = h('span', { class: 'tag grey kicker', style: '--i:0' });
  const analyzeBtn = h(
    'button',
    { class: 'btn primary big cta', type: 'button', style: '--i:3', onclick: onTrusted(() => startTriage()) },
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

  // control bar: Run All + one fixed-height status line (no hover-swapped copy, so the bar never jumps)
  const runAllBtn = h('button', { class: 'btn primary run-all', type: 'button', onclick: onTrusted(() => runAll()) });
  const sugEl = h('p', { class: 'ctl-note' });
  const railFill = h('span', { class: 'rail-fill' });
  const countEl = h('output', { class: 'count' });
  const progressEl = h('div', { class: 'progress', title: 'Analyses complete' }, h('span', { class: 'rail', 'aria-hidden': 'true' }, railFill), countEl);
  const controls = h('section', { class: 'controls', hidden: true }, runAllBtn, h('div', { class: 'ctl-foot' }, sugEl, progressEl));

  // module rows: each row is the module's run control, live status and accordion in one
  const drawersEl = h('section', { class: 'drawers', hidden: true, role: 'list', 'aria-label': 'Analyses' });
  const drawers = {};
  MODULES.forEach((m, i) => {
    const statusEl = h('span', { class: 'status' });
    const tierSlot = h('span', { class: 'tier-slot' });
    const subEl = h('span', { class: 'drawer-sub' });
    const toggle = h(
      'button',
      { class: 'drawer-toggle', type: 'button', 'aria-expanded': 'false', onclick: onTrusted(() => onRowClick(m.id)) },
      h('span', { class: 'mod-ico', 'aria-hidden': 'true' }, icon(m.icon), h('span', { class: 'ring' }), createLensSvg()),
      h('span', { class: 'drawer-main' }, h('span', { class: 'drawer-title' }, h('span', { class: 't', text: m.label }), tierSlot), subEl),
      statusEl,
      icon('caret-down', 'caret'),
    );
    const content = h('div', { class: 'drawer-content' });
    const bodyWrap = h('div', { class: 'drawer-body' }, h('div', { class: 'drawer-inner' }, content));
    const el = h('article', { class: 'drawer idle', role: 'listitem', style: `--i:${i}` }, h('div', { class: 'drawer-head' }, toggle), bodyWrap);
    drawers[m.id] = { el, toggle, statusEl, tierSlot, subEl, content, bodyWrap };
    drawersEl.appendChild(el);
  });

  const foot = h('p', { class: 'foot', hidden: true, text: 'Describes framing and structure, not verdicts. Read the source and decide for yourself.' });
  const live = h('div', { class: 'sr-only', 'aria-live': 'polite' });
  const bodyEl = h('div', { class: 'panel-body' }, intro, triageCard, controls, drawersEl, foot);
  const panel = h('section', { class: 'panel', role: embedded ? 'region' : 'dialog', 'aria-label': 'Belief Lens analysis', tabindex: '-1', hidden: !embedded }, header, bodyEl, live);
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      minimize();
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
    if (embedded) return;
    if (open) {
      flushPillShown();
      // The remembered sidebar preference opens Chrome's side panel straight from this click
      // (a user gesture), or the in-page sidebar where the native panel isn't available.
      if (docked && !cssDocked) {
        if (onDock) {
          tryNativeDock();
          return;
        }
        cssDocked = true;
      }
    }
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
    pillBtn.hidden = view === 'panel' || embedded;
    pillBtn.setAttribute('aria-expanded', String(view === 'panel'));
    const asSidebar = !embedded && view === 'panel' && cssDocked;
    rootEl.classList.toggle('sidebar', asSidebar);
    if (!dismissed && !embedded) host.setAttribute('style', native ? HOST_HIDDEN_STYLE : asSidebar ? HOST_SIDEBAR_STYLE : HOST_STYLE);
    renderPush();
    renderDockBtn();
    renderTheme();
  }

  function renderTheme() {
    rootEl.classList.toggle('dark', dark);
    if (embedded) {
      try {
        document.documentElement.classList.toggle('dark', dark);
      } catch {
        /* ignore */
      }
    }
    if (themeBtn.dataset.dark === String(dark)) return;
    themeBtn.dataset.dark = String(dark);
    const label = dark ? 'Switch to light mode' : 'Switch to dark mode';
    themeBtn.setAttribute('aria-pressed', String(dark));
    themeBtn.setAttribute('aria-label', label);
    themeBtn.title = label;
    clear(themeBtn);
    themeBtn.appendChild(icon(dark ? 'sun' : 'moon'));
  }

  function toggleTheme() {
    dark = !dark;
    prefs.setDark(dark);
    renderTheme();
  }

  const onStorageChanged = (changes, areaName) => {
    if (!alive || areaName !== 'sync' || !changes || !(THEME_KEY in changes)) return;
    dark = !!changes[THEME_KEY].newValue;
    safe(renderTheme);
  };
  try {
    if (globalThis.chrome?.storage?.onChanged?.addListener) {
      chrome.storage.onChanged.addListener(onStorageChanged);
    }
  } catch {
    /* ignore */
  }

  // The sidebar pushes the page aside when there is room; on narrow windows it overlays instead.
  function renderPush() {
    const want = alive && !embedded && !native && !dismissed && view === 'panel' && cssDocked && viewportW() - SIDEBAR_W >= MIN_PAGE_W;
    rootEl.classList.toggle('pushing', want);
    pagePush.set(want);
  }
  const onResize = () => safe(renderPush);
  try {
    window.addEventListener('resize', onResize);
  } catch {
    /* ignore */
  }

  function renderDockBtn() {
    const on = embedded || cssDocked;
    if (dockBtn.dataset.docked === String(on)) return;
    dockBtn.dataset.docked = String(on);
    const label = on ? 'Back to floating panel' : 'Expand to sidebar';
    dockBtn.setAttribute('aria-pressed', String(on));
    dockBtn.setAttribute('aria-label', label);
    dockBtn.title = label;
    clear(dockBtn);
    dockBtn.appendChild(icon(on ? 'arrows-in-simple' : 'sidebar-simple'));
  }

  function toggleDock() {
    if (embedded) {
      prefs.setSidebar(false);
      if (onUndock) onUndock(exportState());
      return;
    }
    if (cssDocked) {
      cssDocked = false;
      docked = false;
      prefs.setSidebar(false);
      renderView();
      focusDock();
      return;
    }
    docked = true;
    prefs.setSidebar(true);
    if (onDock) tryNativeDock();
    else enterCssDock();
  }

  function focusDock() {
    try {
      dockBtn.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }

  // Prefer Chrome's native side panel (it resizes the viewport, so every site reflows). If Chrome
  // refuses (no API, no user gesture, old version), fall back to the in-page sidebar that pushes the page.
  function tryNativeDock() {
    const snap = exportState();
    let settled = false;
    Promise.resolve()
      .then(() => onDock(snap))
      .catch(() => false)
      .then((ok) => {
        if (settled || !alive) return;
        settled = true;
        if (ok) enterNative();
        else enterCssDock();
      });
  }

  function enterNative() {
    flushPillShown();
    abortAll(); // in-flight analyses resume in the side panel, which received the snapshot
    native = true;
    cssDocked = false;
    view = 'pill';
    renderView();
  }

  function enterCssDock() {
    cssDocked = true;
    native = false;
    view = 'panel';
    renderView();
    focusDock();
  }

  function minimize() {
    if (embedded) {
      if (onMinimize) onMinimize(exportState());
      return;
    }
    showPanel(false);
  }

  function closeAll() {
    if (embedded) {
      if (onClose) onClose(exportState());
      return;
    }
    dismiss();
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
    drawersEl.hidden = stage !== 'ready';
    foot.hidden = stage !== 'ready';
    renderBusy();
  }

  // Loading: an indeterminate Signal Orange bar under the header while anything is in flight.
  function renderBusy() {
    const busy = stage === 'triage' || MOD_IDS.some((id) => mods[id].status === 'streaming');
    header.classList.toggle('busy', busy);
    progressEl.classList.toggle('busy', busy);
  }

  function dismiss(snap = null) {
    if (snap && snap.stage === 'ready') importState(snap, { resume: false });
    abortAll();
    // Reset any aborted in-flight work back to idle while preserving all finished triage/module/sources output.
    if (stage === 'triage') {
      tri = freshTriage();
      triageSig = '';
      stage = 'idle';
    }
    for (const id of MOD_IDS) {
      if (mods[id].status === 'streaming') {
        resetMod(mods[id]);
        drawers[id].bodySig = null;
      }
    }
    page.clear();
    dismissed = true;
    native = false;
    cssDocked = false;
    if (!embedded) host.setAttribute('style', HOST_HIDDEN_STYLE);
    pagePush.remove();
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
    page.clear();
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
        emitState();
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
  function renderControls() {
    const remaining = MOD_IDS.filter((id) => mods[id].status === 'idle' || mods[id].status === 'error').length;
    const running = MOD_IDS.some((id) => mods[id].status === 'streaming');
    const allDone = MOD_IDS.every((id) => mods[id].status === 'done');
    const label = allDone
      ? 'All 5 complete'
      : remaining === 0 && running
        ? 'Running all 5…'
        : remaining < MOD_IDS.length
          ? `Run remaining ${remaining}`
          : 'Run All 5';
    if (runAllBtn.dataset.label !== label) {
      runAllBtn.dataset.label = label;
      clear(runAllBtn);
      runAllBtn.append(icon(allDone ? 'check-circle' : 'lightning'), h('span', { text: label }));
    }
    runAllBtn.disabled = remaining === 0;
    runAllBtn.classList.toggle('running', remaining === 0 && running);
    runAllBtn.classList.toggle('fresh', remaining === MOD_IDS.length);
    const doneN = MOD_IDS.filter((id) => mods[id].status === 'done').length;
    railFill.style.setProperty('--p', String(doneN / MOD_IDS.length));
    countEl.textContent = `${doneN}/${MOD_IDS.length}`;

    const sug = MODULES.filter((m) => suggested.has(m.id)).map((m) => m.short);
    sugEl.textContent = sug.length ? `Suggested: ${sug.join(', ')}` : 'Run one analysis, or all five at once.';
    sugEl.title = sugEl.textContent;

    for (const id of MOD_IDS) renderHead(id);
    renderBusy();
  }

  function onRowClick(id) {
    const mod = mods[id];
    if (mod.status === 'idle') runModule(id, { user: true });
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

  function runModule(id, { user = false, open = true } = {}) {
    const mod = mods[id];
    if (!MOD_BY_ID[id] || mod.status === 'streaming' || mod.status === 'done') return;
    if (stage !== 'ready' || !tri.result) return;
    // retry: drop highlights from the previous attempt
    page.clear(id);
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
        resolveQuotes(id);
        announce(`${MOD_BY_ID[id].label} ready`);
        emitState();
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
        emitState();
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
    const items = [];
    for (const t of Array.isArray(res && res.techniques) ? res.techniques : []) {
      const quote = t && t.anchor && typeof t.anchor.quote === 'string' ? t.anchor.quote.trim() : '';
      if (quote) items.push({ quote, label: techniqueLabel(t.technique) });
    }
    page.highlight('rhetoric', items);
  }

  // A page in another document (side panel) can't be searched synchronously while rendering:
  // resolve a finished module's quotes first, then re-render so found ones become jump links.
  function resolveQuotes(id) {
    if (kind === 'video' || typeof page.prepare !== 'function') return;
    const mod = mods[id];
    const run = mod.run;
    Promise.resolve(page.prepare(quotesIn(mod.result)))
      .then((changed) => {
        if (!changed || !alive || mod.run !== run || mod.status !== 'done') return;
        drawers[id].bodySig = null;
        safe(() => renderDrawer(id));
      })
      .catch(() => {});
  }

  // ---------- "Find sources" (one on-demand web search per verifiable claim) ----------
  function sourcesCtx(id) {
    const mod = mods[id];
    return {
      enabled: !!(client && typeof client.findSources === 'function'),
      get: (i) => mod.sources[i],
      find: (i, fact) => findSources(id, i, fact),
    };
  }

  function rerenderBody(id) {
    drawers[id].bodySig = null;
    safe(() => renderDrawer(id));
  }

  function findSources(id, i, fact) {
    const mod = mods[id];
    if (mod.status !== 'done' || !fact || typeof fact.statement !== 'string' || !fact.statement.trim()) return;
    const prev = mod.sources[i];
    if (prev && (prev.status === 'loading' || prev.status === 'done')) return;
    const run = mod.run;
    const entry = { status: 'loading', items: [], usage: null, cached: false, error: null, abort: null };
    mod.sources[i] = entry;
    const live_ = () => alive && mod.run === run && mod.sources[i] === entry;
    rerenderBody(id);
    const context = fact.anchor && typeof fact.anchor.quote === 'string' ? fact.anchor.quote.trim() : '';
    const handlers = {
      onDone: (ev) => {
        if (!live_()) return;
        entry.status = 'done';
        entry.items = isObj(ev) && Array.isArray(ev.sources) ? ev.sources : [];
        entry.usage = isObj(ev) && isObj(ev.usage) ? ev.usage : null;
        entry.cached = !!(isObj(ev) && ev.cached);
        entry.abort = null;
        rerenderBody(id);
        announce(entry.items.length ? `${Math.min(entry.items.length, 3)} sources found` : 'No sources found');
        emitState();
      },
      onError: (ev) => {
        if (!live_()) return;
        entry.status = 'error';
        entry.error = isObj(ev) ? ev : { code: '', message: '' };
        entry.abort = null;
        rerenderBody(id);
      },
    };
    try {
      entry.abort = client.findSources({ claim: fact.statement.trim().slice(0, 600), context: context.slice(0, 400) }, handlers);
    } catch (e) {
      handlers.onError({ code: 'upstream_error', message: e && e.message });
    }
  }

  function openSettings() {
    try {
      if (globalThis.chrome?.runtime?.sendMessage) {
        chrome.runtime.sendMessage({ type: 'openOptions' }, () => void chrome.runtime.lastError);
      }
    } catch {
      /* ignore */
    }
  }

  function errorBox(err, onRetry) {
    const needsSettings = err && (err.code === 'no_key' || err.code === 'budget_exceeded') && globalThis.chrome?.runtime?.sendMessage;
    return h(
      'div',
      { class: 'error-box', role: 'alert' },
      icon('warning'),
      h(
        'div',
        { class: 'err-text' },
        h('span', { text: errorText(err) }),
        h(
          'div',
          { class: 'chips' },
          needsSettings ? h('button', { class: 'btn primary ghost', type: 'button', onclick: onTrusted(openSettings), text: 'Open Settings' }) : null,
          h('button', { class: 'btn ghost', type: 'button', onclick: onTrusted(onRetry) }, icon('arrow-clockwise'), h('span', { text: 'Retry' })),
        ),
      ),
    );
  }

  function skeleton() {
    return h('div', { class: 'skel', 'aria-label': 'Analyzing' }, h('div', { class: 'shimmer w1' }), h('div', { class: 'shimmer w2' }), h('div', { class: 'shimmer w3' }));
  }

  const STATUS_TEXT = { idle: 'Run', streaming: 'Analyzing', done: 'Done', error: 'Failed' };

  /** Row chrome only (state, suggestion, tier, labels). Cheap; never touches the body. */
  function renderHead(id) {
    const d = drawers[id];
    const mod = mods[id];
    const def = MOD_BY_ID[id];
    const isSug = suggested.has(id);

    for (const st of ['idle', 'streaming', 'done', 'error']) d.el.classList.toggle(st, mod.status === st);
    d.el.classList.toggle('suggested', isSug);
    d.el.classList.toggle('open', mod.open);
    d.toggle.setAttribute('aria-expanded', String(mod.open && mod.status !== 'idle'));
    d.bodyWrap.setAttribute('aria-hidden', String(!mod.open));
    const action = mod.status === 'idle' ? 'run' : mod.status === 'streaming' ? 'analyzing' : mod.status === 'done' ? 'done' : 'failed';
    d.toggle.setAttribute('aria-label', `${def.label}${isSug ? ', suggested' : ''}, ${action}`);
    d.toggle.title = `${def.label}: ${def.blurb}`;

    const subKey = `${isSug}|${def.blurb}`;
    if (d.subKey !== subKey) {
      d.subKey = subKey;
      clear(d.subEl);
      if (isSug) d.subEl.append(h('b', { text: 'Suggested' }), document.createTextNode(' · '));
      d.subEl.append(document.createTextNode(def.blurb));
    }

    // status: rebuilt only when the status changes (keeps the pulse / spinner animations running)
    if (d.statusKey !== mod.status) {
      d.statusKey = mod.status;
      clear(d.statusEl);
      if (mod.status === 'idle') {
        d.statusEl.className = 'status idle run-cue';
        d.statusEl.append(h('span', { text: STATUS_TEXT.idle }), icon('arrow-right'));
      } else {
        d.statusEl.className = `${mod.status === 'streaming' ? '' : 'tag '}status ${mod.status}`;
        if (mod.status === 'done') d.statusEl.appendChild(icon('check-circle'));
        else if (mod.status === 'error') d.statusEl.appendChild(icon('warning'));
        d.statusEl.appendChild(document.createTextNode(STATUS_TEXT[mod.status]));
      }
    }

    // tier badge
    const deep = !!(mod.meta && mod.meta.escalated);
    if (d.deep !== deep) {
      d.deep = deep;
      clear(d.tierSlot);
      if (deep) {
        d.tierSlot.appendChild(
          h('span', { class: 'tag tier', title: 'Deep: escalated to the high-tier reasoning model for this piece' }, icon('lightning'), h('span', { class: 'sr-only', text: 'Deep' })),
        );
      }
    }
  }

  function renderDrawer(id) {
    const d = drawers[id];
    const mod = mods[id];
    const def = MOD_BY_ID[id];
    renderHead(id);

    if (mod.status === 'idle') {
      if (d.bodySig !== 'idle') {
        d.bodySig = 'idle';
        clear(d.content);
      }
      return;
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
      page,
      sources: id === 'fact_spin' ? sourcesCtx(id) : null,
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

  // Feedback flash: a newly completed row pulses --o50 once.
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
      for (const s of Object.values(m.sources || {})) {
        try {
          if (s && typeof s.abort === 'function') s.abort();
        } catch {
          /* ignore */
        }
        if (s && s.status === 'loading') {
          s.status = 'error';
          s.error = { code: 'aborted', message: '' };
        }
        if (s) s.abort = null;
      }
    }
    for (const k of Array.from(timers.keys())) cancel(k);
  }

  // ---------- state hand-off (floating card <-> native side panel) ----------
  /** Plain-data snapshot of the analysis. Streaming modules are flagged so the receiver can resume them. */
  function exportState() {
    if (stage !== 'ready' || !isObj(tri.result)) return { v: 1, stage: 'idle', detection: det };
    const out = { v: 1, stage: 'ready', detection: det, kind, triage: tri.result, mods: {} };
    for (const id of MOD_IDS) {
      const m = mods[id];
      out.mods[id] = {
        status: m.status,
        open: !!m.open,
        result: m.status === 'done' ? m.result : null,
        meta: m.meta,
        usage: m.usage,
        latencyMs: m.latencyMs,
        error: m.status === 'error' ? m.error : null,
        sources: m.status === 'done' ? exportSources(m.sources) : {},
      };
    }
    return out;
  }

  /** Finished source lookups only (plain data); in-flight ones are dropped and can be re-run. */
  function exportSources(src) {
    const out = {};
    for (const [i, s] of Object.entries(isObj(src) ? src : {})) {
      if (s && s.status === 'done') out[i] = { status: 'done', items: Array.isArray(s.items) ? s.items : [], usage: s.usage || null, cached: !!s.cached };
    }
    return out;
  }

  /** Load a snapshot. resume=true re-runs modules that were still streaming when it was taken. */
  function importState(snap, { resume = false } = {}) {
    if (!isObj(snap) || snap.stage !== 'ready' || !isObj(snap.triage)) return;
    abortAll();
    tri = freshTriage();
    tri.result = snap.triage;
    triageSig = '';
    stage = 'ready';
    const toResume = [];
    for (const id of MOD_IDS) {
      const s = isObj(snap.mods) && isObj(snap.mods[id]) ? snap.mods[id] : null;
      resetMod(mods[id]);
      drawers[id].bodySig = null;
      if (!s) continue;
      const m = mods[id];
      if (s.status === 'done' && isObj(s.result)) {
        Object.assign(m, { status: 'done', open: !!s.open, result: s.result, meta: s.meta || null, usage: s.usage || null, latencyMs: Number.isFinite(s.latencyMs) ? s.latencyMs : null, sources: exportSources(s.sources) });
      } else if (s.status === 'error') {
        Object.assign(m, { status: 'error', open: !!s.open, error: s.error || { code: '', message: '' } });
      } else if (s.status === 'streaming' && resume) {
        toResume.push([id, !!s.open]);
      }
    }
    renderAll();
    for (const [id, open] of toResume) runModule(id, { user: false, open });
    if (mods.rhetoric.status === 'done') safe(highlightRhetoric);
    for (const id of MOD_IDS) if (mods[id].status === 'done') resolveQuotes(id);
  }

  function emitState() {
    if (!embedded || typeof onState !== 'function') return;
    try {
      onState(exportState());
    } catch {
      /* the hand-off is best-effort */
    }
  }

  /** Floating mode: come back from the native side panel with its latest state. */
  function restore(snap, { show = 'pill' } = {}) {
    if (!alive || embedded) return;
    native = false;
    cssDocked = false;
    dismissed = false;
    if (snap && snap.stage === 'ready') importState(snap, { resume: false });
    view = show === 'panel' ? 'panel' : 'pill';
    if (view === 'panel') {
      docked = false;
      flushPillShown();
    }
    renderAll();
  }

  function unmount() {
    if (!alive) return;
    abortAll();
    alive = false;
    page.clear();
    pagePush.remove();
    try {
      window.removeEventListener('resize', onResize);
    } catch {
      /* ignore */
    }
    try {
      if (globalThis.chrome?.storage?.onChanged?.removeListener) {
        chrome.storage.onChanged.removeListener(onStorageChanged);
      }
    } catch {
      /* ignore */
    }
    try {
      host.remove();
    } catch {
      /* ignore */
    }
  }

  function update(next) {
    if (!alive) return;
    abortAll();
    page.clear();
    if (typeof page.reset === 'function') page.reset();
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
    view = embedded ? 'panel' : 'pill';
    dismissed = false;
    if (!embedded && !native) host.setAttribute('style', HOST_STYLE);
    renderAll();
    notePillShown();
    emitState();
  }

  renderAll();
  notePillShown();
  if (initialState) importState(initialState, { resume: embedded });
  // Restore remembered view preferences; a late answer is harmless.
  if (!embedded) prefs.getSidebar().then((v) => {
    if (!alive || v === docked) return;
    docked = v;
    safe(renderView);
  });
  prefs.getDark().then((v) => {
    if (!alive || v === dark) return;
    dark = v;
    safe(renderTheme);
  });

  function toggle() {
    if (!alive || embedded) return;
    if (dismissed) {
      dismissed = false;
      // Re-open directly in-page (toolbar clicks via sendMessage cannot invoke chrome.sidePanel.open).
      if (docked) enterCssDock();
      else view = 'panel';
      renderAll();
      if (mods.rhetoric.status === 'done') safe(highlightRhetoric);
      keepFocus(true);
      return;
    }
    if (native) return;
    if (view === 'panel') {
      showPanel(false);
    } else if (docked) {
      enterCssDock();
    } else {
      showPanel(true);
    }
  }

  return {
    unmount,
    update,
    restore,
    dismiss,
    toggle,
    exportState,
    /** Internal handle to the closed shadow root (unreachable from host page JS; used by unit tests). */
    shadow,
    /** Floating mode: Chrome's side panel took over (e.g. opened from the toolbar). */
    hideForPanel: () => {
      if (!embedded && alive) enterNative();
    },
  };
}
