# Belief Lens Privacy Policy

**Effective date:** December 6, 2026

Belief Lens is an open-source, self-hosted Chrome extension paired with a local proxy server that runs on your own machine. The developer of Belief Lens does **not** operate any remote servers and does **not** collect, store, sell, or share your personal data.

## 1. When Data Is Processed
- **Automatic page detection (local only):** Belief Lens checks whether the current tab is a readable article or a YouTube video with captions. This check runs entirely in your browser and makes **zero** network requests.
- **On-demand analysis:** Data leaves the page only when you explicitly click **Analyze page**, run an analysis module, or click **Find sources**.

## 2. What Data Is Sent and Where
- **Page & video analyses:** When you click **Analyze page** or run a module, the extension sends the extracted article text or YouTube transcript (along with basic metadata such as title, byline, and URL) to **your local proxy server** (`http://127.0.0.1:8787` or another loopback address you configure). Your local proxy forwards the text (with site name and URL stripped) to **OpenRouter** using your own OpenRouter API key.
- **On-demand "Find sources":** When you click **Find sources** on a verifiable claim, only that claim, its short anchor quote, and the page URL/title (used to exclude the analyzed site itself) are sent to your local proxy and through OpenRouter to its configured web search provider. The full page text is never sent.
- **YouTube captions:** On YouTube watch pages, Belief Lens may read the page's transcript or request YouTube's caption endpoint (`/api/timedtext`) within your browser session solely to extract the video transcript when you request analysis.

## 3. Data Storage
- **Browser settings:** `chrome.storage.sync` stores only your configured loopback proxy URL and your floating-panel/sidebar view preference. No API keys or page contents are stored in the extension.
- **Local proxy files:** Your local proxy records local spend (`ledger.json`) and usage telemetry (`telemetry.jsonl`) strictly on your own machine. URLs in local telemetry are stored only as one-way SHA-256 hashes, never as raw URLs.

## 4. Third-Party Services
Because you supply your own OpenRouter API key on your local proxy, any text you choose to analyze is subject to [OpenRouter's Privacy Policy](https://openrouter.ai/privacy) and the policies of the model/search providers you configure in `config/models.json`.

## 5. Limited Use Compliance
Belief Lens accesses website content solely to provide user-requested framing and structural analysis. It never uses data for advertising, profiling, tracking, or transfer to third parties unrelated to the single user-triggered analysis request.

## 6. Contact
Questions or issues can be filed at: https://github.com/RavindraTarunokusumo/belief-lens/issues
