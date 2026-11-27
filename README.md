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
| `caching.explicit` | adds an OpenRouter `cache_control` breakpoint on the shared source prefix (measured: kicks in once the prefix is roughly 4k+ tokens — a 7.4k-token article re-read 100% from cache at ~80% lower cost; short articles fall below the provider minimum) |
| `grounding.*` | OpenRouter web-search plugin for selected modules (off by default; ~$0.014/search) |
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

## Telemetry

`GET /api/stats` on the proxy: per-module runs/opens (click-through), mean latency & time-to-first-token, total and per-page cost, cached prompt tokens.
