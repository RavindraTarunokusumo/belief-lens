# Belief Lens — Interface Contract

The interfaces between the parts of the codebase: the local proxy, the extension's service worker and content script, the side panel, and the UI. Change these together. `shared/` and `config/` are shared by every part.

```
config/models.json      model tiers, routing, limits, budget
shared/schemas.js       MODULES registry + JSON schemas
server/                 OpenRouter proxy
extension/              MV3 extension: manifest, service worker, content script, extraction, side panel
extension/src/ui/       Shadow-DOM UI (floating overlay and side panel)
scripts/build.mjs       esbuild build
dev/                    fixtures, chrome shim, canned-stream UI preview
test/                   node:test tests (test/server/*, test/extension/*, test/ui/*)
```

Module IDs (always use names, never numbers): `core_claim`, `fact_spin`, `assumptions`, `omissions`, `rhetoric`.

Model IDs appear **only** in `config/models.json`. Code refers to tiers (`"low"`, `"high"`).

---

## 1. Source object (extension → server)

```ts
type Source = {
  kind: 'article' | 'video';
  url: string;
  title: string;
  siteName: string;        // '' if unknown
  byline: string;          // '' if unknown
  publishedTime: string;   // ISO or '' if unknown
  lang: string;            // e.g. 'en' or ''
  text: string;            // article: clean body text (paragraphs separated by \n\n). video: '' (use segments)
  segments: { t: number; text: string }[];  // video captions, t = start seconds (float ok). article: []
  durationSec: number;     // video length, 0 for articles
  wordCount: number;
};
```

## 2. Proxy HTTP API (server, default `http://127.0.0.1:8787`)

All POST bodies are JSON and **must** be sent with `Content-Type: application/json`.

### Request guard (security)
- Server binds to `config.server.host` (127.0.0.1).
- Reject (403) any request whose `Origin` header is present and is not either
  (a) `chrome-extension://<id>` (any id if `config.server.allowedExtensionIds` is empty, else only listed ids), or
  (b) the server's own origin (`http://127.0.0.1:<port>` / `http://localhost:<port>`) — used by the dev harness.
- Reject POSTs without `Content-Type: application/json` (415). This forces a CORS preflight for browser callers.
- CORS response headers only echo allowed origins. Handle `OPTIONS` preflight.
- The OpenRouter key is read from `.env` / `process.env.OPENROUTER_API_KEY` at startup and is **never** logged, returned, or included in error messages. Upstream error bodies are summarized, not forwarded verbatim.
- Body size limit: 2 MB (413).

### `GET /api/health`
```json
{ "ok": true, "phase": 2, "tiers": { "low": "<model id>", "high": "<model id>" },
  "budget": { "spentUsd": 0.0123, "capUsd": 4.0 }, "hasKey": true }
```

### `POST /api/triage` → `text/event-stream`
Body: `{ "source": Source }`. Server truncates to `limits.triageMaxChars` (metadata + opening text / first segments only).

### `POST /api/module` → `text/event-stream`
Body: `{ "module": ModuleId, "source": Source, "triage"?: TriageResult }`.
Server truncates to `limits.moduleMaxChars`. Tier chosen by routing (see §4). Server looks up its own cached triage scores for this source (keyed by sha256 of url+text/segments) and falls back to `body.triage`.

### `POST /api/telemetry`
Body: `{ "event": "pill_shown"|"analyze"|"module_run"|"module_open"|"run_all", "module"?: ModuleId, "url": string }`.
Server stores a hash of the URL, never the raw URL. Returns `{ "ok": true }`.

### `POST /api/sources` → `application/json`
"Find sources" for one verifiable claim (Fact vs. Spin). Pointers for checking, never a verdict.
Body: `{ "claim": string (≤ 600 chars), "context"?: string (anchor quote, cut to 400), "source": { "url", "title"?, "siteName"? } }`. The page text is never sent.

