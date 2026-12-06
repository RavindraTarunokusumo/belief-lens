// MV3 service worker: handles content-script port requests directly via OpenRouter (BYOK)
// or relays them to the optional local proxy server.
import {
  handlePortMessage,
  isTerminalEvent,
  resolveProxyUrl,
  PORT_NAME,
  DEFAULT_PROXY_URL,
} from './relay.js';
import { DEFAULT_DIRECT_SETTINGS, handleDirectPortMessage } from './direct.js';

async function getProxyUrl() {
  try {
    const { proxyUrl } = await chrome.storage.sync.get({ proxyUrl: DEFAULT_PROXY_URL });
    return resolveProxyUrl(proxyUrl);
  } catch {
    return DEFAULT_PROXY_URL;
  }
}

async function getDirectSettings() {
  try {
    return await chrome.storage.local.get(DEFAULT_DIRECT_SETTINGS);
  } catch {
    return { ...DEFAULT_DIRECT_SETTINGS };
  }
}

// Serialize local spend updates so concurrent module completions never clobber spentUsd.
let spendQueue = Promise.resolve();
function addLocalSpend(costUsd) {
  const delta = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  if (!delta) return Promise.resolve();
  spendQueue = spendQueue
    .then(async () => {
      const { spentUsd } = await chrome.storage.local.get({ spentUsd: 0 });
      const next = Math.round(((Number(spentUsd) || 0) + delta) * 1e6) / 1e6;
      await chrome.storage.local.set({ spentUsd: next });
    })
    .catch(() => {});
  return spendQueue;
}

// Chrome's native side panel (Chrome 116+): opened per tab from the overlay's dock button. The click in
// the page is the user gesture; setOptions is not awaited so open() runs within that gesture.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg) return undefined;
  if (msg.type === 'openOptions') {
    chrome.runtime.openOptionsPage().then(
      () => sendResponse({ ok: true }),
      (err) => sendResponse({ ok: false, error: String(err?.message || err).slice(0, 200) }),
    );
    return true;
  }
  if (msg.type !== 'openSidePanel') return undefined;
  const tabId = sender.tab && sender.tab.id;
  const sp = chrome.sidePanel;
  if (tabId == null || !sp || typeof sp.open !== 'function') {
    sendResponse({ ok: false, error: 'side panel unavailable' });
    return undefined;
  }
  try {
    sp.setOptions({ tabId, path: `sidepanel.html?tab=${tabId}`, enabled: true }).catch(() => {});
    sp.open({ tabId }).then(
      () => sendResponse({ ok: true }),
      (err) => sendResponse({ ok: false, error: String(err?.message || err).slice(0, 200) }),
    );
  } catch (err) {
    sendResponse({ ok: false, error: String(err?.message || err).slice(0, 200) });
    return undefined;
  }
  return true; // async sendResponse
});

// Toolbar icon click: toggle/open Belief Lens on the active tab, or open Settings if unavailable.
if (chrome.action && chrome.action.onClicked) {
  chrome.action.onClicked.addListener((tab) => {
    const openSettings = () => chrome.runtime.openOptionsPage().catch(() => {});
    if (!tab || tab.id == null) return openSettings();
    chrome.tabs.sendMessage(tab.id, { type: 'togglePanel' }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) openSettings();
    });
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME) return;
  if (chrome.runtime?.id && port.sender?.id !== chrome.runtime.id) return;
  const ac = new AbortController();
  let closed = false;
  let handled = false;

  port.onDisconnect.addListener(() => {
    closed = true;
    ac.abort();
  });

  const post = (m) => {
    if (closed) return;
    try {
      port.postMessage(m);
    } catch {
      closed = true;
      ac.abort();
      return;
    }
    if (isTerminalEvent(m.event)) {
      closed = true;
      try {
        port.disconnect();
      } catch {
        // already gone
      }
    }
  };

  port.onMessage.addListener(async (msg) => {
    if (handled) return; // one message per port
    handled = true;
    try {
      const settings = await getDirectSettings();
      if (closed) return;
      if (settings.connectionMode === 'proxy') {
        const proxyUrl = await getProxyUrl();
        if (closed) return;
        await handlePortMessage(msg, post, ac.signal, proxyUrl);
      } else {
        await handleDirectPortMessage(msg, post, ac.signal, {
          settings,
          addSpend: addLocalSpend,
        });
      }
    } catch (err) {
      post({ event: 'error', data: { code: 'upstream_error', message: String(err?.message || err).slice(0, 200) } });
    }
  });
});
