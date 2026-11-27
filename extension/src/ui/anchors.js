// Anchoring helpers: find a quote in the page DOM (across text-node boundaries),
// wrap it in <mark data-belief-lens>, scroll/flash it, clear it; plus video seeking.

export const HOST_ATTR = 'data-belief-lens-host';
export const MARK_ATTR = 'data-belief-lens';

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'TEMPLATE', 'IFRAME', 'SVG', 'HEAD']);
const TEXT = 3;
const ELEMENT = 1;

const QUOTE_MAP = {
  '‘': "'", '’': "'", '‚': "'", '‛': "'", '′': "'", 'ʼ': "'",
  '“': '"', '”': '"', '„': '"', '‟': '"', '″': '"', '«': '"', '»': '"',
  '‐': '-', '‑': '-', '‒': '-', '–': '-', '—': '-', '―': '-', '−': '-',
  '…': '...',
};
const IGNORED = /[\s ­​-‍⁠﻿]/;

/** Normalize one char into 0..n chars (whitespace/invisibles are dropped entirely). */
function normChar(ch) {
  if (IGNORED.test(ch)) return '';
  const m = QUOTE_MAP[ch];
  return (m || ch).toLowerCase();
}

/** Normalized "compact" form (no whitespace, unified quotes/dashes, lowercase). */
export function normalizeQuote(text) {
  let out = '';
  for (const ch of String(text || '')) out += normChar(ch);
  return out;
}

function isExcluded(el) {
  if (!el || el.nodeType !== ELEMENT) return false;
  if (el.hasAttribute && el.hasAttribute(HOST_ATTR)) return true;
  const tag = String(el.tagName || '').toUpperCase();
  if (SKIP_TAGS.has(tag)) return true;
  if (el.hasAttribute && el.hasAttribute('hidden')) return true;
  return false;
}

function collectTextNodes(root, out = []) {
  const kids = root.childNodes || [];
  for (let i = 0; i < kids.length; i++) {
    const n = kids[i];
    if (n.nodeType === TEXT) {
      if (n.nodeValue && n.nodeValue.length) out.push(n);
    } else if (n.nodeType === ELEMENT && !isExcluded(n)) {
      collectTextNodes(n, out);
    }
  }
  return out;
}

/**
 * Build a searchable index over the text nodes under root.
 * `text` is the compact normalized string; owner[i]/off[i] map char i back to
 * (text node index, offset within that node).
 */
export function buildIndex(root) {
  const nodes = collectTextNodes(root);
  let text = '';
  const owner = [];
  const off = [];
  nodes.forEach((node, ni) => {
    const v = node.nodeValue;
    let o = 0;
    for (const ch of v) {
      const n = normChar(ch);
      for (let k = 0; k < n.length; k++) {
        text += n[k];
        owner.push(ni);
        off.push(o);
      }
      o += ch.length;
    }
  });
  return { nodes, text, owner, off };
}

function matchAt(index, start, len) {
  const first = start;
  const last = start + len - 1;
  const segments = [];
  const n0 = index.owner[first];
  const n1 = index.owner[last];
  for (let ni = n0; ni <= n1; ni++) {
    const node = index.nodes[ni];
    const s = ni === n0 ? index.off[first] : 0;
    let e;
    if (ni === n1) {
      // include the whole code point at `last`
      const cp = node.nodeValue.codePointAt(index.off[last]);
      e = index.off[last] + (cp > 0xffff ? 2 : 1);
    } else {
      e = node.nodeValue.length;
    }
    if (e > s && node.nodeValue.slice(s, e).trim()) segments.push({ node, start: s, end: e });
  }
  return segments;
}

/** Locate (without modifying the DOM). Returns { segments, fuzzy } or null. */
export function locateInIndex(index, quote) {
  const q = normalizeQuote(quote);
  if (q.length < 3 || !index.text) return null;
  let at = index.text.indexOf(q);
  if (at >= 0) return { segments: matchAt(index, at, q.length), fuzzy: false };

  // Fuzzy fallback: longest run of >= 6 consecutive words that appears in the page.
  const words = String(quote).split(/\s+/).map(normalizeQuote).filter(Boolean);
  const MIN = 6;
  for (let len = words.length - 1; len >= MIN; len--) {
    for (let s = 0; s + len <= words.length; s++) {
      const win = words.slice(s, s + len).join('');
      at = index.text.indexOf(win);
      if (at >= 0) return { segments: matchAt(index, at, win.length), fuzzy: true };
    }
  }
  return null;
}

export function locateQuote(root, quote) {
  try {
    return locateInIndex(buildIndex(root), quote);
  } catch {
    return null;
  }
}

