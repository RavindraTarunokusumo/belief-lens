// Page detection. Never spends API budget and never fetches transcripts.
import { isProbablyReaderable } from '@mozilla/readability';
import { peekYouTubeData, requestYouTubeData } from './yt-bridge.js';

export const MIN_ARTICLE_WORDS = 250;
export const WORDS_PER_MINUTE = 230;

export function isYouTubeHost(loc) {
  return /(^|\.)youtube\.com$/.test(loc.hostname || '');
}

export function isYouTubeWatch(loc = location) {
  if (!isYouTubeHost(loc)) return false;
  if (loc.pathname !== '/watch') return false;
  try {
    return !!new URL(loc.href).searchParams.get('v');
  } catch {
    return false;
  }
}

/** Cheap word estimate: words inside <p> elements (scoped to <article> if present). */
export function estimateWords(doc) {
  const scope = doc.querySelector('article') || doc.body || doc.documentElement;
  if (!scope) return 0;
  let words = 0;
  for (const p of scope.querySelectorAll('p')) {
    words += (p.textContent.match(/\S+/g) || []).length;
  }
  if (words === 0) {
    // no <p> markup: rough estimate from raw text length
    words = Math.round((scope.textContent || '').trim().length / 6);
  }
  return words;
}

function articleDetection(doc, options) {
  let readerable = false;
  try {
    readerable = isProbablyReaderable(doc, options);
  } catch {
    readerable = false;
  }
  if (!readerable) return null;
  const words = estimateWords(doc);
  if (words < MIN_ARTICLE_WORDS) return null;
  const minutes = Math.max(1, Math.ceil(words / WORDS_PER_MINUTE));
  return { kind: 'article', label: `Article · ${minutes} min read` };
}

function videoDetection(data) {
  if (data && data.captionTracks.length > 0) {
    return { kind: 'video', label: 'Transcript ready' };
  }
  return null;
}

/** Synchronous detection. YouTube only reports ready if the bridge already has data. */
export function detect(doc = document, loc = location, options) {
  if (isYouTubeHost(loc)) {
    return isYouTubeWatch(loc) ? videoDetection(peekYouTubeData(loc)) : null;
  }
  return articleDetection(doc, options);
}

/** Async variant: waits for the MAIN-world bridge on YouTube watch pages. */
export async function detectAsync(doc = document, loc = location, options) {
  if (isYouTubeHost(loc)) {
    if (!isYouTubeWatch(loc)) return null;
    return videoDetection(await requestYouTubeData({ loc }));
  }
  return articleDetection(doc, options);
}