- One call on `sources.tier` with `tools: [{ type: "openrouter:web_search", parameters: { engine: sources.engine /* default "exa" */, max_results: sources.maxResults, max_uses: 1 } }]` and the strict schema `sources` (`SOURCES_SCHEMA`: the model only ranks and labels results: `{ sources: [{ url, kind, published }] }`). Pinning an OpenRouter server search engine (such as `"exa"`) is required so OpenRouter emits `url_citation` annotations with real publisher URLs.
- **URLs come only from the search tool's `url_citation` annotations** in the upstream stream. A model-written URL that matches no annotation is dropped; titles and snippets come from the annotations. If the model's JSON is unusable, the annotations are used in search order.
- Filtering: http(s) only, no credentials; drops the analysed URL, any page on the analysed site, results whose title contains the analysed title (syndicated copies); one result per domain; at most `sources.maxShown`.
- Cached in memory per sha256(claim + context + source.url) (`sources.cacheSize`, LRU). Cache hits cost nothing and make no upstream call.
- Spend goes to the budget ledger; telemetry records it as kind `sources` (`GET /api/stats` → `sources`).

| status | body |
|---|---|
| 200 | `{ "sources": [{ "url", "title", "domain", "kind": "official"\|"dataset"\|"news"\|"reference"\|"other"\|"", "published": "YYYY[-MM[-DD]]"\|"", "snippet" }], "usage": Usage, "latencyMs", "cached": boolean }` (`SOURCES_RESPONSE_SCHEMA`; an empty list means "no sources found") |
| 400 | `{ "error": { "code": "bad_request", … } }` |
| 503 | `{ "error": { "code": "disabled"\|"no_key", … } }` (`disabled` = `sources.enabled` is false) |
| 429 | `{ "error": { "code": "budget_exceeded", … } }` (no request sent) |
| 502 | `{ "error": { "code": "upstream_error", … } }` (failures are not cached) |

`GET /api/health` also reports `"sources": boolean` (`sources.enabled`).

### `GET /api/stats`
Aggregates: per-module run count, open count (click-through), mean latency/ttft, total + per-page cost, cache-hit tokens.

### SSE event stream (both streaming endpoints)
Each event is `event: <name>\ndata: <json>\n\n`:

| event   | data | notes |
|---------|------|-------|
| `meta`  | `{ "kind": "triage"\|ModuleId, "tier": "low"\|"high", "escalated": boolean, "grounded": boolean }` | first event. Also includes `"model"` (model ids are not secret) |
| `delta` | `{ "text": string }` | raw JSON text chunk as produced by the model |
| `done`  | `{ "result": object, "usage": { "promptTokens", "completionTokens", "cachedTokens", "costUsd" }, "latencyMs", "ttftMs" }` | `result` is the parsed, schema-shaped object |
| `error` | `{ "code": "budget_exceeded"\|"upstream_error"\|"bad_request"\|"parse_error"\|"no_key"\|"aborted", "message": string }` | terminal |

Exactly one terminal event (`done` or `error`) per stream. Server aborts the upstream request if the client disconnects.

## 3. Prompt layout (prefix caching)

Every module call for the same source sends a **byte-identical** first system message:
`[ANALYST PREAMBLE (constant)] + [SOURCE BLOCK]` where the source block contains masthead-blinded metadata (omitting `siteName` and `url` to prevent publisher-reputation bias) then the text.
For videos the text is rendered as lines `[t=SECONDS] caption text` (integer seconds). Module-specific instructions go in a **following** user message. With `caching.explicit`, the system message is sent as a content-part array with `cache_control: { type: "ephemeral" }` on the source part.

Framing rule: prompts and UI copy describe *structure, framing, premises and omissions* — never true/false verdicts.

## 4. Routing

- `routing.phase === 1`: triage uses `routing.triage`, modules use `routing.modules[id]`. No escalation.
- `routing.phase === 2`: same, then if `id ∈ escalation.modules` and ANY of the `escalation.anyOf` thresholds is met by triage scores, use tier `escalation.to`. `meta.escalated = true`.
- Grounding: if `grounding.enabled` and `id ∈ grounding.modules`, add the OpenRouter server tool `tools: [{ type: "openrouter:web_search", parameters: { max_results, max_uses: 1 } }]`. `meta.grounded = true`.
- Every request: `usage: { include: true }`, `stream: true`, `response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }`, `max_tokens` from limits (optionally overridden by `tiers.<tier>.maxTokens`), `temperature` from defaults, and `reasoning` from defaults (optionally overridden by `tiers.<tier>.reasoning`).
- Budget: ledger persisted to `server/data/ledger.json`; refuse with `budget_exceeded` once `spentUsd >= budget.capUsd`. Add `usage.cost` from each completed upstream call.

