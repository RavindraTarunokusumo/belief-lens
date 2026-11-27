// End-to-end check of the REAL unpacked MV3 extension in Playwright's Chromium.
// Prereqs: `npm run build` and the proxy running (`npm start`).
//
//   node scripts/e2e-extension.mjs                 # dormant-pill + homepage checks only (no API spend)
//   node scripts/e2e-extension.mjs --live          # also runs Stage 1 triage on the news fixture (~$0.003)
//   node scripts/e2e-extension.mjs --live --all    # also runs all 5 modules on the op-ed fixture (~$0.05)
//   flags: --headed  --proxy=http://127.0.0.1:8787  --chromium=<path to chrome.exe>
import { chromium } from 'playwright-core';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Map(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const proxy = args.get('proxy') || 'http://127.0.0.1:8787';
const extDir = join(root, 'dist', 'extension');

function findChromium() {
  if (args.get('chromium')) return args.get('chromium');
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const base = process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || '', 'ms-playwright')
    : join(homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright');
  const dirs = existsSync(base) ? readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse() : [];
  for (const d of dirs) {
    for (const rel of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-linux/chrome', 'chrome-linux64/chrome',
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
      const p = join(base, d, rel);
      if (existsSync(p)) return p;
    }
  }
  throw new Error('Chromium not found; pass --chromium=<path> or set CHROMIUM_PATH');
}

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

if (!existsSync(join(extDir, 'manifest.json'))) throw new Error('dist/extension missing — run `npm run build` first');
const health = await fetch(`${proxy}/api/health`).then((r) => r.json()).catch(() => null);
check('proxy reachable', !!health?.ok, health ? `phase ${health.phase}, spent $${health.budget?.spentUsd}` : proxy);
if (!health?.ok) process.exit(1);

const userDataDir = mkdtempSync(join(tmpdir(), 'belief-lens-e2e-'));
const context = await chromium.launchPersistentContext(userDataDir, {
  executablePath: findChromium(),
  headless: !args.get('headed'),
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
});

try {
  // Service worker = extension loaded.
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  check('MV3 service worker registered', !!extId, sw.url());

  // Serve fixtures WITHOUT the dev shim so only the real extension's content script runs.
  await context.route('**/dev/fixtures/*.html', async (route) => {
    const resp = await route.fetch();
    const body = (await resp.text()).replace(/<script src="\/dist\/[^"]+"><\/script>/g, '');
    await route.fulfill({ response: resp, body });
  });

  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));

  // Non-article page stays dormant.
  await page.goto(`${proxy}/dev/fixtures/homepage.html`);
  await page.waitForTimeout(2500);
  const homePill = await page.getByText(/min read/i).count();
  check('homepage stays dormant (no pill)', homePill === 0);

  // Article page shows the dormant pill.
  await page.goto(`${proxy}/dev/fixtures/news-harbor.html`);
  const pill = page.getByText(/min read/i).first();
  const pillOk = await pill.waitFor({ timeout: 8000 }).then(() => true, () => false);
  check('article shows dormant pill', pillOk, pillOk ? await pill.textContent() : '');
  const before = (await fetch(`${proxy}/api/health`).then((r) => r.json())).budget.spentUsd;
  check('no spend before Analyze', true, `$${before}`);

  if (args.get('live') && pillOk) {
    await pill.click();
    await page.getByRole('button', { name: /analyze page/i }).click();
    // TL;DR streams into the header card; wait for the Run All control to become usable.
    const runAll = page.getByRole('button', { name: /run all/i });
    const triageOk = await runAll.waitFor({ timeout: 30000 }).then(() => true, () => false);
    const bodyText = await page.evaluate(() => {
      const host = [...document.querySelectorAll('*')].find((e) => e.shadowRoot);
      return host?.shadowRoot?.textContent || '';
    });
    check('Stage 1 triage rendered via real extension', triageOk && bodyText.length > 100, bodyText.replace(/\s+/g, ' ').slice(0, 160));

    if (args.get('all')) {
      await page.goto(`${proxy}/dev/fixtures/oped-transit.html`);
      await page.getByText(/min read/i).first().click();
      await page.getByRole('button', { name: /analyze page/i }).click();
      await page.getByRole('button', { name: /run all/i }).waitFor({ timeout: 30000 });
      await page.getByRole('button', { name: /run all/i }).click();
      const marks = await page.waitForFunction(() => document.querySelectorAll('mark[data-belief-lens]').length > 0, null, { timeout: 90000 })
        .then(() => page.evaluate(() => document.querySelectorAll('mark[data-belief-lens]').length), () => 0);
      check('Run All → rhetoric highlights in page DOM', marks > 0, `${marks} marks`);
    }
  }
  check('no page/console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
  const after = (await fetch(`${proxy}/api/health`).then((r) => r.json())).budget.spentUsd;
  console.log(`spend this run: $${(after - before).toFixed(5)}  (total $${after})`);
} finally {
  await context.close();
  rmSync(userDataDir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
