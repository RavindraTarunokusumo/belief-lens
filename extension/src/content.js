// Content script entry: detect -> mount overlay (lazy) -> extract on demand.
import { detect, detectAsync, isYouTubeHost, isYouTubeWatch } from './extract/detect.js';
import { extractArticle } from './extract/article.js';
import { extractYouTube } from './extract/youtube.js';
import { startYouTubeBridge } from './extract/yt-bridge.js';
import { createClient } from './client.js';

if (!window.__beliefLensLoaded) {
  window.__beliefLensLoaded = true;
  main();
}

function main() {
  let handle = null;
  let generation = 0;
  let overlayModule = null;

  async function mount(detection, gen) {
    const client = createClient({
      getSource: () => (detection.kind === 'video' ? extractYouTube() : extractArticle(document)),
    });
    overlayModule ??= await import('./ui/index.js');
    if (gen !== generation) return;
    handle = overlayModule.mountOverlay({ detection, client, sourceKind: detection.kind });
  }

  function unmount() {
    try {
      handle?.unmount?.();
    } catch (err) {
      console.error('[belief-lens] unmount failed', err);
    }
    handle = null;
  }

  async function evaluate() {
    const gen = ++generation;
    unmount();
    let detection = null;
    try {
      detection = await detectAsync(document, location);
    } catch (err) {
      console.error('[belief-lens] detection failed', err);
    }
    if (gen !== generation || !detection) return detection;
    try {
      await mount(detection, gen);
    } catch (err) {
      console.error('[belief-lens] mount failed', err);
    }
    return detection;
  }

  if (isYouTubeHost(location)) {
    startYouTubeBridge();
    // YouTube fires yt-navigate-finish / yt-page-data-updated on initial load and on in-page UI
    // changes (e.g. opening the transcript panel during extraction). Only re-evaluate when the
    // video actually changes, never while an evaluation is already in flight.
    let currentVideo = null;
    let evaluating = false;
    let rerun = false;
    const videoId = () => new URL(location.href).searchParams.get('v');
    const evaluateVideo = async (force = false) => {
      const vid = videoId();
      if (evaluating) {
        if (vid !== currentVideo) rerun = true; // a different video arrived mid-evaluation
        return;
      }
      if (!force && vid === currentVideo && handle) return;
      currentVideo = vid;
      evaluating = true;
      try {
        await evaluate();
      } finally {
        evaluating = false;
        if (rerun) {
          rerun = false;
          evaluateVideo();
        }
      }
    };
    const onNav = () => {
      if (isYouTubeWatch(location)) evaluateVideo();
      else {
        currentVideo = null;
        generation++;
        unmount();
      }
    };
    document.addEventListener('yt-navigate-finish', onNav);
    // Captions can arrive after the bridge wait; re-check when YouTube updates page data.
    document.addEventListener('yt-page-data-updated', () => {
      if (!handle && isYouTubeWatch(location)) evaluateVideo(true);
    });
    if (isYouTubeWatch(location)) evaluateVideo();
  } else {
    evaluate().then((d) => {
      // late-rendering pages: look once more
      if (!d) {
        setTimeout(() => {
          if (!handle && detect(document, location)) evaluate();
        }, 2500);
      }
    });
  }
}
