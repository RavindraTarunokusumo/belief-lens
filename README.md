# Belief Lens

On-demand media & framing analysis for articles and YouTube videos — a Manifest V3 browser extension backed by a small local OpenRouter proxy.

Rather than acting as a "truth arbiter", Belief Lens deconstructs *how* a piece is built: it strips clickbait framing, separates verifiable claims from commentary, surfaces unstated premises, flags omitted context, and pinpoints rhetorical techniques — only when you ask.

```
┌───────────── browser ─────────────┐        ┌──────── local proxy ────────┐        ┌────────────┐
│ content.js  (detect + extract +   │  port  │ server/  127.0.0.1:8787      │ HTTPS  │ OpenRouter │
│   Shadow-DOM overlay UI)          │ ─────▶ │  origin guard · budget cap   │ ─────▶ │  (Gemini)  │
│ background.js (SSE relay)         │ ◀───── │  routing · prompts · SSE     │ ◀───── │            │
└───────────────────────────────────┘  SSE   └──────────────────────────────┘ stream └────────────┘
```

The OpenRouter key lives **only** in the proxy (`.env`); the extension never sees it.

## Quick start

```powershell
npm install
copy .env.example .env   # then put your OPENROUTER_API_KEY in .env
npm run dev              # builds dist/ and starts the proxy on http://127.0.0.1:8787
```

Load the extension: `chrome://extensions` → enable *Developer mode* → **Load unpacked** → select `dist/extension`.

Dev harness (no extension install needed): open <http://127.0.0.1:8787/dev/> — fixture articles load the content script with a `chrome.*` shim that talks to the same proxy. `/dev/ui-preview/` replays canned streams with zero API calls.

## How it works

| Stage | What happens | Cost |
|---|---|---|
| **0 · Dormant pill** | Local heuristics (Readability / YouTube caption tracks) show a corner pill, e.g. *Article · 6 min read* | none |
| **1 · Triage** | *Analyze Page* sends metadata + the opening text → content-type tag, neutral two-sentence TL;DR, hidden decision scores | 1 low-tier call |
| **2 · Modules** | *Run All 5* fires five **parallel** streaming calls; or toggle modules individually | 1 call per module |

Modules: **De-Hyped Core Claim**, **Fact vs. Spin Split**, **Assumption X-Ray**, **Omission Radar**, **Rhetorical Pinpointing** (in-page highlights for articles, timestamp chips for videos).

## Design

The overlay and options page follow [`DESIGN.md`](DESIGN.md):
- **Surfaces and ink:** warm paper surfaces, 1px hairlines and charcoal ink.
- **Colour:** one Signal Orange family carries attention, live state, progress and in-page highlights. Modules are told apart by 8×8 swatches in the tonal categorical palette, not a rainbow.
- **Type:** Instrument Serif for titles and the TL;DR, Geist for UI and prose, JetBrains Mono for numbers and timestamps.

The fonts are bundled latin subsets, registered on `document.fonts` under private `BL …` names. Chrome ignores `@font-face` inside a shadow root, and the private names mean the overlay never touches a host page's own fonts. Their SIL OFL licenses ship in `dist/extension/licenses/`.

The panel is light-only, because DESIGN.md defines no dark palette. *Run All* opens only the first analysis it starts; the others stream as collapsed rows with live status and a progress count.

## Configuration — `config/models.json`

The only place model IDs live.

| Key | Purpose |
|---|---|
| `tiers.high.model` | `google/gemini-4-carbon` — reasoning tier |
| `tiers.low.model` | `google/gemini-3.8-flash` — fast tier |
| `routing.phase` | `1` = uniform pilot (no escalation) · `2` = decision routing |
| `routing.triage`, `routing.modules.*` | base tier per call |
| `routing.escalation` | modules escalated to `to` when ANY Stage 1 score threshold is met |
| `limits.*` | char limits for triage/module input, `max_tokens` |
| `caching.explicit` | adds an OpenRouter `cache_control` breakpoint on the shared source prefix (measured: a 3.3k-token low-tier prompt never cached; a 7.8k-token source read 7.3k tokens from cache through the streaming proxy at ~75% lower cost — so it pays off on long articles and transcripts, not short ones) |
| `grounding.*` | OpenRouter `openrouter:web_search` server tool for selected modules, max one search per call (off by default; measured ~$0.014/search on top of tokens) |
| `budget.capUsd` | hard local spend cap; requests are refused once reached |
| `server.*` | bind host/port, optional extension-ID allowlist, dev page serving |

Restart the proxy after editing.

## Security model

- Key read from `.env` / `OPENROUTER_API_KEY` at proxy start; never logged, returned, or sent to the extension.
- Proxy binds to `127.0.0.1`, rejects requests from any web origin other than `chrome-extension://…` (optionally pinned IDs) and its own dev origin, and requires `Content-Type: application/json` — so random websites can't spend your budget through the local proxy.
- Upstream error bodies are summarized and key-redacted.
- Telemetry stores URL hashes, never raw URLs.

See [`docs/CONTRACT.md`](docs/CONTRACT.md) for the full interface between the proxy, the service worker, and the UI.

## Scripts

| Command | |
|---|---|
| `npm run build` | bundle extension → `dist/extension`, dev harness → `dist/dev` |
| `npm start` | start proxy |
| `npm run dev` | build + start |
| `npm test` | unit tests (server, extension, UI) — no network |
| `node scripts/e2e-extension.mjs` | load the real unpacked extension in Playwright Chromium against the running proxy |

## Known limitations

- **Latency:** time-to-first-token on the low tier is ~3.5–5 s (reasoning is mandatory on these models and `effort: minimal` made no difference), so Stage 1 is slower than the brief's ~1 s target. Long modules stream for 8–20 s.
- **Caching** helps repeat/individual module runs on long sources. A cold *Run All* fires five calls at once, so none of them can reuse a warm prefix, and short articles are below the provider's cache minimum.
- **Budget ledger** counts `usage.cost` from completed calls. A call aborted mid-stream (tab closed) reports no usage, so the local ledger can undercount; the OpenRouter key limit is the backstop. Parallel calls can overshoot the cap by one round.
- **YouTube** caption endpoints (`fmt=json3`) now return empty bodies without a PO token, so transcripts come from the on-page transcript panel (`transcript-segment-view-model`). This depends on YouTube's current markup.
- **Grounding** uses OpenRouter's server tool; citations are not yet surfaced in the UI.

## Verification

- `npm test` — 113 unit/integration tests (server against a mock upstream, extension extraction/relay, UI with linkedom). No network.
- `node scripts/e2e-extension.mjs [--live] [--all] [--youtube]` — loads the **real unpacked MV3 extension** in Playwright Chromium: service worker, dormant pill, zero requests before a click, triage, Run All with in-page highlights, and on YouTube transcript extraction, timestamp chips that seek the video, and SPA navigation reset.

## Telemetry

`GET /api/stats` on the proxy: per-module runs/opens (click-through), mean latency & time-to-first-token, total and per-page cost, cached prompt tokens.
