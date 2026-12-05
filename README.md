# Belief Lens

[![Version](https://img.shields.io/github/package-json/v/RavindraTarunokusumo/belief-lens?label=version&color=F2711C)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-111111.svg)](LICENSE)
[![Chrome 116+](https://img.shields.io/badge/Chrome-116%2B-2F3437.svg)](#quick-start)

**On-demand framing analysis for news articles and YouTube videos.** Belief Lens is a Chrome (Manifest V3) extension backed by a small local proxy to [OpenRouter](https://openrouter.ai).

Belief Lens is not a fact-checker or a "truth arbiter". It shows *how* a piece is built:
- It rewrites the hook as one neutral sentence.
- It separates checkable claims from commentary.
- It surfaces the unstated premises a conclusion rests on.
- It flags missing context and voices.
- It pinpoints rhetorical techniques in the page itself.

Nothing is sent anywhere until you ask.

<p align="center">
  <img src="docs/images/overlay.png" width="300" alt="Belief Lens overlay: neutral TL;DR, Run All, and the five analysis rows">
  &nbsp;
  <img src="docs/images/running.png" width="300" alt="Five analyses streaming in parallel">
  &nbsp;
  <img src="docs/images/side-panel.png" width="250" alt="The analysis in Chrome's side panel">
</p>

## What it does

| Step | What you see | Cost |
|---|---|---|
| **Detect** | On a substantive article or a YouTube video with captions, a small pill appears in the corner: *Article · 6 min read* or *Transcript ready*. | Free and local. No network request. |
| **Analyze page** | A content-type tag (News Report, Opinion/Editorial, …) and a neutral two-sentence TL;DR. | One fast-model call. |
| **Run analyses** | Five analyses stream in parallel. You can run all five or pick individual ones. | One call each. |

The five analyses:
- **De-Hyped Core Claim** rewrites the headline or hook as one neutral sentence and lists the framing it removed.
- **Fact vs. Spin Split** separates verifiable claims (with their evidence type) from speculation, prediction and value judgments. Each verifiable claim offers an on-demand **Find sources** lookup pointing to up to three outside sources where you can check it.
- **Assumption X-Ray** surfaces the unstated premises the central conclusion depends on.
- **Omission Radar** flags missing context, unheard stakeholders and counter-arguments.
- **Rhetorical Pinpointing** tags loaded language and persuasion techniques. It highlights them in the article, or gives clickable timestamps on videos.

Every finding cites the passage it came from. On articles, clicking a citation scrolls to it and highlights it in the page. On YouTube, clicking a timestamp seeks the video.

**Sidebar view:** the sidebar button moves the analysis into Chrome's side panel. Chrome narrows the page for it, so the site reflows beside your results instead of sitting under them. Finished results move with you, and analyses still running resume in the panel. Minimizing or choosing "Back to floating" hands everything back to the page.

**Design:**
- **Look:** warm paper surfaces, hairlines and charcoal ink, with one orange accent for attention, live state and in-page highlights.
- **Type:** Inter for interface text, Newsreader for reading-length text, JetBrains Mono for numbers.
- **Isolation:** the UI lives in a Shadow DOM, so pages can't restyle it and it never restyles the page.

## Quick start

You need:
- Node.js 20+
- Chrome or another Chromium browser, version 116+ (Brave and Edge work)
- An OpenRouter API key

```bash
git clone https://github.com/RavindraTarunokusumo/belief-lens.git
cd belief-lens
npm install
cp .env.example .env          # Windows: copy .env.example .env
# put your key in .env:  OPENROUTER_API_KEY=sk-or-...
npm run dev                   # builds dist/ and starts the proxy on http://127.0.0.1:8787
```

Then load the extension:
1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select `dist/extension`.
3. Open a news article or a YouTube video and click the pill.

The extension talks to the proxy at `http://127.0.0.1:8787` by default. You can change that on the extension's options page.

## How it works

```
┌──────────────── browser ────────────────┐        ┌───────── local proxy ─────────┐        ┌────────────┐
│ content.js   detect · extract · overlay │  port  │ server/   127.0.0.1:8787       │ HTTPS  │ OpenRouter │
│ sidepanel.js the same UI in Chrome's    │ ─────▶ │  origin guard · budget cap     │ ─────▶ │            │
│              side panel                 │ ◀───── │  routing · prompts · SSE       │ ◀───── │            │
│ background.js relay to the proxy        │  SSE   └────────────────────────────────┘ stream └────────────┘
└─────────────────────────────────────────┘
```

- **The API key never reaches the browser.** It lives only in the proxy's `.env`, and is never logged or returned. The proxy binds to `127.0.0.1`. It only accepts requests from the extension (`chrome-extension://…`, optionally pinned to specific IDs) or its own dev origin, and requires `Content-Type: application/json`. That way websites can't spend your budget through it.
- **Structured, streaming output.** Every model call uses a strict JSON schema (`shared/schemas.js`) and streams over server-sent events. The UI renders partial JSON as it arrives.
- **Two model tiers, chosen per call.** The overview call returns hidden scores: rhetoric density, ideological framing, and the number of checkable claims. When any score crosses its threshold, Assumption X-Ray and Omission Radar escalate from the fast tier to the reasoning tier. Everything else stays on the fast tier.
- **Prompt caching.** Every analysis of a page shares a byte-identical source prefix with an explicit cache breakpoint. In testing, a 7.8k-token transcript was read from cache at about 75% lower cost.
- **A hard budget.** The proxy keeps a local spend ledger and refuses requests once the cap is reached.

More detail is in [`docs/CONTRACT.md`](docs/CONTRACT.md), which defines the interface between the proxy, the service worker, the side panel and the UI.

## Configuration

All model choices live in [`config/models.json`](config/models.json). Model IDs appear nowhere else. Restart the proxy after editing it.

| Key | Purpose |
|---|---|
| `tiers.high.model` / `tiers.low.model` | The reasoning tier and the fast tier (any OpenRouter model ID) |
| `routing.phase` | `1` = every call uses its base tier · `2` = score-based escalation |
| `routing.triage`, `routing.modules.*` | Base tier for each call |
| `routing.escalation` | Which modules escalate, to which tier, and the score thresholds (escalates if **any** threshold is met) |
| `limits.*` | Input character limits and `max_tokens` |
| `caching.explicit` | Adds an OpenRouter `cache_control` breakpoint on the shared source prefix |
| `grounding.*` | Optional OpenRouter web search for selected modules, at most one search per call (off by default) |
| `sources.*` | On-demand **Find sources** lookup per verifiable claim (`POST /api/sources`, one search on the fast tier, cached per claim) |
| `budget.capUsd` | Hard local spend cap in USD |
| `server.*` | Bind host/port, optional extension-ID allowlist, dev page serving |

## Development

| Command | |
|---|---|
| `npm run build` | Bundle the extension into `dist/extension` and the dev harness into `dist/dev` (esbuild) |
| `npm start` | Start the proxy |
| `npm run dev` | Build, then start the proxy |
| `npm test` | Unit and integration tests: server against a mock upstream, extraction, relay, UI in linkedom. No network. |
| `node scripts/e2e-extension.mjs` | Loads the real unpacked extension in Playwright Chromium (proxy must be running) |
| `node scripts/make-icons.mjs` | Regenerates the toolbar icons |

`e2e-extension.mjs` flags:
- **No flags:** checks the dormant pill and that nothing is sent before a click. Free.
- `--live`: adds the overview step.
- `--all`: runs all five analyses with in-page highlights.
- `--youtube`: checks transcript extraction, timestamp seeking and in-page navigation.
- `--panel`: covers the side panel: opening, the hand-over of state between page and panel, highlights from the panel, and the hand-back.
- `--shots=<dir>`: saves screenshots.

You can work on the UI without loading the extension:
- **<http://127.0.0.1:8787/dev/>** serves fixture articles with a `chrome.*` shim that talks to the running proxy.
- **<http://127.0.0.1:8787/dev/ui-preview/>** replays canned streams with zero API calls. Add `?fail=omissions` to see error states.

```
config/      model tiers, routing, limits, budget
shared/      module registry + strict JSON schemas (used by server and extension)
server/      local OpenRouter proxy: guard, routing, prompts, SSE, ledger, telemetry
extension/   MV3 manifest, service worker, content script, side panel, options page
  src/extract/  article (Readability) and YouTube transcript extraction
  src/ui/       Shadow-DOM UI: rendering, anchors/highlights, fonts, styles
dev/         fixture pages, chrome shim, canned-stream UI preview
scripts/     build, e2e, icon generation
test/        node:test suites
docs/        interface contract, screenshots
```

## Privacy

- **When it sends anything:** only when you press **Analyze page**, run an analysis, or click **Find sources** on a claim. Analyses send the page text or transcript to your local proxy, and from there to OpenRouter. **Find sources** sends only that claim, its short anchor quote, and the page URL/title (to exclude the page itself) to the proxy and through OpenRouter to its web search provider.
- **Settings:** the sidebar preference is kept in `chrome.storage.sync`, which makes no network call.
- **Telemetry:** the proxy's telemetry stays on your machine (`GET /api/stats`). It stores hashed URLs, never raw ones.

## Known limitations

- **Latency.** The overview step takes roughly 3–5 s to start streaming on the fast tier, because these models always reason first. Long analyses stream for 8–20 s.
- **Caching** pays off on long sources. A cold *Run All* fires five calls at once, so none can reuse a warm prefix, and short articles are below the provider's cache minimum.
- **The budget ledger** counts cost from completed calls. A call aborted mid-stream reports no usage, so set a limit on your OpenRouter key as a backstop.
- **YouTube transcripts** are read from the page's transcript panel, because YouTube's caption endpoint now requires a token. This depends on YouTube's current markup.
- **Fallback sidebar.** When Chrome's side panel isn't available, the sidebar falls back to an in-page version. Page CSS can't move fixed headers or change layouts a site picks from the window width, so those parts sit under it.
- **Side panel e2e.** Playwright can't look inside Chrome's side panel container. `--panel` confirms a real click opens it, then drives `sidepanel.html?tab=<id>` in a normal tab: the same code over the same port.

## Versioning

The current version is in [`package.json`](package.json). The build stamps it into the extension manifest, and the options page shows it. Changes are listed in [`CHANGELOG.md`](CHANGELOG.md), and each release is tagged `vX.Y.Z` on GitHub.

## Credits

- [Mozilla Readability](https://github.com/mozilla/readability) (Apache-2.0)
- [Phosphor Icons](https://phosphoricons.com) (MIT)
- Inter, Newsreader and JetBrains Mono via [Fontsource](https://fontsource.org) (SIL OFL 1.1; the licenses ship in `dist/extension/licenses/`)

## License

[MIT](LICENSE) © 2026 RavindraTarunokusumo