function hexToRgba(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return `rgba(79,91,213,${a})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function markStyle(color) {
  return [
    `background:${hexToRgba(color, 0.2)}`,
    `border-bottom:2px solid ${hexToRgba(color, 0.65)}`,
    'color:inherit',
    'border-radius:2px',
    'padding:0',
    'margin:0',
    'transition:background-color .3s ease',
  ].join(';');
}

/** Wrap each text-node fragment of a located match in its own <mark>. */
function wrapSegments(doc, segments, { module = '', color = '#4f5bd5', label = '' } = {}) {
  const marks = [];
  for (const { node, start, end } of segments) {
    const parent = node.parentNode;
    if (!parent) continue;
    const v = node.nodeValue;
    const before = v.slice(0, start);
    const mid = v.slice(start, end);
    const after = v.slice(end);
    const mark = doc.createElement('mark');
    mark.setAttribute(MARK_ATTR, module || 'true');
    mark.setAttribute('style', markStyle(color));
    mark.dataset && (mark.dataset.beliefLensColor = color);
    if (label) mark.setAttribute('title', label);
    mark.appendChild(doc.createTextNode(mid));
    if (before) parent.insertBefore(doc.createTextNode(before), node);
    parent.insertBefore(mark, node);
    if (after) parent.insertBefore(doc.createTextNode(after), node);
    parent.removeChild(node);
    marks.push(mark);
  }
  return marks;
}

/**
 * Find `quote` under `root` and wrap it in <mark data-belief-lens="<module>">.
 * Returns { marks, fuzzy } or null when not found.
 * opts: { module, color, label }
 */
export function findQuote(root, quote, opts = {}) {
  try {
    if (!root || !quote) return null;
    const doc = root.ownerDocument || root;
    const hit = locateInIndex(buildIndex(root), quote);
    if (!hit || !hit.segments.length) return null;
    const marks = wrapSegments(doc, hit.segments, opts);
    return marks.length ? { marks, fuzzy: hit.fuzzy } : null;
  } catch {
    return null;
  }
}

/** Remove every highlight mark (optionally only one module's), restoring the original text nodes. */
export function clearHighlights(root, module) {
  try {
    const base = root || (typeof document !== 'undefined' ? document : null);
    if (!base) return;
    const sel = module ? `mark[${MARK_ATTR}="${module}"]` : `mark[${MARK_ATTR}]`;
    const marks = Array.from(base.querySelectorAll(sel));
    const parents = new Set();
    for (const m of marks.reverse()) {
      const parent = m.parentNode;
      if (!parent) continue;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
      parents.add(parent);
    }
    parents.forEach((p) => p.normalize && p.normalize());
  } catch {
    /* never throw */
  }
}

// ---- Registry: module+quote -> marks, so citation chips can reuse highlights ----

const registry = new Map();
const keyOf = (module, quote) => `${module}\u0000${normalizeQuote(quote)}`;

function connected(marks) {
  return marks.length > 0 && marks.every((m) => m.isConnected !== false && m.parentNode);
}

/** Get existing marks for this module+quote or create them. */
export function ensureMarks(root, quote, opts = {}) {
  const key = keyOf(opts.module || '', quote);
  const cached = registry.get(key);
  if (cached && connected(cached.marks)) return cached;
  const res = findQuote(root, quote, opts);
  if (res) registry.set(key, res);
  else registry.delete(key);
  return res;
}

export function forgetRegistry(module) {
  for (const k of Array.from(registry.keys())) {
    if (!module || k.startsWith(`${module}\u0000`)) registry.delete(k);
  }
}

function prefersReducedMotion() {
  try {
    return !!(globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

/** Scroll the match into view (smooth) and flash it briefly. */
export function scrollToMarks(marks) {
  try {
    if (!marks || !marks.length) return;
    const first = marks[0];
    if (first.scrollIntoView) {
      first.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
    }
    for (const m of marks) {
      const color = (m.dataset && m.dataset.beliefLensColor) || '#4f5bd5';
      const base = markStyle(color);
      m.setAttribute('style', `${base};background:${hexToRgba(color, 0.55)};box-shadow:0 0 0 3px ${hexToRgba(color, 0.3)}`);
      setTimeout(() => {
        try {
          m.setAttribute('style', base);
        } catch {
          /* detached */
        }
      }, 1400);
    }
  } catch {
    /* never throw */
  }
}

// ---- Video ----

export function formatTime(t) {
  const s = Math.max(0, Math.floor(Number(t) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

export function seekVideo(t, doc = typeof document !== 'undefined' ? document : null) {
  try {
    const video = doc && doc.querySelector('video');
    if (!video) return false;
    video.currentTime = Number(t) || 0;
    const p = video.play && video.play();
    if (p && p.catch) p.catch(() => {});
    return true;
  } catch {
    return false;
  }
}
