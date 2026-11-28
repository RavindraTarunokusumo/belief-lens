// End-to-end check of the REAL unpacked MV3 extension in Playwright's Chromium.
// Prereqs: `npm run build` and the proxy running (`npm start`).
//
//   node scripts/e2e-extension.mjs                 # dormant-pill + homepage checks only (no API spend)
//   node scripts/e2e-extension.mjs --live          # also runs Stage 1 triage on the news fixture (~$0.003)
//   node scripts/e2e-extension.mjs --live --all    # also runs all 5 modules on the op-ed fixture (~$0.05)
//   node scripts/e2e-extension.mjs --live --panel  # Chrome side panel: open, hand-off, bridge, hand-back (~$0.02)
//   flags: --headed  --proxy=http://127.0.0.1:8787  --chromium=<path to chrome.exe>  --shots=<dir> (save PNGs of the overlay)
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTENT_TYPES } from '../shared/schemas.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Map(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const proxy = args.get('proxy') || 'http://127.0.0.1:8787';
const extDir = join(root, 'dist', 'extension');
const shotsDir = typeof args.get('shots') === 'string' ? resolve(args.get('shots')) : null;
async function shot(page, name) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: join(shotsDir, `${name}.png`) }).catch(() => {});
}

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

  // The build stamps package.json's version into the manifest; the options page shows it.
  const pkgVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const opts = await context.newPage();
  await opts.goto(`chrome-extension://${extId}/options.html`);
  const verText = await opts.locator('#version').textContent().catch(() => '');
  check('extension version matches package.json', verText.includes(`v${pkgVersion}`), verText);
  await opts.close();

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

  // Article page shows the dormant pill — and Stage 0 makes zero proxy requests.
  const statsSnapshot = async () => {
    const s = await fetch(`${proxy}/api/stats`).then((r) => r.json());
    const events = Object.values(s.events || {}).reduce((a, b) => a + b, 0);
    return { events, cost: s.totalCostUsd };
  };
  const s0 = await statsSnapshot();
  await page.goto(`${proxy}/dev/fixtures/news-harbor.html`);
  const pill = page.getByText(/min read/i).first();
  const pillOk = await pill.waitFor({ timeout: 8000 }).then(() => true, () => false);
  check('article shows dormant pill', pillOk, pillOk ? await pill.textContent() : '');
  await page.waitForTimeout(1500);
  const s1 = await statsSnapshot();
  check('Stage 0: zero proxy requests / zero spend before any click', s1.events === s0.events && s1.cost === s0.cost,
    `events ${s0.events}→${s1.events}, cost $${s0.cost}→$${s1.cost}`);
  const before = (await fetch(`${proxy}/api/health`).then((r) => r.json())).budget.spentUsd;

  if (args.get('live') && pillOk) {
    await pill.click();
    await page.getByRole('button', { name: /analyze page/i }).click();
    // TL;DR streams into the header card; wait for the Run All control to become usable.
    const runAll = page.getByRole('button', { name: /run all/i });
    const triageOk = await runAll.waitFor({ timeout: 30000 }).then(() => true, () => false);
    const bodyText = await page.evaluate(() => {
      const host = [...document.querySelectorAll('*')].find((e) => e.shadowRoot);
      return [...(host?.shadowRoot?.children || [])]
        .filter((n) => n.tagName !== 'STYLE')
        .map((n) => n.textContent)
        .join(' ');
    });
    const typeTag = CONTENT_TYPES.find((t) => bodyText.includes(t));
    check('Stage 1 triage rendered via real extension', triageOk && !!typeTag, `${typeTag} · ${bodyText.replace(/\s+/g, ' ').slice(0, 140)}`);

    if (args.get('all')) {
      await page.goto(`${proxy}/dev/fixtures/oped-transit.html`);
      await page.getByText(/min read/i).first().click();
      await page.getByRole('button', { name: /analyze page/i }).click();
      await page.getByRole('button', { name: /run all/i }).waitFor({ timeout: 30000 });
      await page.getByRole('button', { name: /run all/i }).click();
      const marks = await page.waitForFunction(() => document.querySelectorAll('mark[data-belief-lens]').length > 0, null, { timeout: 90000 })
        .then(() => page.evaluate(() => document.querySelectorAll('mark[data-belief-lens]').length), () => 0);
      check('Run All → rhetoric highlights in page DOM', marks > 0, `${marks} marks`);
      // Let every module finish (closing early would abort in-flight calls).
      const allDone = await page.getByRole('button', { name: /all 5 complete/i })
        .waitFor({ timeout: 90000 }).then(() => true, () => false);
      check('all 5 modules completed', allDone);
      await shot(page, 'oped-all-done');
    }
  }
  check('no page/console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

  if (args.get('live') && args.get('panel')) {
    // Chrome's native side panel. Playwright can't see inside the side panel container, so the dock
    // click proves Chrome accepted open() (the overlay hides), and the panel's own code is driven by
    // loading sidepanel.html?tab=<id> in a normal tab: same document, same port to the content script.
    const art = await context.newPage();
    art.on('pageerror', (e) => consoleErrors.push(String(e)));
    await art.goto(`${proxy}/dev/fixtures/oped-transit.html`);
    await art.getByText(/min read/i).first().click();
    const hostStyle = () => art.evaluate(() => document.querySelector('[data-belief-lens-host]').getAttribute('style'));
    await art.locator('.icon-btn.dock').click(); // a real click: the user gesture open() requires
    await art.waitForTimeout(2500);
    const panels = await sw.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).map((c) => c.documentUrl));
    const nativeOk = (await hostStyle()).includes('display: none') && panels.some((u) => u.includes('sidepanel.html'));
    check('side panel: dock click opens Chrome side panel (overlay hides)', nativeOk, panels.join(', ') || 'no side panel document (headless Chromium has none: run with --headed)');
    // the panel URL names its tab; otherwise take the active tab (another tab shows the same fixture)
    const tabId = Number((panels.find((u) => u.includes('tab=')) || '').split('tab=')[1]) ||
      (await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u, active: true }))[0]?.id, `${proxy}/dev/fixtures/oped-transit.html`));
    if (nativeOk) {
      // release the real side panel so the test page below drives the bridge
      const how = await sw.evaluate(async (id) => {
        try { await chrome.sidePanel.close({ tabId: id }); return 'close()'; } catch (e) {
          await chrome.sidePanel.setOptions({ tabId: id, enabled: false }); return `setOptions (close: ${e.message})`;
        }
      }, tabId);
      await art.waitForTimeout(1200);
      const left = await sw.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length);
      check('side panel: closing it brings back the pill', !(await hostStyle()).includes('display: none'), `${how}; panels left: ${left}`);
    } else {
      const fallback = (await hostStyle()).includes('top: 0');
      check('side panel unavailable: dock falls back to the in-page sidebar', fallback);
      await art.locator('.icon-btn.dock').click();
      await art.locator('.icon-btn.min').click();
    }
    // forget the remembered sidebar preference so the pill opens the floating card again
    await sw.evaluate(() => chrome.storage.sync.set({ beliefLensSidebar: false }));
    await art.reload();
    await art.getByText(/min read/i).first().waitFor({ timeout: 8000 });

    // analyse in the floating card first, then hand the finished state to the panel
    await art.locator('.pill').click();
    await art.getByRole('button', { name: /analyze page/i }).click();
    await art.getByRole('button', { name: /run all/i }).waitFor({ timeout: 30000 });
    await art.getByRole('button', { name: /^De-Hyped Core Claim/ }).click();
    await art.waitForFunction(() => document.querySelector('[data-belief-lens-host]').shadowRoot.querySelector('.drawer.done'), null, { timeout: 60000 });

    const panelPage = await context.newPage();
    panelPage.on('pageerror', (e) => consoleErrors.push(String(e)));
    await panelPage.goto(`chrome-extension://${extId}/sidepanel.html?tab=${tabId}`);
    const handedOver = await panelPage.locator('.drawer.done').first().waitFor({ timeout: 10000 }).then(() => true, () => false);
    check('side panel: receives the analysis (TL;DR + finished module) without re-running', handedOver && (await hostStyle()).includes('display: none'),
      handedOver ? await panelPage.locator('.tldr').textContent() : 'no hand-off');
    // layout: the UI fills the side panel's viewport exactly (no offset, nothing for the page to scroll)
    await panelPage.setViewportSize({ width: 420, height: 820 });
    const lay = await panelPage.evaluate(() => {
      const host = document.querySelector('[data-belief-lens-host]');
      const r = host.shadowRoot.querySelector('.panel').getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width), vh: innerHeight, vw: innerWidth,
        scroll: document.scrollingElement.scrollHeight - innerHeight, scrollY: scrollY };
    });
    check('side panel: UI fills the panel viewport (top 0, full height, no page scroll)',
      lay.top === 0 && lay.bottom === lay.vh && lay.width === lay.vw && lay.scroll <= 0 && lay.scrollY === 0, JSON.stringify(lay));
    // run a module from the panel: network via the service worker, source + quote lookup via the tab
    await panelPage.getByRole('button', { name: /^Rhetorical Pinpointing/ }).click();
    const marks = await art.waitForFunction(() => document.querySelectorAll('mark[data-belief-lens="rhetoric"]').length, null, { timeout: 60000 })
      .then((h) => h.jsonValue(), () => 0);
    check('side panel: module run from the panel highlights in the page', marks > 0, `${marks} marks`);
    const jump = panelPage.locator('.drawer.done .cite:not(.cite-time)').first();
    const jumpOk = await jump.waitFor({ timeout: 8000 }).then(() => true, () => false);
    if (jumpOk) await jump.click();
    await art.waitForTimeout(600);
    await shot(panelPage, 'side-panel');
    check('side panel: citation jump marks the passage in the page', jumpOk && (await art.evaluate(() => document.querySelectorAll('mark[data-belief-lens]').length)) > marks - 1);
    // hand back to the floating card
    await panelPage.locator('.icon-btn.dock').click();
    await art.waitForTimeout(400);
    if (!panelPage.isClosed()) await panelPage.close();
    await art.waitForTimeout(800);
    const back = await art.evaluate(() => {
      const sr = document.querySelector('[data-belief-lens-host]').shadowRoot;
      return { panel: !sr.querySelector('.panel').hidden, done: sr.querySelectorAll('.drawer.done').length };
    });
    check('side panel: "Back to floating" restores the card with both results', back.panel && back.done === 2, JSON.stringify(back));
    await art.close();
  }

  if (args.get('youtube')) {
    // Live YouTube: caption detection, transcript extraction (DOM fallback), triage + rhetoric timestamps.
    const url = typeof args.get('youtube') === 'string' ? args.get('youtube') : 'https://www.youtube.com/watch?v=arj7oStGLkU';
    const yt = await context.newPage();
    const ytErrors = [];
    yt.on('pageerror', (e) => { if (/belief/i.test(String(e.stack || e))) ytErrors.push(String(e)); });
    yt.on('console', (m) => { if (m.type() === 'error' && /belief-lens/i.test(m.text())) ytErrors.push(m.text()); });
    await yt.goto(url, { waitUntil: 'domcontentloaded' });
    // EU consent interstitial, if shown: pick the privacy-preserving option.
    const reject = yt.getByRole('button', { name: /reject all/i }).first();
    if (await reject.isVisible({ timeout: 4000 }).catch(() => false)) await reject.click();
    const ytPill = yt.getByText(/transcript ready/i).first();
    const ytPillOk = await ytPill.waitFor({ timeout: 20000 }).then(() => true, () => false);
    check('YouTube: "Transcript ready" pill', ytPillOk);
    if (ytPillOk && args.get('live')) {
      await ytPill.click();
      await yt.getByRole('button', { name: /analyze page/i }).click();
      const ok = await yt.getByRole('button', { name: /run all/i }).waitFor({ timeout: 45000 }).then(() => true, () => false);
      check('YouTube: transcript extracted + triage rendered', ok);
      if (ok) {
        await yt.getByRole('button', { name: /^\s*rhetoric/i }).first().click();
        const chips = await yt.waitForFunction(() => {
          const sr = [...document.querySelectorAll('*')].find((e) => e.shadowRoot)?.shadowRoot;
          return sr && sr.querySelectorAll('.cite-time').length > 0 ? sr.querySelectorAll('.cite-time').length : false;
        }, null, { timeout: 60000 }).then((h) => h.jsonValue(), () => 0);
        check('YouTube: rhetoric timestamp chips', chips > 0, `${chips} chips`);
        if (chips > 0) {
          const t = await yt.evaluate(() => {
            const sr = [...document.querySelectorAll('*')].find((e) => e.shadowRoot).shadowRoot;
            sr.querySelector('.cite-time').click();
            return new Promise((r) => setTimeout(() => r(document.querySelector('video')?.currentTime ?? -1), 800));
          });
          check('YouTube: timestamp chip seeks the video', t > 0, `currentTime=${t.toFixed?.(1)}`);
          await shot(yt, 'youtube-rhetoric');
        }
      }
    }
    if (ytPillOk) {
      // SPA navigation to another video: the overlay must reset to a fresh dormant pill.
      const fromId = new URL(yt.url()).searchParams.get('v');
      const next = yt.locator('a[href^="/watch?v="]:not([href*="' + fromId + '"])').first();
      const nextOk = await next.waitFor({ state: 'attached', timeout: 15000 }).then(() => true, () => false);
      if (nextOk) {
        await next.evaluate((a) => a.click()); // in-app (SPA) navigation, no full reload
        await yt.waitForURL((u) => new URL(u).searchParams.get('v') !== fromId, { timeout: 20000 }).catch(() => {});
        const reset = await yt.waitForFunction(() => {
          const hosts = [...document.querySelectorAll('*')].filter((e) => e.shadowRoot && e.shadowRoot.querySelector('style'));
          const sr = hosts[0]?.shadowRoot;
          const pill = sr?.querySelector('.pill');
          const tldr = sr?.querySelector('[class*=tldr]')?.textContent?.trim() || '';
          if (hosts.length === 0) return 'unmounted (no captions)';
          return hosts.length === 1 && pill && !pill.hidden && /transcript ready/i.test(pill.textContent) && tldr === '' && 'fresh pill';
        }, null, { timeout: 25000 }).then(() => true, () => false);
        check('YouTube: SPA navigation resets overlay for the new video', reset, `→ ${yt.url()}`);
      } else {
        check('YouTube: SPA navigation resets overlay for the new video', false, 'no related-video link found');
      }
    }
    check('YouTube: no Belief Lens errors', ytErrors.length === 0, ytErrors.slice(0, 3).join(' | '));
  }
  const after = (await fetch(`${proxy}/api/health`).then((r) => r.json())).budget.spentUsd;
  console.log(`spend this run: $${(after - before).toFixed(5)}  (total $${after})`);
} finally {
  await context.close();
  rmSync(userDataDir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
