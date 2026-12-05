// Shared contract: module registry + strict JSON schemas for every LLM call.
// Imported by the server (Node ESM) and bundled into the extension by esbuild.
// Do NOT change shapes without updating docs/CONTRACT.md.

/** Module IDs are stable names. Order here is the UI order. */
export const MODULES = [
  {
    id: 'core_claim',
    label: 'De-Hyped Core Claim',
    short: 'Core Claim',
    icon: 'target',
    accent: '#2F3437',
    blurb: 'Rewrites the headline or hook as one neutral sentence.',
  },
  {
    id: 'fact_spin',
    label: 'Fact vs. Spin Split',
    short: 'Fact vs. Spin',
    icon: 'scales',
    accent: '#FDBA74',
    blurb: 'Separates verifiable claims from speculation and value judgments.',
  },
  {
    id: 'assumptions',
    label: 'Assumption X-Ray',
    short: 'Assumptions',
    icon: 'eye',
    accent: '#8A3A06',
    blurb: 'Surfaces unstated premises the conclusion depends on.',
  },
  {
    id: 'omissions',
    label: 'Omission Radar',
    short: 'Omissions',
    icon: 'binoculars',
    accent: '#CFCBC3',
    blurb: 'Flags missing context, stakeholders and counter-arguments.',
  },
  {
    id: 'rhetoric',
    label: 'Rhetorical Pinpointing',
    short: 'Rhetoric',
    icon: 'megaphone',
    accent: '#F2711C',
    blurb: 'Tags loaded language and persuasion techniques in place.',
  },
];

export const MODULE_IDS = MODULES.map((m) => m.id);

export const CONTENT_TYPES = [
  'Breaking Wire',
  'News Report',
  'Analysis',
  'Opinion/Editorial',
  'Corporate PR',
  'Explainer',
  'Video Commentary',
  'Interview/Podcast',
  'Other',
];

/**
 * Anchor back into the source.
 *  quote: verbatim excerpt (<= 25 words) copied exactly from the source, or "" if none.
 *  t:     start time in whole seconds for video sources; -1 for articles / unknown.
 */
const ANCHOR = {
  type: 'object',
  additionalProperties: false,
  required: ['quote', 't'],
  properties: {
    quote: { type: 'string', description: 'Verbatim excerpt (max 25 words) copied exactly from the source text, or empty string.' },
    t: { type: 'integer', description: 'Video start time in seconds taken from the nearest [t=SECONDS] marker; -1 for articles.' },
  },
};

const str = (description) => ({ type: 'string', description });
const arr = (items, description) => ({ type: 'array', items, description });
const obj = (properties, description) => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
  ...(description ? { description } : {}),
});

/** Stage 1: visible fields first (streamed to the header card), hidden decision fields after. */
export const TRIAGE_SCHEMA = obj({
  content_type: { type: 'string', enum: CONTENT_TYPES },
  tldr: str('Neutral, de-sensationalized two-sentence summary of what happened or is being argued.'),
  rhetoric_density: { type: 'integer', description: '0-10: density of loaded/persuasive language.' },
  verifiable_claim_count: { type: 'integer', description: 'Approximate count of checkable factual claims in the provided text.' },
  ideological_framing: { type: 'integer', description: '0-10: degree to which the piece relies on ideological/worldview framing.' },
  recommended_modules: arr({ type: 'string', enum: MODULE_IDS }, '1-3 module ids most useful for this piece.'),
});

