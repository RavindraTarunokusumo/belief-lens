# Changelog

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org); while the major version is 0, minor versions may change behaviour.

## [0.1.0] — 2026-11-28

First public release.

### Analysis
- **Stage 0:** local detection of articles (Readability) and YouTube videos with captions shows a dormant corner pill. It makes no network requests.
- **Stage 1:** one fast-tier call returns a content-type tag, a neutral two-sentence TL;DR and hidden routing scores.
- **Stage 2:** five analyses stream in parallel: De-Hyped Core Claim, Fact vs. Spin Split, Assumption X-Ray, Omission Radar and Rhetorical Pinpointing.
- **Citations:** every finding cites its passage. On articles it highlights in the page; on videos the timestamps seek the player.

### Proxy
- **Key handling:** a local OpenRouter proxy keeps the API key out of the browser. It enforces an origin guard, a JSON-only rule and a 2 MB body limit.
- **Output:** strict JSON-schema output, streamed over server-sent events.
- **Routing:** two model tiers configured in `config/models.json`. Score-based escalation moves Assumption X-Ray and Omission Radar to the reasoning tier.
- **Cost:** a byte-identical source prefix with an explicit cache breakpoint enables prompt caching, and a hard local budget cap with a spend ledger stops runaway spend.
- **Extras:** optional web-search grounding, and local telemetry that stores only hashed URLs.

### Interface
- **UI:** a Shadow-DOM interface with warm paper surfaces, hairlines and one orange accent. It uses bundled Inter, Newsreader and JetBrains Mono.
- **Layout:** module rows have fixed heights, and the UI has hover, idle and loading animations that respect reduced motion.
- **Sidebar view:** opens Chrome's native side panel and hands the analysis state over in both directions. Where the side panel is unavailable, it falls back to an in-page sidebar.

[0.1.0]: https://github.com/RavindraTarunokusumo/belief-lens/releases/tag/v0.1.0
