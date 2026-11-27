// MV3 service worker: relays content-script port requests to the local proxy.
import {
  handlePortMessage,
  isTerminalEvent,
  resolveProxyUrl,
  PORT_NAME,
  DEFAULT_PROXY_URL,
} from './relay.js';

async function getProxyUrl() {
  try {
    const { proxyUrl } = await chrome.storage.sync.get({ proxyUrl: DEFAULT_PROXY_URL });
    return resolveProxyUrl(proxyUrl);
  } catch {
    return DEFAULT_PROXY_URL;
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME) return;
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
      const proxyUrl = await getProxyUrl();
      if (closed) return;
      await handlePortMessage(msg, post, ac.signal, proxyUrl);
    } catch (err) {
      post({ event: 'error', data: { code: 'upstream_error', message: String(err?.message || err).slice(0, 200) } });
    }
  });
});
