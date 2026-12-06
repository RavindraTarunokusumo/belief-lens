import { getJson } from './sse-client.js';
import { DEFAULT_PROXY_URL, parseProxyUrl } from './relay.js';
import { ensureFonts } from './ui/fonts.js';

ensureFonts(document);

const $ = (id) => document.getElementById(id);

try {
  const v = chrome.runtime.getManifest().version;
  $('version').textContent = `Belief Lens v${v} · MIT License`;
} catch {
  /* dev page without the extension runtime */
}
const input = $('proxyUrl');
const statusEl = $('status');
const healthEl = $('health');

function setStatus(msg, kind = '') {
  statusEl.textContent = msg;
  statusEl.className = kind;
}

const BAD_URL_MSG = 'Enter a valid localhost or 127.0.0.1 http(s) URL without credentials.';

function renderHealth(h) {
  const rows = [
    ['Status', h.ok ? 'OK' : 'Not OK'],
    ['Phase', String(h.phase)],
    ['Low tier', h.tiers?.low ?? '?'],
    ['High tier', h.tiers?.high ?? '?'],
    [
      'Budget',
      h.budget ? `$${Number(h.budget.spentUsd).toFixed(4)} of $${Number(h.budget.capUsd).toFixed(2)}` : '?',
    ],
    ['API key on server', h.hasKey ? 'yes' : 'no'],
  ];
  healthEl.replaceChildren();
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    healthEl.append(dt, dd);
  }
  healthEl.hidden = false;
}

async function load() {
  try {
    const { proxyUrl, beliefLensDark } = await chrome.storage.sync.get({
      proxyUrl: DEFAULT_PROXY_URL,
      beliefLensDark: false,
    });
    input.value = proxyUrl;
    document.documentElement.classList.toggle('dark', !!beliefLensDark);
  } catch {
    input.value = DEFAULT_PROXY_URL;
  }
}

try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes && 'beliefLensDark' in changes) {
      document.documentElement.classList.toggle('dark', !!changes.beliefLensDark.newValue);
    }
  });
} catch {
  /* dev page without chrome.storage */
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = parseProxyUrl(input.value);
  if (!url) return setStatus(BAD_URL_MSG, 'bad');
  try {
    await chrome.storage.sync.set({ proxyUrl: url });
    input.value = url;
    setStatus('Saved.', 'ok');
  } catch {
    setStatus('Could not save settings.', 'bad');
  }
});

$('test').addEventListener('click', async () => {
  const url = parseProxyUrl(input.value);
  healthEl.hidden = true;
  if (!url) return setStatus(BAD_URL_MSG, 'bad');
  setStatus('Testing…');
  try {
    const h = await getJson({ proxyUrl: url, path: '/api/health' });
    renderHealth(h);
    setStatus(h.hasKey ? 'Connected.' : 'Connected, but the server has no API key.', h.hasKey ? 'ok' : 'bad');
  } catch (err) {
    setStatus(err.message, 'bad');
  }
});

load();
