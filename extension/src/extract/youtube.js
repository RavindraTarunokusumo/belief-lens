// YouTube transcript extraction.
//
// Strategy (verified against live YouTube, Nov 2026):
//  1. Fetch the caption track as json3. This usually returns HTTP 200 with an
//     EMPTY body (PO-token gated) -> treated as failure.
//  2. Fallback that works today: open the transcript panel and scrape the
//     rendered segments (<transcript-segment-view-model>, legacy
//     <ytd-transcript-segment-renderer> as secondary).
import { requestYouTubeData, isSafeCaptionUrl } from './yt-bridge.js';

const wordCount = (s) => (String(s).match(/\S+/g) || []).length;
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- pure helpers (unit-tested) ----------

/** Prefer manual English, then ASR English, then the first track. */
export function pickTrack(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const isEn = (t) => /^en(\b|-|_)/i.test(t.languageCode || '');
  const isAsr = (t) => t.kind === 'asr';
  return (
    tracks.find((t) => isEn(t) && !isAsr(t)) ||
    tracks.find((t) => isEn(t) && isAsr(t)) ||
    tracks[0]
  );
}

/** json3 payload (object) -> [{t, text}] with t in seconds. Empty array if unusable. */
export function parseJson3(json) {
  const events = json && Array.isArray(json.events) ? json.events : [];
  const out = [];
  for (const ev of events) {
    if (!ev || !Array.isArray(ev.segs)) continue;
    const text = clean(ev.segs.map((s) => (s && s.utf8) || '').join(''));
    if (!text) continue;
    out.push({ t: (Number(ev.tStartMs) || 0) / 1000, text });
  }
  return out;
}

/**
 * Merge tiny caption pieces into ~10-20 second chunks, keeping the start time
 * of the first piece in each chunk.
 */
export function mergeSegments(raw, { minSec = 10, maxSec = 20 } = {}) {
  const out = [];
  let cur = null;
  for (const seg of raw) {
    if (cur) {
      const span = seg.t - cur.t;
      const sentenceEnd = /[.!?…]["')\]]?$/.test(cur.text);
      if (span >= maxSec || (span >= minSec && sentenceEnd)) {
        out.push(cur);
        cur = null;
      }
    }
    if (cur) cur.text += ' ' + seg.text;
    else cur = { t: seg.t, text: seg.text };
  }
  if (cur) out.push(cur);
  return out;
}

/** "12" | "1:05" | "1:02:03" -> seconds, or NaN. */
export function parseTimestamp(s) {
  const parts = clean(s).split(':');
  if (!parts.length || parts.length > 3 || parts.some((p) => !/^\d+$/.test(p))) return NaN;
  return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
}

const SEGMENT_SELECTORS = [
  {
    item: 'transcript-segment-view-model',
    time: '.ytwTranscriptSegmentViewModelTimestamp',
    text: 'span[role="text"]',
  },
  {
    item: 'ytd-transcript-segment-renderer',
    time: '.segment-timestamp',
    text: '.segment-text',
  },
];

/** Read rendered transcript segments from a document. Returns [{t, text}] (unmerged). */
export function parseTranscriptDom(doc) {
  for (const sel of SEGMENT_SELECTORS) {
    const items = doc.querySelectorAll(sel.item);
    if (!items.length) continue;
    const out = [];
    for (const el of items) {
      const t = parseTimestamp(el.querySelector(sel.time)?.textContent);
      const text = clean(el.querySelector(sel.text)?.textContent);
      if (text && Number.isFinite(t)) out.push({ t, text });
    }
    if (out.length) return out;
  }
  return [];
}

// ---------- DOM scraping fallback ----------

const TRANSCRIPT_BUTTON_SELECTORS = [
  'ytd-video-description-transcript-section-renderer button',
  'button[aria-label*="transcript" i]',
];

function findTranscriptButton(doc) {
  for (const s of TRANSCRIPT_BUTTON_SELECTORS) {
    const b = doc.querySelector(s);
    if (b) return b;
  }
  return null;
}

async function waitFor(fn, timeoutMs, stepMs = 200) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v && (!Array.isArray(v) || v.length)) return v;
    if (Date.now() >= end) return null;
    await sleep(stepMs);
  }
}

function closePanelBestEffort(anySegment) {
  try {
    const panel = anySegment?.closest('ytd-engagement-panel-section-list-renderer');
    const btn =
      panel?.querySelector('#visibility-button button') ||
      panel?.querySelector('button[aria-label*="close" i]');
    btn?.click();
  } catch {
    // cosmetic only
  }
}

/** Opens the transcript panel if needed and scrapes it. Returns [{t, text}] or []. */
export async function scrapeTranscriptPanel(doc = document, { timeoutMs = 6000 } = {}) {
  const existing = parseTranscriptDom(doc);
  if (existing.length) return existing;

  let button = findTranscriptButton(doc);
  if (!button) {
    // The button lives in the description; it may need expanding first.
    doc.querySelector('tp-yt-paper-button#expand, #expand')?.click();
    button = await waitFor(() => findTranscriptButton(doc), 1500);
  }
  if (!button) return [];
  button.click();

  const segs = await waitFor(() => parseTranscriptDom(doc), timeoutMs);
  if (!segs) return [];
  const first = doc.querySelector(SEGMENT_SELECTORS.map((s) => s.item).join(','));
  closePanelBestEffort(first);
  return segs;
}

// ---------- json3 fetch ----------

export async function fetchJson3Segments(track, fetchImpl = fetch) {
  if (!track || !isSafeCaptionUrl(track.baseUrl)) return [];
  try {
    const u = new URL(track.baseUrl);
    u.searchParams.set('fmt', 'json3');
    const res = await fetchImpl(u.toString(), { credentials: 'include' });
    if (!res.ok) return [];
    const text = await res.text();
    if (!text || !text.trim()) return []; // PO-token gated: 200 + empty body
    return parseJson3(JSON.parse(text));
  } catch {
    return [];
  }
}

// ---------- entry ----------

function isoDate(s) {
  if (!s) return '';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

export async function extractYouTube({
  doc = document,
  fetchImpl = (...a) => fetch(...a),
  getData = requestYouTubeData,
  scrapeTimeoutMs = 6000,
} = {}) {
  const data = await getData();
  if (!data) throw new Error('Could not read this YouTube video. Reload the page and try again.');

  const track = pickTrack(data.captionTracks);
  let raw = track ? await fetchJson3Segments(track, fetchImpl) : [];
  const fromTrack = raw.length > 0;
  if (!raw.length) raw = await scrapeTranscriptPanel(doc, { timeoutMs: scrapeTimeoutMs });
  if (!raw.length) {
    throw new Error(
      'No transcript available for this video (captions may be disabled, or YouTube blocked access).',
    );
  }

  const segments = mergeSegments(raw);
  const title = data.title || clean(doc.title).replace(/\s*-\s*YouTube$/, '');
  return {
    kind: 'video',
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(data.videoId)}`,
    title,
    siteName: 'YouTube',
    byline: data.author || '',
    publishedTime: isoDate(data.publishDate),
    lang: fromTrack ? track.languageCode : '',
    text: '',
    segments,
    durationSec: data.lengthSeconds || 0,
    wordCount: segments.reduce((n, s) => n + wordCount(s.text), 0),
  };
}
