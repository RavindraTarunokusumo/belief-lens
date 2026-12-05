// Client handed to the UI. One chrome.runtime port per request.
import { PORT_NAME } from './relay.js';

export function createClient({ getSource, getUrl = () => location.href }) {
  let sourcePromise = null;
  const source = () => {
    if (!sourcePromise) {
      sourcePromise = Promise.resolve()
        .then(getSource)
        .catch((err) => {
          sourcePromise = null; // allow retry
          throw err;
        });
    }
    return sourcePromise;
  };

  // Opens a port, posts the message built by buildMsg, dispatches events.
  // Returns an abort function (no callbacks fire after abort).
  function run(buildMsg, h = {}) {
    let port = null;
    let finished = false;
    const handlers = {
      meta: h.onMeta,
      delta: h.onDelta,
      done: h.onDone,
      error: h.onError,
    };
    const finish = (name, data) => {
      if (finished) return;
      if (name === 'done' || name === 'error') finished = true;
      try {
        handlers[name]?.(data);
      } catch (err) {
        console.error('[belief-lens] handler error', err);
      }
      if (finished && port) {
        try {
          port.disconnect();
        } catch {
          // ignore
        }
      }
    };

    (async () => {
      let msg;
      try {
        msg = await buildMsg();
      } catch (err) {
        finish('error', {
          code: 'bad_request',
          message: err?.message || 'Could not read this page',
        });
        return;
      }
      if (finished) return; // aborted while extracting
      try {
        port = chrome.runtime.connect({ name: PORT_NAME });
      } catch {
        finish('error', {
          code: 'upstream_error',
          message: 'Extension connection lost. Reload the page and try again.',
        });
        return;
      }
      port.onMessage.addListener((m) => {
        if (m && typeof m.event === 'string') finish(m.event, m.data);
      });
      port.onDisconnect.addListener(() => {
        finish('error', {
          code: 'upstream_error',
          message: 'Connection to the extension background was lost',
        });
      });
      try {
        port.postMessage(msg);
      } catch {
        finish('error', {
          code: 'upstream_error',
          message: 'Could not contact the extension background',
        });
      }
    })();

    return () => {
      if (finished) return;
      finished = true;
      if (port) {
        try {
          port.disconnect();
        } catch {
          // ignore
        }
      }
    };
  }

  return {
    runTriage(handlers) {
      return run(async () => ({ type: 'triage', source: await source() }), handlers);
    },
    runModule(moduleId, triage, handlers) {
      return run(
        async () => ({ type: 'module', module: moduleId, source: await source(), triage }),
        handlers,
      );
    },
    /** One "Find sources" lookup for a claim. handlers: { onDone({ sources, usage, cached }), onError }. */
    findSources({ claim, context = '' }, handlers) {
      return run(async () => {
        const s = await source();
        return { type: 'sources', claim, context, source: { url: s.url, title: s.title, siteName: s.siteName || '' } };
      }, handlers);
    },
    telemetry(event, module) {
      try {
        const port = chrome.runtime.connect({ name: PORT_NAME });
        const msg = { type: 'telemetry', event, url: String(getUrl() || '') };
        if (module) msg.module = module;
        port.postMessage(msg);
      } catch {
        // telemetry must never break the page
      }
    },
    health() {
      return new Promise((resolve, reject) => {
        let port;
        let settled = false;
        const settle = (fn, v) => {
          if (settled) return;
          settled = true;
          try {
            port?.disconnect();
          } catch {
            // ignore
          }
          fn(v);
        };
        try {
          port = chrome.runtime.connect({ name: PORT_NAME });
        } catch {
          return reject(new Error('Extension connection lost. Reload the page.'));
        }
        port.onMessage.addListener((m) => {
          if (m?.event === 'health') settle(resolve, m.data);
          else if (m?.event === 'error') {
            settle(reject, new Error(m.data?.message || 'Health check failed'));
          }
        });
        port.onDisconnect.addListener(() => settle(reject, new Error('Connection lost')));
        port.postMessage({ type: 'health' });
      });
    },
  };
}
