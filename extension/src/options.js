import { getJson } from './sse-client.js';
import { DEFAULT_PROXY_URL, parseProxyUrl } from './relay.js';
import {
  DEFAULT_DIRECT_SETTINGS,
  normalizeCapUsd,
  normalizeModelId,
  normalizeReasoning,
  testDirectConnection,
} from './direct.js';
import { ensureFonts } from './ui/fonts.js';

ensureFonts(document);

const $ = (id) => document.getElementById(id);

try {
  const v = chrome.runtime.getManifest().version;
  $('version').textContent = `Belief Lens v${v} · MIT License`;
} catch {
  /* dev page without the extension runtime */
}

const modeDirectBtn = $('modeDirect');
const modeProxyBtn = $('modeProxy');
const directSection = $('directSection');
const proxySection = $('proxySection');

const apiKeyInput = $('apiKey');
const toggleKeyBtn = $('toggleKey');
const clearKeyBtn = $('clearKey');
const lowModelInput = $('lowModel');
const lowReasoningSelect = $('lowReasoning');
const highModelInput = $('highModel');
const highReasoningSelect = $('highReasoning');
const budgetCapInput = $('budgetCap');
const spendMetaEl = $('spendMeta');
const resetSpendBtn = $('resetSpend');
const sourcesEnabledCheck = $('sourcesEnabled');
const proxyUrlInput = $('proxyUrl');

const testBtn = $('test');
const resetDefaultsBtn = $('resetDefaults');
const statusEl = $('status');
const healthEl = $('health');

const BAD_URL_MSG = 'Enter a valid localhost or 127.0.0.1 http(s) URL without credentials.';

let mode = 'direct';
let currentSpentUsd = 0;

function setStatus(msg, kind = '') {
  statusEl.textContent = msg;
  statusEl.className = kind;
}

function renderSpendMeta() {
  const cap = normalizeCapUsd(budgetCapInput.value, DEFAULT_DIRECT_SETTINGS.budgetCapUsd);
  spendMetaEl.textContent = `Spent $${currentSpentUsd.toFixed(4)} of $${cap.toFixed(2)}`;
}

function applyMode(next) {
  mode = next === 'proxy' ? 'proxy' : 'direct';
  const isDirect = mode === 'direct';
  modeDirectBtn.setAttribute('aria-pressed', String(isDirect));
  modeProxyBtn.setAttribute('aria-pressed', String(!isDirect));
  directSection.hidden = !isDirect;
  proxySection.hidden = isDirect;
  testBtn.textContent = isDirect ? 'Test key & models' : 'Test connection';
  resetDefaultsBtn.hidden = !isDirect;
  healthEl.hidden = true;
  setStatus('');
}

function renderRows(rows) {
  healthEl.replaceChildren();
  for (const [k, v, bad] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    if (bad) dd.className = 'bad';
    healthEl.append(dt, dd);
  }
  healthEl.hidden = false;
}

function renderProxyHealth(h) {
  renderRows([
    ['Status', h.ok ? 'OK' : 'Not OK', !h.ok],
    ['Phase', String(h.phase), false],
    ['Low tier', h.tiers?.low ?? '?', false],
    ['High tier', h.tiers?.high ?? '?', false],
    [
      'Budget',
      h.budget ? `$${Number(h.budget.spentUsd).toFixed(4)} of $${Number(h.budget.capUsd).toFixed(2)}` : '?',
      false,
    ],
    ['API key on server', h.hasKey ? 'yes' : 'no', !h.hasKey],
  ]);
}

function fmtTierResult(r) {
  if (!r) return ['Skipped', true];
  if (r.ok) {
    const note = r.reused ? 'verified (same as low tier)' : `OK · ${(r.latencyMs / 1000).toFixed(1)}s`;
    return [`${r.model} (${r.reasoning}) · ${note}`, false];
  }
  return [`${r.model} (${r.reasoning}) · ${r.error || 'Failed'}`, true];
}

function renderDirectTest(res, capUsd) {
  const keyText = res.key?.ok
    ? [
        'Valid',
        res.key.label ? `(${res.key.label})` : '',
        res.key.limitRemaining != null ? `· $${res.key.limitRemaining.toFixed(2)} key limit remaining` : '',
      ]
        .filter(Boolean)
        .join(' ')
    : res.key?.error || 'Invalid key';
  const [lowText, lowBad] = fmtTierResult(res.low);
  const [highText, highBad] = fmtTierResult(res.high);
  renderRows([
    ['OpenRouter key', keyText, !res.key?.ok],
    ['Low tier', lowText, lowBad],
    ['High tier', highText, highBad],
    ['Local budget', `$${currentSpentUsd.toFixed(4)} of $${capUsd.toFixed(2)}`, currentSpentUsd >= capUsd],
  ]);
}

