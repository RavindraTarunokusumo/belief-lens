# Belief Lens — Integration Contract

This is the fixed interface between the three parts of the codebase. Each part is owned by a separate branch/worktree. **Do not change anything in this file, `shared/`, or `config/` from a feature branch**. If something here is wrong, note it in your final report instead.

```
config/models.json      model tiers, routing, limits, budget  (owner: main)
shared/schemas.js       MODULES registry + JSON schemas        (owner: main)
server/                 OpenRouter proxy                        (owner: feat/server)
extension/              MV3 extension: manifest, SW, extraction (owner: feat/extension)
extension/src/ui/       Shadow-DOM overlay UI                   (owner: feat/ui)
scripts/build.mjs       esbuild build                           (owner: feat/extension)
dev/                    fixtures + chrome shim for browser QA   (fixtures: main; chrome-shim: feat/extension)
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
`[ANALYST PREAMBLE (constant)] + [SOURCE BLOCK]` where the source block contains metadata then the text.
For videos the text is rendered as lines `[t=SECONDS] caption text` (integer seconds). Module-specific instructions go in a **following** user message. With `caching.explicit`, the system message is sent as a content-part array with `cache_control: { type: "ephemeral" }` on the source part.

Framing rule (from the brief): prompts and UI copy describe *structure, framing, premises and omissions* — never true/false verdicts.

## 4. Routing

- `routing.phase === 1`: triage uses `routing.triage`, modules use `routing.modules[id]`. No escalation.
- `routing.phase === 2`: same, then if `id ∈ escalation.modules` and ANY of the `escalation.anyOf` thresholds is met by triage scores, use tier `escalation.to`. `meta.escalated = true`.
- Grounding: if `grounding.enabled` and `id ∈ grounding.modules`, add the OpenRouter server tool `tools: [{ type: "openrouter:web_search", parameters: { max_results, max_uses: 1 } }]`. `meta.grounded = true`.
- Every request: `usage: { include: true }`, `stream: true`, `response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }`, `max_tokens` from limits, `temperature`/`reasoning` from defaults.
- Budget: ledger persisted to `server/data/ledger.json`; refuse with `budget_exceeded` once `spentUsd >= budget.capUsd`. Add `usage.cost` from each completed upstream call.

## 5. Extension internals

### Content script ↔ service worker (port protocol)
Content script opens `chrome.runtime.connect({ name: 'belief-lens' })` **per request** and posts one message:
- `{ type: 'triage', source }`
- `{ type: 'module', module, source, triage }`
- `{ type: 'telemetry', event, module?, url }`  (fire-and-forget; SW disconnects after)
- `{ type: 'health' }` → SW posts `{ event: 'health', data: <health json> }`

SW posts back `{ event: 'meta'|'delta'|'done'|'error', data }` mirroring the SSE stream, then disconnects after a terminal event. If the content script disconnects first, the SW aborts the fetch.
SW reads `proxyUrl` from `chrome.storage.sync` (default `http://127.0.0.1:8787`). Options page edits it.

### `extension/src/sse-client.js` (feat/extension)
```js
export async function streamFromProxy({ proxyUrl, path, body, onEvent, signal })  // onEvent(name, data)
```
Used by both the service worker and `dev/chrome-shim.js`. Guarantees exactly one terminal event.

### `extension/src/client.js` (feat/extension) — what the UI receives
```js
export function createClient({ getSource }) => ({
  runTriage({ onMeta, onDelta, onDone, onError }) => abortFn,
  runModule(moduleId, triage, { onMeta, onDelta, onDone, onError }) => abortFn,
  telemetry(event, module?) => void,
  health() => Promise<health>,
})
```
`getSource()` is async and cached (extraction runs on first Analyze click, not at page load).

### `extension/src/ui/index.js` (feat/ui) — what content.js calls
```js
export function mountOverlay({ detection, client, sourceKind }) => { unmount(), update(detection) }
// detection: { kind: 'article'|'video', label: string /* e.g. "Article · 6 min read" | "Transcript ready" */ }
```
The UI owns: Shadow DOM host, dormant pill, Stage 1 header card (content type tag, TL;DR, hidden-score–driven
highlighting of `recommended_modules`), control bar ([Run All 5] + 5 toggle pills), five accordion drawers,
skeleton shimmers, streaming partial-JSON rendering, error states, and anchors:
- article anchors: find `anchor.quote` in page DOM text (whitespace/quote-normalized) and wrap matches in
  `<mark data-belief-lens>` (styles inline, outside the shadow root); clicking a citation scrolls to it.
  Rhetoric techniques are highlighted in the page automatically when that drawer completes.
- video anchors: clickable `mm:ss` chips that set `document.querySelector('video').currentTime = t`.

### Detection (feat/extension) — `extension/src/extract/detect.js`
```js
export function detect(doc = document, loc = location) => null | { kind, label }
```
Article: `isProbablyReaderable` + ≥ 250 words; label `Article · N min read` (230 wpm).
YouTube watch page (`/watch?v=`): label `Transcript ready` once caption tracks are found, else `null`.

### Extraction (feat/extension)
- `extension/src/extract/article.js` → `extractArticle(doc) => Source` via `@mozilla/readability` on a clone.
- `extension/src/extract/youtube.js` → `extractYouTube() => Promise<Source>`: caption tracks from
  `ytInitialPlayerResponse` (read via a MAIN-world script/bridge), fetched as `fmt=json3`; fallback: open and scrape
  the transcript panel (`ytd-transcript-segment-renderer`). Handles SPA navigation (`yt-navigate-finish`).

### Build (feat/extension) — `scripts/build.mjs`
esbuild → `dist/extension/` (load-unpacked dir): `manifest.json`, `background.js` (esm), `content.js` (iife),
`yt-main.js` (MAIN world, iife), `options.html/js`, `icons/*.png`. Also `dist/dev/chrome-shim.js` (iife).
Loaders: `.svg` → `text`, `.css` → `text`, `.woff2` → `binary` (the UI imports Phosphor SVGs from
`@phosphor-icons/core/assets/bold/<name>-bold.svg` and its stylesheet as strings; `ui/fonts.js` bundles the
DESIGN.md typefaces and registers them on `document.fonts` as private `BL …` families, since `@font-face`
is ignored inside a shadow root). Visual language: `DESIGN.md`.

### Dev harness (browser QA without loading the extension)
The server serves `dev/` at `/dev/*` and `dist/` at `/dist/*` when `server.serveDevPages` is true.
Fixture pages include `<script src="/dist/dev/chrome-shim.js"></script>` then `<script src="/dist/extension/content.js"></script>`.
The shim defines a minimal `globalThis.chrome` (`runtime.connect`, `storage.sync.get`) that talks to the
same-origin proxy using `streamFromProxy`.
