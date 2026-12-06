// Pure-ish DOM builders for each module's (possibly partial) result.
// Every renderer takes parsed data that may be incomplete/malformed and returns an
// Element, or null when nothing renderable exists yet (the drawer then shows a skeleton).
// Nothing here may throw out to the caller: renderModule() wraps everything.

import { icon } from './icons.js';
import { formatTime } from './anchors.js';
import { localPage } from './page.js';

// ---------- tiny DOM helper ----------

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const k of Object.keys(props)) {
      const v = props[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'style') el.setAttribute('style', v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (typeof c === 'string' || typeof c === 'number') el.appendChild(document.createTextNode(String(c)));
    else el.appendChild(c);
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

// ---------- labels ----------

const LABELS = {
  evidence: {
    direct_quote: 'Direct quote',
    document: 'Document',
    metric: 'Metric',
    attributed_report: 'Attributed report',
    observable_event: 'Observable event',
  },
  spin: {
    speculation: 'Speculation',
    value_judgment: 'Value judgment',
    prediction: 'Prediction',
    unattributed_claim: 'Unattributed claim',
    characterization: 'Characterization',
  },
  category: {
    ideological: 'Ideological',
    economic: 'Economic',
    geopolitical: 'Geopolitical',
    empirical: 'Empirical',
    moral: 'Moral',
    causal: 'Causal',
  },
  technique: {
    loaded_language: 'Loaded language',
    strawman: 'Strawman',
    false_equivalence: 'False equivalence',
    cherry_picking: 'Cherry-picking',
    appeal_to_fear: 'Appeal to fear',
    appeal_to_authority: 'Appeal to authority',
    ad_hominem: 'Ad hominem',
    whataboutism: 'Whataboutism',
    false_dilemma: 'False dilemma',
    hasty_generalization: 'Hasty generalization',
    euphemism: 'Euphemism',
    other: 'Other technique',
  },
};

export function techniqueLabel(v) {
  return LABELS.technique[v] || humanize(v);
}

function humanize(v) {
  const s = str(v).replace(/_/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

/** Known enum -> label. Unknown values (likely mid-stream fragments) are hidden until `done`. */
function enumLabel(group, v, done) {
  if (typeof v !== 'string' || !v) return '';
  if (LABELS[group][v]) return LABELS[group][v];
  return done ? humanize(v) : '';
}

// ---------- coercion helpers ----------

const str = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const list = (v) => (Array.isArray(v) ? v : []);
const objs = (v) => list(v).filter((x) => x && typeof x === 'object' && !Array.isArray(x));

// ---------- shared pieces ----------

/** Micro tag. cls: '' (warm: --o50 / --o900) or 'grey' (--sunk / --mute). */
function chip(text, cls = '') {
  if (!text) return null;
  return h('span', { class: `tag ${cls}`.trim(), text });
}

function label(text) {
  return h('div', { class: 'label', text });
}

function truncate(s, n) {
  return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
}

/**
 * Citation affordance for an anchor. Returns null until the module is done (partial quotes
 * are never shown), then:
 *  - video + t >= 0: mm:ss chip that seeks the player
 *  - article + quote found in the page: jump chip (scroll + flash)
 *  - otherwise: plain italic quote with no jump affordance
 */
function citation(anchor, ctx, { compact = false } = {}) {
  if (!ctx.done || !anchor || typeof anchor !== 'object') return null;
  const quote = str(anchor.quote);
  const t = typeof anchor.t === 'number' && Number.isFinite(anchor.t) ? anchor.t : -1;

  if (ctx.kind === 'video' && t >= 0) {
    return h(
      'div',
      { class: 'cite-row' },
      h(
        'button',
        {
          class: 'cite cite-time',
          type: 'button',
          style: `--accent:${ctx.accent}`,
          title: `Jump to ${formatTime(t)} in the video`,
          'aria-label': `Jump to ${formatTime(t)} in the video`,
          onclick: () => ctx.page.seek(t),
        },
        icon('clock'),
        h('span', { class: 'cite-t', text: formatTime(t) }),
      ),
      quote && !compact ? h('span', { class: 'quote-plain', text: `“${truncate(quote, 140)}”` }) : null,
    );
  }

  if (!quote) return null;
  const found = ctx.kind !== 'video' && ctx.locate(quote); // never walk a video page's DOM
  if (found) {
    return h(
      'div',
      { class: 'cite-row' },
      h(
        'button',
        {
          class: 'cite',
          type: 'button',
          style: `--accent:${ctx.accent}`,
          title: 'Show this passage in the page',
          onclick: () => ctx.page.mark(quote, { module: ctx.moduleId, label: ctx.moduleLabel }),
        },
        icon('quotes'),
        h('span', { class: 'cite-q', text: compact ? 'Show in page' : truncate(quote, 90) }),
      ),
    );
  }
  if (compact) return null; // the quote text is already shown by the caller
  return h('div', { class: 'cite-row' }, h('span', { class: 'quote-plain', text: `“${truncate(quote, 140)}”` }));
}

const sameText = (a, b) => {
  const n = (s) => str(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return n(a) !== '' && n(a) === n(b);
};

function group(title, note, children, accent) {
  return h(
    'section',
    { class: 'group', style: accent ? `--accent:${accent}` : null },
    h('div', { class: 'group-head' }, h('h4', { class: 'group-title', text: title }), note ? h('span', { class: 'group-note', text: note }) : null),
    children,
  );
}

const emptyNote = (text) => h('p', { class: 'empty', text });

// ---------- "Find sources" (Fact vs. Spin → Verifiable claims) ----------

export const SOURCES_MAX_SHOWN = 3;
export const SOURCES_PRIVACY_NOTE =
  'Searches the web for places to check this claim. The claim text is sent to a search provider through OpenRouter (one search, about $0.02).';

const SOURCE_KIND_LABELS = { official: 'Official', dataset: 'Data', news: 'News', reference: 'Reference' };

/**
 * A source URL that is safe to render as a link: http(s), no embedded credentials. Returns
 * { href, domain } with the domain derived from the URL itself (never from server/model text),
 * so a misleading title cannot disguise where the link goes. Anything else returns null.
 */
export function safeSourceLink(raw) {
  if (typeof raw !== 'string') return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !u.hostname) return null;
  return { href: u.href, domain: u.hostname.toLowerCase().replace(/^www\./, '') };
}

function sourceChip(s) {
  const link = safeSourceLink(s && s.url);
  if (!link) return null;
  const title = truncate(str(s.title), 80);
  const published = /^\d{4}(-\d{2}){0,2}$/.test(str(s.published)) ? str(s.published) : '';
  const kind = SOURCE_KIND_LABELS[s.kind] || '';
  // Built with textContent + setAttribute only: nothing from the response is ever parsed as HTML.
  return h(
    'li',
    {},
    h(
      'a',
      {
        class: 'src',
        href: link.href,
        target: '_blank',
        rel: 'noopener noreferrer',
        referrerpolicy: 'no-referrer',
        title: `${title ? `${title} — ` : ''}${link.domain}`,
      },
      h('span', { class: 'src-top' }, h('span', { class: 'src-d', text: link.domain }), kind ? h('span', { class: 'src-k', text: kind }) : null, published ? h('span', { class: 'src-date', text: published }) : null, icon('arrow-up-right')),
      title ? h('span', { class: 'src-t', text: title }) : null,
    ),
  );
}

/** Sources block under one verifiable claim. Only shown once the module is done. */
function sourcesBlock(i, it, ctx) {
  const src = ctx.sources;
  if (!ctx.done || !src || !src.enabled) return null;
  const st = src.get(i);
  const find = (e) => {
    if (e && e.isTrusted === false) return;
    src.find(i, it);
  };
  if (!st) {
    return h(
      'div',
      { class: 'src-row' },
      h('button', { class: 'src-find', type: 'button', title: SOURCES_PRIVACY_NOTE, 'aria-label': `Find sources to check: ${truncate(str(it.statement), 80)}`, onclick: find }, icon('magnifying-glass'), h('span', { text: 'Find sources' })),
    );
  }
  const head = h('div', { class: 'src-label', text: 'Where to check this' });
  if (st.status === 'loading') {
    return h('div', { class: 'src-block', 'aria-busy': 'true', 'aria-label': 'Searching for sources' }, head, h('div', { class: 'src-skel' }, h('span', { class: 'shimmer' }), h('span', { class: 'shimmer' }), h('span', { class: 'shimmer' })));
  }
  if (st.status === 'error') {
    return h(
      'div',
      { class: 'src-block' },
      head,
      h('p', { class: 'src-none' }, h('span', { text: st.error && st.error.code === 'budget_exceeded' ? 'The budget cap is reached, so the search was not sent. ' : "Couldn't search right now. " }), h('button', { class: 'src-retry', type: 'button', title: SOURCES_PRIVACY_NOTE, onclick: find, text: 'Try again' })),
    );
  }
  const chips = list(st.items).map(sourceChip).filter(Boolean).slice(0, SOURCES_MAX_SHOWN);
  return h(
    'div',
    { class: 'src-block' },
    head,
    chips.length ? h('ul', { class: 'src-list' }, chips) : h('p', { class: 'src-none', text: 'No sources found.' }),
  );
}

// ---------- per-module renderers ----------

function renderCoreClaim(d, ctx) {
  const hook = str(d.original_hook);
  const claim = str(d.neutral_claim);
  const removed = list(d.removed_framing).map(str).filter(Boolean);
  if (!hook && !claim) return null;
  return h(
    'div',
    { class: 'cc' },
    hook
      ? [
          label('As presented'),
          h('p', { class: 'hook', text: hook }),
          // When the anchor is the hook itself, offer only a jump button instead of repeating it.
          citation(d.anchor, ctx, { compact: sameText(d.anchor?.quote, hook) }),
        ]
      : null,
    claim ? [label('Stated neutrally'), h('p', { class: 'claim', text: claim })] : null,
    removed.length
      ? [label('Framing removed'), h('div', { class: 'chips' }, removed.map((r) => chip(truncate(r, 48), 'grey')))]
      : null,
  );
}

function renderFactSpin(d, ctx) {
  const facts = objs(d.facts).filter((f) => str(f.statement));
  const spin = objs(d.spin).filter((f) => str(f.statement));
  const hasFacts = Array.isArray(d.facts);
  const hasSpin = Array.isArray(d.spin);
  if (!facts.length && !spin.length && !(ctx.done && (hasFacts || hasSpin))) return null;

  const item = (it, group, i) =>
    h(
      'div',
      { class: 'item' },
      h('p', { class: 'item-text', text: str(it.statement) }),
      group === 'facts' ? chip(enumLabel('evidence', it.evidence_type, ctx.done), 'grey') : chip(enumLabel('spin', it.spin_type, ctx.done)),
      citation(it.anchor, ctx),
      group === 'facts' ? sourcesBlock(i, it, ctx) : null,
    );

  return h(
    'div',
    { class: 'stack' },
    facts.length || hasFacts
      ? group(
          'Verifiable claims',
          'Checkable in principle — not checked here',
          facts.length ? facts.map((f, i) => item(f, 'facts', i)) : ctx.done ? emptyNote('No checkable claims were isolated.') : null,
          ctx.accent,
        )
      : null,
    spin.length || hasSpin
      ? group(
          'Commentary & speculation',
          'Interpretation, prediction, judgment',
          spin.length ? spin.map((f) => item(f, 'spin')) : ctx.done ? emptyNote('No commentary or speculation was isolated.') : null,
          ctx.accent,
        )
      : null,
  );
}

function renderAssumptions(d, ctx) {
  const thesis = str(d.thesis);
  const items = objs(d.assumptions).filter((a) => str(a.premise));
  if (!thesis && !items.length && !(ctx.done && Array.isArray(d.assumptions))) return null;
  return h(
    'div',
    { class: 'stack' },
    thesis ? h('div', {}, label('Central conclusion'), h('p', { class: 'claim thesis', text: thesis })) : null,
    items.length
      ? group(
          'Premises it leans on',
          'Unstated, but needed for the conclusion',
          items.map((a, i) =>
            h(
              'div',
              { class: 'card-sm' },
              h('span', { class: 'idx', 'aria-hidden': 'true', text: String(i + 1).padStart(2, '0') }),
              chip(enumLabel('category', a.category, ctx.done)),
              h('p', { class: 'item-text strong', text: str(a.premise) }),
              str(a.why_needed) ? h('p', { class: 'why' }, h('span', { class: 'why-k', text: 'Why it matters: ' }), str(a.why_needed)) : null,
              citation(a.anchor, ctx),
            ),
          ),
          ctx.accent,
        )
      : ctx.done
        ? emptyNote('No unstated premises were surfaced.')
        : null,
  );
}

function bullets(items) {
  return h('ul', { class: 'bullets' }, items);
}

function renderOmissions(d, ctx) {
  const ctxItems = objs(d.missing_context).filter((x) => str(x.point));
  const stake = objs(d.unmentioned_stakeholders).filter((x) => str(x.stakeholder));
  const counters = list(d.counterarguments).map(str).filter(Boolean);
  const any = ctxItems.length || stake.length || counters.length;
  if (!any && !(ctx.done && (d.missing_context || d.unmentioned_stakeholders || d.counterarguments))) return null;

  const section = (title, has, declared, body) =>
    has || declared ? group(title, null, has ? body : ctx.done ? emptyNote('Nothing flagged here.') : null, ctx.accent) : null;

  return h(
    'div',
    { class: 'stack' },
    section(
      'Missing context',
      ctxItems.length,
      Array.isArray(d.missing_context),
      bullets(
        ctxItems.map((x) =>
          h('li', {}, h('strong', { text: str(x.point) }), str(x.why_it_matters) ? h('span', { class: 'sub', text: ` — ${str(x.why_it_matters)}` }) : null),
        ),
      ),
    ),
    section(
      'Unheard stakeholders',
      stake.length,
      Array.isArray(d.unmentioned_stakeholders),
      bullets(
        stake.map((x) =>
          h('li', {}, h('strong', { text: str(x.stakeholder) }), str(x.perspective) ? h('span', { class: 'sub', text: ` — ${str(x.perspective)}` }) : null),
        ),
      ),
    ),
    section('Counter-arguments', counters.length, Array.isArray(d.counterarguments), bullets(counters.map((c) => h('li', { text: c })))),
  );
}

function renderRhetoric(d, ctx) {
  const tone = str(d.overall_tone);
  const items = objs(d.techniques).filter((t) => str(t.explanation) || LABELS.technique[t.technique]);
  if (!tone && !items.length && !(ctx.done && Array.isArray(d.techniques))) return null;
  return h(
    'div',
    { class: 'stack' },
    tone ? h('dl', { class: 'facts tone' }, h('dt', { text: 'Overall tone' }), h('dd', { text: tone })) : null,
    items.length
      ? group(
          'Techniques in use',
          ctx.kind === 'video' ? 'With timestamps' : ctx.done ? 'Highlighted in the page' : null,
          items.map((t) =>
            h(
              'div',
              { class: 'item' },
              chip(enumLabel('technique', t.technique, ctx.done)),
              str(t.explanation) ? h('p', { class: 'item-text', text: str(t.explanation) }) : null,
              citation(t.anchor, ctx),
            ),
          ),
          ctx.accent,
        )
      : ctx.done
        ? emptyNote('No distinct persuasion techniques were pinpointed.')
        : null,
  );
}

const RENDERERS = {
  core_claim: renderCoreClaim,
  fact_spin: renderFactSpin,
  assumptions: renderAssumptions,
  omissions: renderOmissions,
  rhetoric: renderRhetoric,
};

/**
 * Render a module result (partial or final).
 * ctx: { moduleLabel, accent, kind, done, page?, sources? } (page defaults to the local DOM)
 *   sources (fact_spin only): { enabled, get(i) => { status, items, error } | undefined, find(i, fact) }
 * Returns an Element, or null when there is nothing renderable yet.
 */
export function renderModule(moduleId, data, ctx) {
  try {
    const fn = RENDERERS[moduleId];
    if (!fn || !data || typeof data !== 'object') return null;
    const page = (ctx && ctx.page) || localPage();
    const full = {
      ...ctx,
      moduleId,
      page,
      // one lookup function per render pass (local: one DOM index; remote: pre-resolved quotes)
      locate: page.locator(),
    };
    const el = fn(data, full);
    return el || (ctx.done ? emptyNote('Nothing notable surfaced for this piece.') : null);
  } catch {
    return ctx && ctx.done ? emptyNote('This result could not be displayed.') : null;
  }
}

export const TECHNIQUE_LABELS = LABELS.technique;
