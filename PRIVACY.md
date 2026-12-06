# Belief Lens Privacy Policy

**Effective date:** December 6, 2026

Belief Lens is an open-source, bring-your-own-key (BYOK) Chrome extension. The developer of Belief Lens does **not** operate any backend servers and does **not** collect, store, sell, or share your personal data.

## 1. When Data Is Processed
- **Automatic page detection (local only):** Belief Lens checks whether the current tab is a readable article or a YouTube video with captions. This check runs entirely in your browser and makes **zero** network requests.
- **On-demand analysis:** Data leaves the page only when you explicitly click **Analyze page**, run an analysis module, or click **Find sources**.

## 2. What Data Is Sent and Where
- **Direct mode (default):** When you click **Analyze page** or run a module, the extension's background service worker sends the extracted article text or YouTube transcript (with site name and URL stripped for masthead blinding) directly to **OpenRouter** (`https://openrouter.ai/api/v1`) using the OpenRouter API key you entered in Settings.
- **Local proxy mode (optional):** If you switch Settings to **Local proxy**, the extension sends the request only to your own loopback proxy (`http://127.0.0.1:8787` or `localhost`), which forwards it to OpenRouter using your proxy's key.
- **On-demand "Find sources":** When you click **Find sources** on a verifiable claim, only that single claim, its short anchor quote, and the page URL/title (used to exclude the analyzed site itself) are sent through OpenRouter to its web search provider (`exa`). The full page text is never sent.
- **YouTube captions:** On YouTube watch pages, Belief Lens may read the page's transcript or request YouTube's caption endpoint (`/api/timedtext`) within your browser session solely to extract the video transcript when you request analysis.

## 3. Data Storage
- **API key, model settings & spend cap (`chrome.storage.local`):** In Direct mode, your OpenRouter API key, chosen models/reasoning levels, local spend cap, and tracked spend are stored **only on your device** in `chrome.storage.local`. They are never synced via Google Sync, never exposed to web pages, and can be cleared anytime in Settings.
- **UI preferences (`chrome.storage.sync`):** Stores only your theme (light/dark), sidebar layout preference, and optional loopback proxy URL.
- **Telemetry:** Direct mode makes **zero** telemetry requests. Optional local proxy telemetry stays strictly on your own machine and stores only one-way SHA-256 hashes of URLs, never raw URLs.

## 4. Third-Party Services
Because you supply your own OpenRouter API key, any text you choose to analyze is subject to [OpenRouter's Privacy Policy](https://openrouter.ai/privacy) and the policies of the model/search providers you configure in Settings.

## 5. Limited Use Compliance
Belief Lens accesses website content solely to provide user-requested framing and structural analysis. It never uses data for advertising, profiling, tracking, or transfer to third parties unrelated to the single user-triggered analysis request.

## 6. Contact
Questions or issues can be filed at: https://github.com/RavindraTarunokusumo/belief-lens/issues
