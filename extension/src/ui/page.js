// What the analysis UI does to the analysed page: find quotes, mark/scroll to them, seek the video,
// highlight a module's passages, clear highlights. The overlay works on the page DOM directly
// (localPage); the native side panel lives in its own document and forwards the same calls to the
// tab's content script (remotePage).
import { buildIndex, locateInIndex, ensureMarks, scrollToMarks, seekVideo, clearHighlights, forgetRegistry } from './anchors.js';

export function localPage(doc = globalThis.document) {
  return {
    /** Returns a sync quote -> found? function for one render pass (one DOM index per pass). */
    locator() {
      let index = null;
      return (quote) => {
        try {
          if (!index) index = buildIndex(doc.body);
          return !!locateInIndex(index, quote);
        } catch {
          return false;
        }
      };
    },
    locate(quotes) {
      const has = this.locator();
      return quotes.map((q) => has(q));
    },
    mark(quote, { module = '', label = '' } = {}) {
      const res = ensureMarks(doc.body, quote, { module, label });
      if (res) scrollToMarks(res.marks);
      return !!res;
    },
    seek(t) {
      seekVideo(t);
    },
    highlight(module, items) {
      clearHighlights(doc.body, module);
      forgetRegistry(module);
      for (const it of items || []) {
        if (it && typeof it.quote === 'string' && it.quote.trim()) ensureMarks(doc.body, it.quote.trim(), { module, label: it.label || '' });
      }
    },
    clear(module) {
      clearHighlights(doc.body, module);
      forgetRegistry(module);
    },
  };
}

/**
 * Proxy for a page in another document. request(op, args) -> Promise. Quote lookups must be sync
 * during rendering, so finished results are resolved ahead of time with prepare(quotes).
 */
export function remotePage(request) {
  const found = new Map();
  const fire = (op, args) => {
    Promise.resolve()
      .then(() => request(op, args))
      .catch(() => {});
  };
  return {
    locator() {
      return (quote) => found.get(quote) === true;
    },
    async prepare(quotes) {
      const need = [...new Set(quotes)].filter((q) => !found.has(q));
      if (!need.length) return false;
      try {
        const res = await request('locate', { quotes: need });
        need.forEach((q, i) => found.set(q, !!(Array.isArray(res) && res[i])));
        return true;
      } catch {
        return false;
      }
    },
    mark(quote, opts = {}) {
      fire('mark', { quote, module: opts.module || '', label: opts.label || '' });
    },
    seek(t) {
      fire('seek', { t });
    },
    highlight(module, items) {
      fire('highlight', { module, items });
    },
    clear(module) {
      fire('clear', { module });
    },
    reset() {
      found.clear();
    },
  };
}

/** Every anchor quote inside a module result (any depth). */
export function quotesIn(result) {
  const out = [];
  const walk = (v, depth) => {
    if (!v || typeof v !== 'object' || depth > 6) return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    if (v.anchor && typeof v.anchor === 'object' && typeof v.anchor.quote === 'string' && v.anchor.quote.trim()) out.push(v.anchor.quote.trim());
    for (const k of Object.keys(v)) if (k !== 'anchor') walk(v[k], depth + 1);
  };
  walk(result, 0);
  return out;
}
