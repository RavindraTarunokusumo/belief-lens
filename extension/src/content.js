// Content script entry: detect -> mount overlay (lazy) -> extract on demand.
import { detect, detectAsync, isYouTubeHost, isYouTubeWatch } from './extract/detect.js';
import { extractArticle } from './extract/article.js';
import { extractYouTube } from './extract/youtube.js';
import { startYouTubeBridge } from './extract/yt-bridge.js';
import { createClient } from './client.js';
import { localPage } from './ui/page.js';

const PANEL_PORT = 'belief-lens-panel';

if (!window.__beliefLensLoaded) {
  window.__beliefLensLoaded = true;
  main();
}

function main() {
  let handle = null;
  let generation = 0;
  let overlayModule = null;
  // What the page currently offers (shared by the overlay and Chrome's side panel).
  let current = { detection: null, getSource: null };
  const page = localPage(document);

  // ---------- Chrome's native side panel ----------
  // The panel (sidepanel.html) runs the same UI in its own document and uses this content script as
  // its hands in the page: source extraction, quote lookup, highlights, video seeking.
  let panelPort = null;
  let pendingSnap = null; // handed to the panel when it says hello
  let latestSnap = null; // the panel's last settled state, restored into the overlay when it closes
  let restoreAs = 'pill';
  let awaitingPanel = null; // resolves the pending dock once the panel page actually connects

  // Docking counts as done only when the panel page says hello; if Chrome refuses open() or the panel
  // never loads, the overlay falls back to its in-page sidebar instead of vanishing.
  function openNativePanel(snap) {
    pendingSnap = snap;
    latestSnap = snap;
    return new Promise((resolve) => {
      let settled = false;
      const fin = (v) => {
        if (settled) return;
        settled = true;
        awaitingPanel = null;
        if (!v) pendingSnap = null;
        resolve(v);
      };
      awaitingPanel = () => fin(true);
      setTimeout(() => fin(false), 4000);
      try {
        chrome.runtime.sendMessage({ type: 'openSidePanel' }, (r) => {
          void chrome.runtime.lastError;
          if (!(r && r.ok)) fin(false);
        });
      } catch {
        fin(false);
      }
    });
  }

  const str = (v, n = 2000) => (typeof v === 'string' ? v.slice(0, n) : '');

  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (chrome.runtime?.id && sender.id !== chrome.runtime.id) return undefined;
      if (!msg || msg.type !== 'togglePanel') return undefined;
      if (handle && typeof handle.toggle === 'function') {
        handle.toggle();
        sendResponse({ ok: true });
        return undefined;
      }
      // Late-rendering page: try detecting once on demand before falling back to Settings.
      evaluate()
        .then(() => {
          if (handle && typeof handle.toggle === 'function') {
            handle.toggle();
            sendResponse({ ok: true });
          } else {
            sendResponse({ ok: false });
          }
        })
        .catch(() => sendResponse({ ok: false }));
      return true;
    });

    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== PANEL_PORT) return;
      if (chrome.runtime?.id && port.sender?.id !== chrome.runtime.id) return;
      if (panelPort) {
        try {
          panelPort.postMessage({ event: 'superseded' }); // the old panel must not reconnect and fight
          panelPort.disconnect();
        } catch {
          /* ignore */
        }
      }
      panelPort = port;
      restoreAs = 'pill';
      handle?.hideForPanel?.();
      port.onMessage.addListener(async (msg) => {
        if (!msg || typeof msg.op !== 'string') return;
        const a = msg.args && typeof msg.args === 'object' ? msg.args : {};
        const reply = (ok, result, error) => {
          try {
            port.postMessage({ id: msg.id, ok, result, error });
          } catch {
            /* panel went away */
          }
        };
        try {
          switch (msg.op) {
            case 'hello': {
              const snapshot = pendingSnap || (handle?.exportState ? handle.exportState() : null);
              pendingSnap = null;
              reply(true, { detection: current.detection, snapshot, url: location.href });
              awaitingPanel?.();
              break;
            }
            case 'getSource':
              if (!current.getSource) throw new Error('Nothing to analyze on this page');
              reply(true, await current.getSource());
              break;
            case 'locate':
              reply(true, page.locate(Array.isArray(a.quotes) ? a.quotes.filter((q) => typeof q === 'string').slice(0, 200).map((q) => str(q)) : []));
              break;
            case 'mark':
              reply(true, page.mark(str(a.quote), { module: str(a.module, 40), label: str(a.label, 80) }));
              break;
            case 'seek':
              if (Number.isFinite(a.t) && a.t >= 0) page.seek(a.t);
              reply(true);
              break;
            case 'highlight':
              page.highlight(str(a.module, 40), Array.isArray(a.items) ? a.items.slice(0, 100).map((it) => ({ quote: str(it && it.quote), label: str(it && it.label, 80) })) : []);
              reply(true);
              break;
            case 'clear':
              page.clear(a.module ? str(a.module, 40) : undefined);
              reply(true);
              break;
            case 'state':
              latestSnap = a.snapshot && typeof a.snapshot === 'object' ? a.snapshot : null;
              reply(true);
              break;
            case 'leave':
              if (a.snapshot && typeof a.snapshot === 'object') latestSnap = a.snapshot;
              restoreAs = a.show === 'panel' ? 'panel' : a.show === 'none' ? 'none' : 'pill';
              reply(true);
              break;
            default:
              reply(false, null, 'unknown op');
          }
        } catch (err) {
          reply(false, null, String(err?.message || err).slice(0, 200));
        }
      });
      port.onDisconnect.addListener(() => {
        if (panelPort !== port) return;
        panelPort = null;
        const show = restoreAs;
        restoreAs = 'pill';
        if (!handle) return;
        if (show === 'none') handle.dismiss?.(latestSnap);
        else handle.restore?.(latestSnap, { show });
      });
    });
  } catch {
    /* no extension messaging (dev harness) */
  }

  function notifyPanel(detection) {
    latestSnap = null;
    if (!panelPort) return;
    try {
      panelPort.postMessage({ event: 'pageChanged', detection, url: location.href });
    } catch {
      /* ignore */
    }
  }

  async function mount(detection, gen) {
    let sourcePromise = null;
    const getSource = () => {
      sourcePromise ??= Promise.resolve()
        .then(() => (detection.kind === 'video' ? extractYouTube() : extractArticle(document)))
        .catch((err) => {
          sourcePromise = null; // allow retry
          throw err;
        });
      return sourcePromise;
    };
    current = { detection, getSource };
    const client = createClient({ getSource });
    overlayModule ??= await import('./ui/index.js');
    if (gen !== generation) return;
    handle = overlayModule.mountOverlay({ detection, client, sourceKind: detection.kind, page, onDock: openNativePanel });
    if (panelPort) handle.hideForPanel?.();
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
    if (gen !== generation) return detection;
    if (!detection) {
      current = { detection: null, getSource: null };
      notifyPanel(null);
      return detection;
    }
    notifyPanel(detection);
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
        current = { detection: null, getSource: null };
        notifyPanel(null);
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
