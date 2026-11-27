// Dev harness: a minimal globalThis.chrome so the content script + UI run on a
// plain page served by the proxy (same-origin). Uses the same relay logic as the
// real service worker, with the page origin as the proxy URL.
import { handlePortMessage, isTerminalEvent, PORT_NAME } from '../extension/src/relay.js';

(function () {
  const root = globalThis.chrome ?? {};
  if (typeof root.runtime?.connect === 'function') return; // real extension API present

  function connect(info = {}) {
    const msgListeners = [];
    const discListeners = [];
    const ac = new AbortController();
    let closed = false;
    let started = false;

    const fireDisconnect = () => {
      if (closed) return;
      closed = true;
      ac.abort();
      discListeners.slice().forEach((fn) => fn(port));
    };

    const post = (m) => {
      if (closed) return;
      queueMicrotask(() => {
        if (closed) return;
        msgListeners.slice().forEach((fn) => fn(m, port));
        if (isTerminalEvent(m.event)) setTimeout(fireDisconnect, 0);
      });
    };

    const port = {
      name: info.name ?? PORT_NAME,
      postMessage(msg) {
        if (closed || started) return;
        started = true;
        handlePortMessage(msg, post, ac.signal, location.origin);
      },
      onMessage: { addListener: (fn) => msgListeners.push(fn) },
      onDisconnect: { addListener: (fn) => discListeners.push(fn) },
      disconnect() {
        // caller-side disconnect: abort the fetch, do not notify ourselves
        if (closed) return;
        closed = true;
        ac.abort();
      },
    };
    return port;
  }

  const storage = {
    sync: {
      get(keys, cb) {
        const defaults =
          keys && typeof keys === 'object' && !Array.isArray(keys) ? { ...keys } : {};
        defaults.proxyUrl = location.origin;
        if (typeof cb === 'function') {
          cb(defaults);
          return undefined;
        }
        return Promise.resolve(defaults);
      },
      set() {
        return Promise.resolve();
      },
    },
  };

  const shim = Object.assign(root, {
    runtime: { id: 'belief-lens-dev-shim', connect },
    storage,
  });
  if (globalThis.chrome !== shim) globalThis.chrome = shim;
})();