## 5. Extension internals

### Content script ↔ service worker (port protocol)
Content script opens `chrome.runtime.connect({ name: 'belief-lens' })` **per request** and posts one message:
- `{ type: 'triage', source }`
- `{ type: 'module', module, source, triage }`
- `{ type: 'telemetry', event, module?, url }`  (fire-and-forget; SW disconnects after)
- `{ type: 'health' }` → SW posts `{ event: 'health', data: <health json> }`
- `{ type: 'sources', claim, context?, source: { url, title, siteName } }` → `POST /api/sources`; SW posts exactly one `{ event: 'done', data: <200 body> }` or `{ event: 'error', data: { code, message } }` (code taken from the proxy's error body)

SW posts back `{ event: 'meta'|'delta'|'done'|'error', data }` mirroring the SSE stream, then disconnects after a terminal event. If the content script disconnects first, the SW aborts the fetch.
SW reads `proxyUrl` from `chrome.storage.sync` (default `http://127.0.0.1:8787`). Options page edits it.

### `extension/src/sse-client.js`
```js
export async function streamFromProxy({ proxyUrl, path, body, onEvent, signal })  // onEvent(name, data)
```
Used by both the service worker and `dev/chrome-shim.js`. Guarantees exactly one terminal event.

### `extension/src/client.js` — what the UI receives
```js
export function createClient({ getSource }) => ({
  runTriage({ onMeta, onDelta, onDone, onError }) => abortFn,
  runModule(moduleId, triage, { onMeta, onDelta, onDone, onError }) => abortFn,
  findSources({ claim, context }, { onDone, onError }) => abortFn,   // onDone({ sources, usage, cached })
  telemetry(event, module?) => void,
  health() => Promise<health>,
})
```
`getSource()` is async and cached (extraction runs on first Analyze click, not at page load).

**Find sources UI** (Fact vs. Spin → Verifiable claims, once the module is done; hidden if the client has no `findSources`): a "Find sources" action per claim (tooltip states that the claim goes to a search provider via OpenRouter) → shimmer → "Where to check this" with up to 3 chips (domain derived from the URL by the UI, kind, date, title as text) opening in a new tab with `rel="noopener noreferrer"`, or "No sources found". The UI renders only `http(s)` URLs without credentials from the `sources` reply, via `setAttribute('href')` + `textContent`, never HTML, and never linkifies URLs inside model text. Search cost appears as a "Sources" row in the module's usage facts.

### `extension/src/ui/index.js` — what content.js calls
```js
export function mountOverlay({ detection, client, sourceKind }) => { unmount(), update(detection) }
// detection: { kind: 'article'|'video', label: string /* e.g. "Article · 6 min read" | "Transcript ready" */ }
```
The UI owns: Shadow DOM host (floating card; the sidebar button opens Chrome's native side panel, see §6, falling back to an in-page sidebar that pushes the page via `html[data-belief-lens-push]` → `margin-right: 440px; position: relative`; preference in `chrome.storage.sync` key `beliefLensSidebar`), dormant pill, Stage 1 header card (content type tag, TL;DR, hidden-score–driven
highlighting of `recommended_modules`), control bar ([Run All 5] + progress), five module rows (icon, label, description, Run cue) that double as accordion drawers,
skeleton shimmers, streaming partial-JSON rendering, error states, and anchors:
- article anchors: find `anchor.quote` in page DOM text (whitespace/quote-normalized) and wrap matches in
  `<mark data-belief-lens>` (styles inline, outside the shadow root); clicking a citation scrolls to it.
  Rhetoric techniques are highlighted in the page automatically when that drawer completes.
- video anchors: clickable `mm:ss` chips that set `document.querySelector('video').currentTime = t`.

### Detection — `extension/src/extract/detect.js`
```js
export function detect(doc = document, loc = location) => null | { kind, label }
```
Article: `isProbablyReaderable` + ≥ 250 words; label `Article · N min read` (230 wpm).
YouTube watch page (`/watch?v=`): label `Transcript ready` once caption tracks are found, else `null`.

### Extraction
- `extension/src/extract/article.js` → `extractArticle(doc) => Source` via `@mozilla/readability` on a clone.
- `extension/src/extract/youtube.js` → `extractYouTube() => Promise<Source>`: caption tracks from
  `ytInitialPlayerResponse` (read via a MAIN-world script/bridge), fetched as `fmt=json3`; fallback: open and scrape
  the transcript panel (`ytd-transcript-segment-renderer`). Handles SPA navigation (`yt-navigate-finish`).

### Build — `scripts/build.mjs`
esbuild → `dist/extension/` (load-unpacked dir): `manifest.json`, `background.js` (esm), `content.js` (iife),
`yt-main.js` (MAIN world, iife), `options.html/js`, `icons/*.png`. Also `dist/dev/chrome-shim.js` (iife).
Loaders: `.svg` → `text`, `.css` → `text`, `.woff2` → `binary` (the UI imports Phosphor SVGs from
`@phosphor-icons/core/assets/bold/<name>-bold.svg` and its stylesheet as strings; `ui/fonts.js` bundles the
UI typefaces (Inter, Newsreader, JetBrains Mono) and registers them on `document.fonts` as private `BL …` families, since `@font-face`
is ignored inside a shadow root). Design tokens: top of `extension/src/ui/styles.css`.

### Dev harness (browser QA without loading the extension)
The server serves `dev/` at `/dev/*` and `dist/` at `/dist/*` when `server.serveDevPages` is true.
Fixture pages include `<script src="/dist/dev/chrome-shim.js"></script>` then `<script src="/dist/extension/content.js"></script>`.
The shim defines a minimal `globalThis.chrome` (`runtime.connect`, `storage.sync.get`) that talks to the
same-origin proxy using `streamFromProxy`.

## 6. Native side panel

- **Open:** content script → `chrome.runtime.sendMessage({ type: 'openSidePanel' })` from the dock click (the user gesture). The SW calls `sidePanel.setOptions({ tabId, path: 'sidepanel.html?tab=<id>', enabled: true })` (not awaited), then `sidePanel.open({ tabId })` and replies `{ ok }`.
- **Success test:** the overlay hides only after the panel connects and says hello, within 4s. Otherwise it uses the in-page sidebar.
- **Port:** the panel → `chrome.tabs.connect(tabId, { name: 'belief-lens-panel', frameId: 0 })`. Requests are `{ id, op, args }` → `{ id, ok, result | error }`:

| op | args | result |
|---|---|---|
| `hello` | — | `{ detection, snapshot, url }` (snapshot = hand-off from the overlay) |
| `getSource` | — | `Source` (§1), extracted and cached in the tab |
| `locate` | `{ quotes: string[] }` | `boolean[]` (found in page DOM) |
| `mark` | `{ quote, module, label }` | marks + scrolls to the passage |
| `seek` | `{ t }` | seeks the page's `<video>` |
| `highlight` | `{ module, items: [{ quote, label }] }` | replaces that module's marks |
| `clear` | `{ module? }` | removes marks |
| `state` | `{ snapshot }` | panel's last settled state (restored if the panel closes) |
| `leave` | `{ show: 'pill'\|'panel'\|'none', snapshot }` | what the tab shows when the panel closes |

- **Tab → panel events:** `{ event: 'pageChanged', detection, url }` (SPA navigation; `detection: null` = nothing to analyse) and `{ event: 'superseded' }` (another panel took the tab; do not reconnect). After a full navigation the panel reconnects to the new content script.
- **Snapshot:** `{ v: 1, stage: 'idle'|'ready', detection, kind, triage, mods: { [id]: { status, open, result, meta, usage, latencyMs, error, sources } } }`. `sources` = finished "Find sources" lookups keyed by fact index: `{ [i]: { status: 'done', items, usage, cached } }` (in-flight lookups are dropped). `streaming` modules resume in the panel; when returning to the overlay they come back `idle`.
