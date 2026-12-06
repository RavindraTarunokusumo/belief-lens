// Chrome native side panel (sidepanel.html?tab=<id>). Runs the analysis UI in its own document, bound to
// one tab: the tab's content script extracts the source and does everything in the page (highlights,
// quote lookup, video seeking) over a 'belief-lens-panel' port. Network calls go through the service
// worker exactly as from the overlay. Because Chrome resizes the page's viewport for this panel, every
// site reflows around it, including position:fixed chrome and media-query layouts.
import { mountOverlay } from './ui/index.js';
import { remotePage } from './ui/page.js';
import { createClient } from './client.js';

const PANEL_PORT = 'belief-lens-panel';
const THEME_KEY = 'beliefLensDark';
const tabId = Number(new URLSearchParams(location.search).get('tab'));
const notice = document.getElementById('notice');
const noticeText = document.getElementById('notice-text');

function syncDark(v) {
  document.documentElement.classList.toggle('dark', !!v);
}
try {
  chrome.storage.sync.get({ [THEME_KEY]: false }).then((g) => syncDark(g && g[THEME_KEY])).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes && THEME_KEY in changes) syncDark(changes[THEME_KEY].newValue);
  });
} catch {
  /* ignore */
}

let port = null;
let seq = 0;
const pending = new Map();
let handle = null;
let tabUrl = '';
let retries = 0;
let retryTimer = null;
let superseded = false;

function request(op, args, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    if (!port) {
      reject(new Error('The page is not connected. Reload it and try again.'));
      return;
    }
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('The page did not respond.'));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    try {
      port.postMessage({ id, op, args });
    } catch (err) {
      pending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });
}

const page = remotePage(request);
const client = createClient({ getSource: () => request('getSource'), getUrl: () => tabUrl });

function showNotice(text) {
  noticeText.textContent = text;
  notice.hidden = false;
}

async function closePanel() {
  try {
    if (chrome.sidePanel && typeof chrome.sidePanel.close === 'function') {
      await chrome.sidePanel.close({ tabId });
      return;
    }
  } catch {
    /* fall through */
  }
  try {
    await chrome.sidePanel.setOptions({ tabId, enabled: false });
  } catch {
    /* fall through */
  }
  window.close();
}

// Leaving the panel: tell the tab what to show instead, then close. The tab restores the state.
async function leave(show, snapshot) {
  try {
    await request('leave', { show, snapshot }, 2000);
  } catch {
    /* the tab falls back to its last known state */
  }
  closePanel();
}

function mount(detection, snapshot) {
  notice.hidden = true;
  if (handle) {
    handle.update(detection);
    return;
  }
  handle = mountOverlay({
    detection,
    client,
    sourceKind: detection.kind,
    mode: 'embedded',
    page,
    initialState: snapshot,
    onUndock: (snap) => leave('panel', snap),
    onMinimize: (snap) => leave('pill', snap),
    onClose: (snap) => leave('none', snap),
    onState: (snap) => request('state', { snapshot: snap }, 5000).catch(() => {}),
  });
}

function onPageChanged(detection, url) {
  if (url) tabUrl = url;
  if (!detection) {
    if (handle) {
      handle.unmount();
      handle = null;
    }
    showNotice('No article or video transcript was found on this page.');
    return;
  }
  mount(detection, null);
}

function connect() {
  clearTimeout(retryTimer);
  try {
    port = chrome.tabs.connect(tabId, { name: PANEL_PORT, frameId: 0 });
  } catch {
    port = null;
    scheduleReconnect();
    return;
  }
  port.onMessage.addListener((m) => {
    if (!m) return;
    if (m.id != null && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.ok) p.resolve(m.result);
      else p.reject(new Error(m.error || 'The page could not do that.'));
      return;
    }
    if (m.event === 'pageChanged') onPageChanged(m.detection, m.url);
    if (m.event === 'superseded') superseded = true;
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    port = null;
    for (const p of pending.values()) p.reject(new Error('The page was reloaded or closed.'));
    pending.clear();
    if (superseded) {
      if (handle) {
        handle.unmount();
        handle = null;
      }
      showNotice('Belief Lens is open for this page in another panel.');
      return;
    }
    scheduleReconnect();
  });
  request('hello', null, 4000).then(
    (hello) => {
      retries = 0;
      tabUrl = (hello && hello.url) || '';
      if (hello && hello.detection) mount(hello.detection, hello.snapshot);
      else onPageChanged(null, tabUrl);
    },
    () => {
      /* onDisconnect schedules the retry */
    },
  );
}

// A full navigation replaces the tab's content script; keep trying while the new page loads.
function scheduleReconnect() {
  if (retries === 0) {
    if (handle) {
      handle.unmount();
      handle = null;
    }
    page.reset();
    showNotice('Waiting for the page…');
  }
  retries += 1;
  if (retries > 40) {
    showNotice('Belief Lens cannot read this page. Open an article or a YouTube video and try again.');
    return;
  }
  retryTimer = setTimeout(connect, 750);
}

if (Number.isInteger(tabId) && tabId >= 0) connect();
else showNotice('Open Belief Lens from a page to analyze it.');