function validateDirectForm({ requireKey = false } = {}) {
  const apiKey = apiKeyInput.value.trim();
  if (requireKey && !apiKey) return { error: 'Enter your OpenRouter API key first.' };
  const lowModel = normalizeModelId(lowModelInput.value);
  if (!lowModel) return { error: 'Enter a valid Low tier OpenRouter model ID (e.g. openai/gpt-6.1-terra).' };
  const highModel = normalizeModelId(highModelInput.value);
  if (!highModel) return { error: 'Enter a valid High tier OpenRouter model ID (e.g. openai/gpt-6.1-terra).' };
  const rawCap = budgetCapInput.value.trim();
  const capNum = Number(rawCap);
  if (!rawCap || !Number.isFinite(capNum) || capNum < 0 || capNum > 10_000) {
    return { error: 'Spend cap must be a number between 0 and 10000 USD.' };
  }
  return {
    data: {
      connectionMode: 'direct',
      openrouterApiKey: apiKey,
      lowModel,
      lowReasoning: normalizeReasoning(lowReasoningSelect.value, DEFAULT_DIRECT_SETTINGS.lowReasoning),
      highModel,
      highReasoning: normalizeReasoning(highReasoningSelect.value, DEFAULT_DIRECT_SETTINGS.highReasoning),
      budgetCapUsd: normalizeCapUsd(capNum),
      sourcesEnabled: Boolean(sourcesEnabledCheck.checked),
    },
  };
}

async function load() {
  try {
    const [syncData, localData] = await Promise.all([
      chrome.storage.sync.get({ proxyUrl: DEFAULT_PROXY_URL, beliefLensDark: false }),
      chrome.storage.local.get(DEFAULT_DIRECT_SETTINGS),
    ]);
    document.documentElement.classList.toggle('dark', !!syncData.beliefLensDark);
    proxyUrlInput.value = syncData.proxyUrl || DEFAULT_PROXY_URL;

    apiKeyInput.value = localData.openrouterApiKey || '';
    lowModelInput.value = localData.lowModel || DEFAULT_DIRECT_SETTINGS.lowModel;
    lowReasoningSelect.value = normalizeReasoning(localData.lowReasoning, DEFAULT_DIRECT_SETTINGS.lowReasoning);
    highModelInput.value = localData.highModel || DEFAULT_DIRECT_SETTINGS.highModel;
    highReasoningSelect.value = normalizeReasoning(localData.highReasoning, DEFAULT_DIRECT_SETTINGS.highReasoning);
    budgetCapInput.value = Number(normalizeCapUsd(localData.budgetCapUsd)).toFixed(2);
    currentSpentUsd = Math.max(0, Number(localData.spentUsd) || 0);
    sourcesEnabledCheck.checked = localData.sourcesEnabled !== false;

    applyMode(localData.connectionMode || 'direct');
    renderSpendMeta();
  } catch {
    proxyUrlInput.value = DEFAULT_PROXY_URL;
    lowModelInput.value = DEFAULT_DIRECT_SETTINGS.lowModel;
    lowReasoningSelect.value = DEFAULT_DIRECT_SETTINGS.lowReasoning;
    highModelInput.value = DEFAULT_DIRECT_SETTINGS.highModel;
    highReasoningSelect.value = DEFAULT_DIRECT_SETTINGS.highReasoning;
    budgetCapInput.value = DEFAULT_DIRECT_SETTINGS.budgetCapUsd.toFixed(2);
    applyMode('direct');
    renderSpendMeta();
  }
}

try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes && 'beliefLensDark' in changes) {
      document.documentElement.classList.toggle('dark', !!changes.beliefLensDark.newValue);
    }
    if (area === 'local' && changes && 'spentUsd' in changes) {
      currentSpentUsd = Math.max(0, Number(changes.spentUsd.newValue) || 0);
      renderSpendMeta();
    }
  });
} catch {
  /* dev page without chrome.storage */
}

modeDirectBtn.addEventListener('click', () => applyMode('direct'));
modeProxyBtn.addEventListener('click', () => applyMode('proxy'));

toggleKeyBtn.addEventListener('click', () => {
  const show = apiKeyInput.type === 'password';
  apiKeyInput.type = show ? 'text' : 'password';
  toggleKeyBtn.textContent = show ? 'Hide' : 'Show';
});

