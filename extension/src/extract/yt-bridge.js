// Content-script side of the MAIN-world bridge (see ../yt-main.js).
// Messages come from the page, so everything is verified and sanitized.

export const TAG_FROM_MAIN = 'belief-lens:yt-main';
export const TAG_TO_MAIN = 'belief-lens:yt-content';

let latest = null;
let started = false;
const listeners = new Set();

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isSafeCaptionUrl(u) {
  try {
    const url = new URL(u);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      /(^|\.)youtube\.com$/.test(url.hostname) &&
      url.pathname === '/api/timedtext'
    );
  } catch {
    return false;
  }
}

/** Validate/clean a payload posted by the page. Returns null when unusable. */
export function sanitizeYouTubeData(p) {
  if (!p || typeof p !== 'object' || typeof p.videoId !== 'string' || !VIDEO_ID_RE.test(p.videoId)) return null;
  const str = (v) => (typeof v === 'string' ? v : '');
  const tracks = Array.isArray(p.captionTracks) ? p.captionTracks : [];
  return {
    videoId: p.videoId,
    title: str(p.title),
    author: str(p.author),
    lengthSeconds: Number(p.lengthSeconds) || 0,
    publishDate: str(p.publishDate),
    captionTracks: tracks
      .filter((t) => t && isSafeCaptionUrl(t.baseUrl))
      .map((t) => ({
        baseUrl: t.baseUrl,
        languageCode: str(t.languageCode),
        kind: str(t.kind),
        name: str(t.name),
      })),
  };
}

export function currentVideoId(loc = location) {
  try {
    return new URL(loc.href).searchParams.get('v') || '';
  } catch {
    return '';
  }
}

function onMessage(ev) {
  if (ev.source !== window) return;
  const d = ev.data;
  if (!d || d.source !== TAG_FROM_MAIN || d.type !== 'data') return;
  latest = sanitizeYouTubeData(d.payload);
  for (const fn of listeners) fn(latest);
}

export function startYouTubeBridge() {
  if (started) return;
  started = true;
  window.addEventListener('message', onMessage);
}

/** Synchronous: last data received for the current video, or null. */
export function peekYouTubeData(loc = location) {
  return latest && latest.videoId === currentVideoId(loc) ? latest : null;
}

export function onYouTubeData(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Ask the MAIN-world script for data; resolves with data for the current video or null. */
export function requestYouTubeData({ timeoutMs = 4000, loc = location } = {}) {
  startYouTubeBridge();
  const hit = peekYouTubeData(loc);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    let timer;
    let off;
    const finish = (v) => {
      clearInterval(timer);
      clearTimeout(t2);
      off?.();
      resolve(v);
    };
    const ask = () =>
      window.postMessage({ source: TAG_TO_MAIN, type: 'request' }, window.location.origin);
    off = onYouTubeData(() => {
      const d = peekYouTubeData(loc);
      if (d) finish(d);
    });
    timer = setInterval(ask, 500);
    const t2 = setTimeout(() => finish(null), timeoutMs);
    ask();
  });
}