export const MODULE_SCHEMAS = {
  core_claim: obj({
    original_hook: str('The headline or opening hook as presented (verbatim if possible).'),
    neutral_claim: str('One neutral, declarative sentence stating the core claim.'),
    removed_framing: arr(str('A sensational word/phrase or framing device that was removed.'), 'Hype elements stripped out (0-5).'),
    anchor: ANCHOR,
  }),
  fact_spin: obj({
    facts: arr(
      obj({
        statement: str('A verifiable claim, restated neutrally.'),
        evidence_type: {
          type: 'string',
          enum: ['direct_quote', 'document', 'metric', 'attributed_report', 'observable_event'],
        },
        anchor: ANCHOR,
      }),
      'Checkable claims presented in the source (max 8).',
    ),
    spin: arr(
      obj({
        statement: str('A speculative, interpretive or evaluative claim, restated neutrally.'),
        spin_type: {
          type: 'string',
          enum: ['speculation', 'value_judgment', 'prediction', 'unattributed_claim', 'characterization'],
        },
        anchor: ANCHOR,
      }),
      'Commentary, speculation and value judgments (max 8).',
    ),
  }),
  assumptions: obj({
    thesis: str("The author's central conclusion in one sentence."),
    assumptions: arr(
      obj({
        premise: str('An unstated premise that must hold for the conclusion to follow.'),
        category: {
          type: 'string',
          enum: ['ideological', 'economic', 'geopolitical', 'empirical', 'moral', 'causal'],
        },
        why_needed: str('Why the conclusion depends on this premise.'),
        anchor: ANCHOR,
      }),
      'Hidden premises (max 6).',
    ),
  }),
  omissions: obj({
    missing_context: arr(
      obj({ point: str('Relevant context not mentioned.'), why_it_matters: str('How it could change a reader\'s interpretation.') }),
      'Missing historical or factual context (max 5).',
    ),
    unmentioned_stakeholders: arr(
      obj({ stakeholder: str('A party affected but not heard from.'), perspective: str('What they would plausibly emphasize.') }),
      'Stakeholders absent from the piece (max 4).',
    ),
    counterarguments: arr(str('A strong counter-argument the piece does not engage with.'), 'Strongest excluded counter-views (max 4).'),
  }),
  rhetoric: obj({
    overall_tone: str('One short phrase characterizing the overall rhetorical register.'),
    techniques: arr(
      obj({
        technique: {
          type: 'string',
          enum: [
            'loaded_language',
            'strawman',
            'false_equivalence',
            'cherry_picking',
            'appeal_to_fear',
            'appeal_to_authority',
            'ad_hominem',
            'whataboutism',
            'false_dilemma',
            'hasty_generalization',
            'euphemism',
            'other',
          ],
        },
        explanation: str('Why this passage uses the technique, in neutral terms.'),
        anchor: ANCHOR,
      }),
      'Persuasion techniques with exact source spans (max 10).',
    ),
  }),
};

/** Kinds of outside source a "Find sources" result can be labelled with. */
export const SOURCE_KINDS = ['official', 'dataset', 'news', 'reference', 'other'];

/**
 * "Find sources" (POST /api/sources): the model only ranks and labels web-search results. The proxy
 * keeps a URL only if it appeared in the search tool's url_citation annotations; titles and snippets
 * also come from those annotations, never from the model.
 */
export const SOURCES_SCHEMA = obj({
  sources: arr(
    obj({
      url: str('URL copied exactly from one of the web search results. Never invent or edit a URL.'),
      kind: { type: 'string', enum: SOURCE_KINDS },
      published: str('Publication date as YYYY-MM-DD (or YYYY-MM / YYYY) if the search result shows it, else empty string.'),
    }),
    'Most useful search results for checking the claim, best first (max 5).',
  ),
});

/**
 * Response of POST /api/sources (built by the proxy, not by the model).
 *   { sources: [{ url, title, domain, kind, published, snippet }], usage, latencyMs, cached }
 */
export const SOURCES_RESPONSE_SCHEMA = obj({
  sources: arr(
    obj({
      url: str('http(s) URL taken from a search-result annotation.'),
      title: str('Title from the search result ("" if none).'),
      domain: str('Hostname of url without a leading "www.".'),
      kind: { type: 'string', enum: [...SOURCE_KINDS, ''] },
      published: str('YYYY[-MM[-DD]] or "".'),
      snippet: str('Short excerpt from the search result ("" if none).'),
    }),
    'At most sources.maxShown items (config/models.json).',
  ),
});

/** Schema lookup by call kind: 'triage', 'sources' or a module id. */
export function schemaFor(kind) {
  if (kind === 'triage') return TRIAGE_SCHEMA;
  if (kind === 'sources') return SOURCES_SCHEMA;
  const s = MODULE_SCHEMAS[kind];
  if (!s) throw new Error(`Unknown module: ${kind}`);
  return s;
}