clearKeyBtn.addEventListener('click', async () => {
  apiKeyInput.value = '';
  try {
    await chrome.storage.local.set({ openrouterApiKey: '' });
    setStatus('API key cleared from this device.', 'ok');
  } catch {
    setStatus('Could not clear API key.', 'bad');
  }
});

budgetCapInput.addEventListener('input', renderSpendMeta);

resetSpendBtn.addEventListener('click', async () => {
  currentSpentUsd = 0;
  renderSpendMeta();
  try {
    await chrome.storage.local.set({ spentUsd: 0 });
    setStatus('Local spend counter reset to $0.0000.', 'ok');
  } catch {
    setStatus('Could not reset spend counter.', 'bad');
  }
});

resetDefaultsBtn.addEventListener('click', () => {
  lowModelInput.value = DEFAULT_DIRECT_SETTINGS.lowModel;
  lowReasoningSelect.value = DEFAULT_DIRECT_SETTINGS.lowReasoning;
  highModelInput.value = DEFAULT_DIRECT_SETTINGS.highModel;
  highReasoningSelect.value = DEFAULT_DIRECT_SETTINGS.highReasoning;
  budgetCapInput.value = DEFAULT_DIRECT_SETTINGS.budgetCapUsd.toFixed(2);
  sourcesEnabledCheck.checked = DEFAULT_DIRECT_SETTINGS.sourcesEnabled;
  renderSpendMeta();
  setStatus('Default models and spend cap restored (click Save to apply).');
});

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (mode === 'proxy') {
    const url = parseProxyUrl(proxyUrlInput.value);
    if (!url) return setStatus(BAD_URL_MSG, 'bad');
    try {
      await Promise.all([
        chrome.storage.sync.set({ proxyUrl: url }),
        chrome.storage.local.set({ connectionMode: 'proxy' }),
      ]);
      proxyUrlInput.value = url;
      setStatus('Saved (Local proxy mode).', 'ok');
    } catch {
      setStatus('Could not save settings.', 'bad');
    }
    return;
  }

  const checked = validateDirectForm({ requireKey: false });
  if (checked.error) return setStatus(checked.error, 'bad');
  try {
    await chrome.storage.local.set(checked.data);
    lowModelInput.value = checked.data.lowModel;
    highModelInput.value = checked.data.highModel;
    budgetCapInput.value = checked.data.budgetCapUsd.toFixed(2);
    renderSpendMeta();
    setStatus(
      checked.data.openrouterApiKey ? 'Saved.' : 'Saved (add an OpenRouter API key before analyzing).',
      checked.data.openrouterApiKey ? 'ok' : '',
    );
  } catch {
    setStatus('Could not save settings.', 'bad');
  }
});

testBtn.addEventListener('click', async () => {
  healthEl.hidden = true;
  if (mode === 'proxy') {
    const url = parseProxyUrl(proxyUrlInput.value);
    if (!url) return setStatus(BAD_URL_MSG, 'bad');
    setStatus('Testing local proxy…');
    testBtn.disabled = true;
    try {
      const h = await getJson({ proxyUrl: url, path: '/api/health' });
      renderProxyHealth(h);
      setStatus(h.hasKey ? 'Connected.' : 'Connected, but the server has no API key.', h.hasKey ? 'ok' : 'bad');
    } catch (err) {
      setStatus(err.message, 'bad');
    } finally {
      testBtn.disabled = false;
    }
    return;
  }

  const checked = validateDirectForm({ requireKey: true });
  if (checked.error) return setStatus(checked.error, 'bad');
  setStatus('Testing OpenRouter key and models…');
  testBtn.disabled = true;
  try {
    const res = await testDirectConnection({
      apiKey: checked.data.openrouterApiKey,
      lowModel: checked.data.lowModel,
      lowReasoning: checked.data.lowReasoning,
      highModel: checked.data.highModel,
      highReasoning: checked.data.highReasoning,
    });
    if (res.totalCostUsd > 0) {
      currentSpentUsd = Math.round((currentSpentUsd + res.totalCostUsd) * 1e6) / 1e6;
      renderSpendMeta();
      await chrome.storage.local.set({ spentUsd: currentSpentUsd }).catch(() => {});
    }
    renderDirectTest(res, checked.data.budgetCapUsd);
    setStatus(
      res.ok ? 'Key and models verified.' : 'Connection test failed — check details below.',
      res.ok ? 'ok' : 'bad',
    );
  } catch (err) {
    setStatus(err?.message || 'Connection test failed.', 'bad');
  } finally {
    testBtn.disabled = false;
  }
});

load();
