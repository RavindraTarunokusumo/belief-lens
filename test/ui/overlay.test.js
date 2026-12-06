// Smoke test: bundle the overlay with esbuild (svg/css as text), run it in linkedom with a mock client.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { parseHTML } from 'linkedom';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const ARTICLE = fs.readFileSync(path.join(root, 'dev', 'ui-preview', 'index.html'), 'utf8').replace(/<script[^>]*src=[^>]*><\/script>/, '');

let mod;
let tmp;
let skipReason = null;
let activeShadow = null;

before(async () => {
  // Build or import errors must FAIL the suite; only a missing attachShadow skips it.
  const out = await build({
    entryPoints: [path.join(root, 'extension', 'src', 'ui', 'index.js')],
    bundle: true,
    format: 'esm',
    target: 'chrome120', // same as scripts/build.mjs (keeps esbuild's binary loader off Uint8Array.fromBase64)
    write: false,
    loader: { '.svg': 'text', '.css': 'text', '.woff2': 'binary' },
    logLevel: 'silent',
  });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-ui-'));
  const file = path.join(tmp, 'overlay.mjs');
  fs.writeFileSync(file, out.outputFiles[0].text);
  // install DOM globals before the bundle runs
  const { document, window } = parseHTML(ARTICLE);
  globalThis.document = document;
  globalThis.window = window;
  if (typeof document.createElement('div').attachShadow !== 'function') {
    skipReason = 'linkedom lacks attachShadow';
    return;
  }
  const loaded = await import(pathToFileURL(file).href);
  mod = {
    ...loaded,
    mountOverlay(opts) {
      const h = loaded.mountOverlay(opts);
      activeShadow = h.shadow;
      return h;
    },
  };
});

after(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  delete globalThis.document;
  delete globalThis.window;
});

const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));

function makeClient() {
  const calls = { telemetry: [], triage: 0, modules: [], aborted: [] };
  const handlers = { triage: null, modules: {} };
  const client = {
    runTriage(h) {
      calls.triage++;
      handlers.triage = h;
      return () => calls.aborted.push('triage');
    },
    runModule(id, triage, h) {
      calls.modules.push({ id, triage });
      handlers.modules[id] = h;
      return () => calls.aborted.push(id);
    },
    telemetry(event, module) {
      calls.telemetry.push(module ? `${event}:${module}` : event);
    },
    health: async () => ({ ok: true }),
  };
  return { client, calls, handlers };
}

const host = () => document.querySelector('[data-belief-lens-host]');
const shadow = () => activeShadow;
const q = (sel) => shadow().querySelector(sel);

test('mounts a closed shadow host with a dormant pill; zero API calls until Analyze', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { client, calls } = makeClient();
  const h = mod.mountOverlay({ detection: { kind: 'article', label: 'Article · 6 min read' }, client, sourceKind: 'article' });
  assert.ok(host(), 'host in document');
  assert.equal(host().shadowRoot, null, 'shadow root is closed and unreachable from host page JS');
  assert.ok(shadow(), 'internal closed shadow root exists');
  assert.match(q('.pill').textContent, /6 min read/);
  assert.equal(q('.panel').hidden, true);
  assert.equal(calls.triage, 0);
  assert.deepEqual(calls.telemetry, [], 'Stage 0 sends nothing before the user interacts');
  // Untrusted synthetic clicks (isTrusted === false) must not open or trigger API spend.
  q('.pill').dispatchEvent(Object.assign(new window.Event('click'), { isTrusted: false }));
  assert.equal(q('.panel').hidden, true, 'untrusted click does not open panel');
  q('.pill').click();
  assert.deepEqual(calls.telemetry, ['pill_shown'], 'pill impression flushed when the panel opens');
  q('.intro .btn.primary').dispatchEvent(Object.assign(new window.Event('click'), { isTrusted: false }));
  assert.equal(calls.triage, 0, 'untrusted click does not trigger triage');
  assert.ok(shadow().querySelector('style').textContent.includes('.pill'), 'styles injected');
  assert.ok(shadow().querySelector('.brand-mark svg'), 'brand SVG built without innerHTML');
  // Toolbar toggle() re-opens even after dismiss.
  h.dismiss();
  h.toggle();
  assert.equal(q('.panel').hidden, false);
  h.unmount();
  assert.equal(host(), null);
});

test('full flow: analyze -> streamed TL;DR -> run all -> partial render -> done; unmount aborts', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { client, calls, handlers } = makeClient();
  const h = mod.mountOverlay({ detection: { kind: 'article', label: 'Article' }, client });

  q('.pill').click();
  assert.equal(q('.panel').hidden, false);
  assert.equal(q('.pill').hidden, true);
  q('.intro .btn.primary').click();
  assert.equal(calls.triage, 1);
  assert.ok(calls.telemetry.includes('analyze'));

  const tri = { content_type: 'Analysis', tldr: 'A neutral summary of the piece.', rhetoric_density: 3, verifiable_claim_count: 4, ideological_framing: 2, recommended_modules: ['omissions'] };
  const text = JSON.stringify(tri);
  handlers.triage.onMeta({ kind: 'triage', tier: 'low', escalated: false, grounded: false });
  handlers.triage.onDelta({ text: text.slice(0, 70) });
  await tick();
  assert.match(q('.tldr').textContent, /^A neutral/, 'partial TL;DR rendered while streaming');
  handlers.triage.onDelta({ text: text.slice(70) });
  handlers.triage.onDone({ result: tri, usage: {}, latencyMs: 400, ttftMs: 100 });
  assert.equal(q('.card .tag').textContent, 'Analysis');
  assert.equal(q('.tldr').textContent, tri.tldr);
  assert.ok(!/rhetoric_density|\b7\b/.test(q('.card').textContent), 'hidden scores are never shown');
  assert.equal(q('.controls').hidden, false);

  // no toggle pills: each module is a fixed row (icon + label + description + Run cue)
  assert.equal(shadow().querySelectorAll('.mpill').length, 0);
  const rows = shadow().querySelectorAll('.drawer');
  assert.equal(rows.length, 5);
  assert.ok([...rows].every((r) => !r.hidden && r.classList.contains('idle')), 'all rows visible and idle after triage');
  assert.ok([...rows].every((r) => r.querySelector('.mod-ico .icon svg')), 'every row shows its module icon');
  assert.ok([...rows].every((r) => r.querySelector('.run-cue')), 'idle rows offer Run');
  const suggested = [...rows].filter((r) => r.classList.contains('suggested'));
  assert.equal(suggested.length, 1);
  assert.match(suggested[0].querySelector('.drawer-sub').textContent, /^Suggested · /);
  assert.match(suggested[0].querySelector('.drawer-toggle').getAttribute('aria-label'), /suggested, run$/);
  assert.match(q('.ctl-note').textContent, /^Suggested: /);

  // run all => five parallel runModule calls, each given the triage result
  q('.controls .btn.primary').click();
  assert.equal(calls.modules.length, 5);
  assert.deepEqual(new Set(calls.modules.map((c) => c.id)), new Set(['core_claim', 'fact_spin', 'assumptions', 'omissions', 'rhetoric']));
  assert.ok(calls.modules.every((c) => c.triage === tri));
  assert.ok(calls.telemetry.includes('run_all'));
  assert.equal(calls.telemetry.filter((e) => e.startsWith('module_run:')).length, 5);

  // streaming partial content in core_claim; others stay skeleton
  const cc = { original_hook: 'Shocking Hook!', neutral_claim: 'The council met.', removed_framing: ['Shocking'], anchor: { quote: 'Port Alder Sells Out Its Harbor', t: -1 } };
  const ccText = JSON.stringify(cc);
  handlers.modules.core_claim.onMeta({ kind: 'core_claim', tier: 'low', escalated: true, grounded: false });
  handlers.modules.core_claim.onDelta({ text: ccText.slice(0, 55) });
  await tick();
  const drawer = shadow().querySelectorAll('.drawer')[0];
  assert.match(drawer.textContent, /Shocking Hook/);
  assert.match(drawer.textContent, /Deep/, 'tier badge when escalated');
  assert.ok(drawer.querySelector('.status.streaming'));
  // Run All opens only the first analysis; the others stream as collapsed rows with live status.
  const fsDrawer = shadow().querySelectorAll('.drawer')[1];
  assert.equal(drawer.querySelector('.drawer-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(fsDrawer.hidden, false);
  assert.equal(fsDrawer.querySelector('.drawer-toggle').getAttribute('aria-expanded'), 'false');
  assert.ok(fsDrawer.querySelector('.status.streaming'), 'collapsed row still shows live status');
  assert.ok(!calls.telemetry.includes('module_open:fact_spin'), 'no click-through recorded until the user opens it');
  fsDrawer.querySelector('.drawer-toggle').click();
  assert.ok(calls.telemetry.includes('module_open:fact_spin'));
  assert.ok(fsDrawer.querySelector('.shimmer'), 'skeleton before first content once opened');

  // malformed partial garbage must never throw
  handlers.modules.fact_spin.onDelta({ text: '{"facts":[{"statement":42,"evidence_type":{}}],"spin":"nope"' });
  handlers.modules.omissions.onDelta({ text: '{"missing_context":[null,3,{"point":"x"}],"counterarguments":{}' });
  handlers.modules.rhetoric.onDelta({ text: '```json\n{"techniques":[{"technique":"loaded_language","anchor":null' });
  await tick();

  handlers.modules.core_claim.onDelta({ text: ccText.slice(55) });
  handlers.modules.core_claim.onDone({ result: cc, usage: { promptTokens: 1200, completionTokens: 90, cachedTokens: 800, costUsd: 0.0004 }, latencyMs: 1500, ttftMs: 300 });
  assert.ok(drawer.querySelector('.status.done'));
  assert.match(drawer.querySelector('.meta').textContent, /1,200 in \(800 cached\).*90 out.*\$0\.0004.*1\.5s/);
  assert.ok(drawer.querySelector('.cite'), 'found quote renders a jump chip');
  assert.match(shadow().querySelector('.controls .btn.primary').textContent, /Run remaining 0|Running all 5/);
  assert.equal(q('.controls .count').textContent, '1/5', 'progress counter tracks completed modules');
  assert.ok(drawer.classList.contains('flash'), 'newly completed row gets the --o50 feedback flash');

  // errors render inline with friendly copy and a retry button
  handlers.modules.omissions.onError({ code: 'budget_exceeded', message: 'x' });
  const om = shadow().querySelectorAll('.drawer')[3];
  assert.ok(om.querySelector('.status.error'));
  assert.match(om.querySelector('.error-box').textContent, /budget/i);
  const before = calls.modules.length;
  om.querySelector('.error-box .btn').click();
  assert.equal(calls.modules.length, before + 1, 'retry re-dispatches the module');

  // unmount aborts in-flight requests and removes the host
  h.unmount();
  assert.equal(host(), null);
  assert.ok(calls.aborted.includes('fact_spin') && calls.aborted.includes('rhetoric'));
  // late events after unmount are ignored without throwing
  handlers.modules.fact_spin.onDone({ result: {}, usage: {}, latencyMs: 1 });
});

test('drawer toggling, module_open telemetry, Escape minimizes, update() resets', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { client, calls, handlers } = makeClient();
  const h = mod.mountOverlay({ detection: { kind: 'video', label: 'Transcript ready' }, client });
  q('.pill').click();
  q('.intro .btn.primary').click();
  handlers.triage.onDone({ result: { content_type: 'Video Commentary', tldr: 'x', recommended_modules: [] }, usage: {}, latencyMs: 1 });
  const pill = shadow().querySelectorAll('.drawer-toggle')[1];
  pill.click(); // idle row: run + open fact_spin
  assert.equal(calls.modules.length, 1);
  assert.ok(calls.telemetry.includes('module_open:fact_spin'));
  const drawer = shadow().querySelectorAll('.drawer')[1];
  assert.equal(drawer.querySelector('.drawer-toggle').getAttribute('aria-expanded'), 'true');
  pill.click(); // toggle closed
  assert.equal(drawer.querySelector('.drawer-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(calls.modules.length, 1, 'toggling does not re-run');
  pill.click();
  assert.equal(drawer.querySelector('.drawer-toggle').getAttribute('aria-expanded'), 'true');

  // video citations render as mm:ss chips
  handlers.modules.fact_spin.onDone({
    result: { facts: [{ statement: 'He says X.', evidence_type: 'direct_quote', anchor: { quote: 'x', t: 125 } }], spin: [] },
    usage: {},
    latencyMs: 10,
  });
  assert.match(drawer.querySelector('.cite-time').textContent, /2:05/);

  // Escape collapses the panel
  const esc = new window.Event('keydown', { bubbles: true });
  esc.key = 'Escape';
  q('.panel').dispatchEvent(esc);
  assert.equal(q('.panel').hidden, true);
  assert.equal(q('.pill').hidden, false);

  // update() resets to the dormant state for a new page
  h.update({ kind: 'video', label: 'Transcript ready (2)' });
  assert.match(q('.pill').textContent, /\(2\)/);
  assert.equal(q('.intro').hidden, false);
  assert.ok(shadow().querySelectorAll('.drawer')[1].classList.contains('idle'), 'rows reset to idle');
  assert.equal(q('.drawers').hidden, true, 'rows hidden until the next triage');
  const before = calls.telemetry.filter((e) => e === 'pill_shown').length;
  q('.pill').click();
  assert.equal(calls.telemetry.filter((e) => e === 'pill_shown').length, before + 1, 'pill_shown flushes once for the new page on open');
  h.unmount();
});

test('rhetoric highlights quotes in the page when done, and unmount clears them', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { client, handlers } = makeClient();
  const h = mod.mountOverlay({ detection: { kind: 'article', label: 'Article' }, client });
  q('.pill').click();
  q('.intro .btn.primary').click();
  handlers.triage.onDone({ result: { content_type: 'Opinion/Editorial', tldr: 'x', recommended_modules: ['rhetoric'] }, usage: {}, latencyMs: 1 });
  const original = document.body.textContent;
  [...shadow().querySelectorAll('.drawer-toggle')][4].click();
  handlers.modules.rhetoric.onDone({
    result: {
      overall_tone: 'Indignant',
      techniques: [
        { technique: 'strawman', explanation: 'Caricatures opponents.', anchor: { quote: 'would rather watch the harbor rot than see anything change', t: -1 } },
        { technique: 'loaded_language', explanation: 'Charged framing.', anchor: { quote: 'a giveaway of public land', t: -1 } },
        { technique: 'other', explanation: 'Not in the page.', anchor: { quote: 'this text is not present anywhere in the article body', t: -1 } },
      ],
    },
    usage: {},
    latencyMs: 5,
  });
  const marks = document.querySelectorAll('mark[data-belief-lens="rhetoric"]');
  assert.ok(marks.length >= 2);
  assert.equal(document.body.textContent, original, 'page text unchanged by highlighting');
  const drawer = shadow().querySelectorAll('.drawer')[4];
  assert.equal(drawer.querySelectorAll('.cite').length, 2, 'two found quotes get jump chips');
  assert.equal(drawer.querySelectorAll('.quote-plain').length, 1, 'unfound quote is plain italic text');
  assert.ok(/Loaded language/.test(drawer.textContent) && /Strawman/.test(drawer.textContent), 'human-readable technique labels');
  h.unmount();
  assert.equal(document.querySelectorAll('mark[data-belief-lens]').length, 0);
  assert.equal(document.body.textContent, original);
});

test('expand to sidebar: docks full-height on the right, minimize returns the corner pill, toggle back', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { client } = makeClient();
  const h = mod.mountOverlay({ detection: { kind: 'article', label: 'Article · 4 min read' }, client });
  q('.pill').click();
  const dock = q('.icon-btn.dock');
  assert.ok(dock, 'header offers the sidebar toggle');
  assert.equal(dock.getAttribute('aria-label'), 'Expand to sidebar');
  assert.equal(dock.getAttribute('aria-pressed'), 'false');
  assert.match(host().getAttribute('style'), /bottom: 16px/);

  dock.click();
  assert.ok(q('.root').classList.contains('sidebar'));
  assert.match(host().getAttribute('style'), /top: 0 !important; right: 0 !important; bottom: 0 !important/);
  assert.equal(dock.getAttribute('aria-pressed'), 'true');
  assert.equal(dock.getAttribute('aria-label'), 'Back to floating panel');
  const html = document.documentElement;
  assert.equal(html.getAttribute('data-belief-lens-push'), 'on', 'sidebar pushes the page aside');
  assert.match(document.querySelector('style[data-belief-lens-style]').textContent, /margin-right: 440px !important/);

  q('.icon-btn.min').click(); // the dormant pill always sits in the corner
  assert.equal(q('.panel').hidden, true);
  assert.ok(!q('.root').classList.contains('sidebar'));
  assert.match(host().getAttribute('style'), /bottom: 16px/);
  assert.equal(html.getAttribute('data-belief-lens-push'), 'off', 'page slides back when minimized');

  q('.pill').click(); // reopens in the chosen view
  assert.ok(q('.root').classList.contains('sidebar'));

  assert.equal(html.getAttribute('data-belief-lens-push'), 'on');

  // too narrow to share: the sidebar overlays instead of squeezing the page
  const prevW = globalThis.innerWidth;
  globalThis.innerWidth = 800;
  q('.icon-btn.min').click();
  q('.pill').click();
  assert.ok(q('.root').classList.contains('sidebar'));
  assert.ok(!q('.root').classList.contains('pushing'));
  assert.notEqual(html.getAttribute('data-belief-lens-push'), 'on');
  globalThis.innerWidth = prevW;

  dock.click();
  assert.ok(!q('.root').classList.contains('sidebar'));
  assert.match(host().getAttribute('style'), /right: 16px/);
  dock.click();
  assert.equal(html.getAttribute('data-belief-lens-push'), 'on');
  q('.icon-btn.close').click(); // closing restores the page exactly
  assert.equal(html.hasAttribute('data-belief-lens-push'), false);
  assert.equal(document.querySelector('style[data-belief-lens-style]'), null);
  h.unmount();
});

const SNAP = {
  v: 1,
  stage: 'ready',
  triage: { content_type: 'Analysis', tldr: 'Handed over.', recommended_modules: ['rhetoric'] },
  mods: {
    core_claim: { status: 'done', open: true, result: { original_hook: 'Hook', neutral_claim: 'Claim.', removed_framing: [], anchor: { quote: 'nowhere', t: -1 } }, meta: { tier: 'low' }, usage: { costUsd: 0.001 }, latencyMs: 900 },
    fact_spin: { status: 'streaming', open: false },
    assumptions: { status: 'idle', open: false },
    omissions: { status: 'error', open: true, error: { code: 'upstream_error', message: 'x' } },
    rhetoric: { status: 'idle', open: false },
  },
};

test('embedded (native side panel) mode: imports the hand-off, resumes in-flight modules, reports leave actions', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { client, calls, handlers } = makeClient();
  const seen = { undock: null, minimize: null, close: 0, states: 0 };
  const h = mod.mountOverlay({
    detection: { kind: 'article', label: 'Article · 4 min read' },
    client,
    mode: 'embedded',
    initialState: SNAP,
    onUndock: (s) => (seen.undock = s),
    onMinimize: (s) => (seen.minimize = s),
    onClose: () => seen.close++,
    onState: () => seen.states++,
  });
  assert.equal(q('.panel').hidden, false, 'panel always visible');
  assert.equal(q('.pill').hidden, true, 'no corner pill inside the side panel');
  assert.ok(q('.root').classList.contains('embedded'));
  assert.equal(q('.tldr').textContent, 'Handed over.');
  const rows = shadow().querySelectorAll('.drawer');
  assert.ok(rows[0].classList.contains('done'), 'finished module carried over, not re-run');
  assert.ok(rows[3].classList.contains('error'));
  assert.deepEqual(calls.modules.map((c) => c.id), ['fact_spin'], 'only the in-flight module resumes');
  assert.equal(calls.triage, 0, 'triage is not re-run');
  assert.ok(!calls.telemetry.includes('pill_shown'));
  assert.equal(q('.icon-btn.dock').getAttribute('aria-label'), 'Back to floating panel');

  handlers.modules.fact_spin.onDone({ result: { facts: [], spin: [] }, usage: {}, latencyMs: 5 });
  assert.ok(seen.states >= 1, 'settled changes are reported for the hand-back');

  q('.icon-btn.min').click();
  assert.equal(seen.minimize.stage, 'ready');
  assert.equal(seen.minimize.mods.fact_spin.status, 'done');
  q('.icon-btn.dock').click();
  assert.equal(seen.undock.mods.core_claim.status, 'done');
  q('.icon-btn.close').click();
  assert.equal(seen.close, 1);
  h.unmount();
});

test('floating dock: native side panel hides the overlay; refusal falls back to the in-page sidebar; restore() brings results back', async (t) => {
  if (skipReason) return t.skip(skipReason);
  // native panel accepted
  {
    const { client, calls, handlers } = makeClient();
    let snapAtDock = null;
    const h = mod.mountOverlay({ detection: { kind: 'article', label: 'Article · 4 min read' }, client, onDock: async (s) => ((snapAtDock = s), true) });
    q('.pill').click();
    q('.intro .btn.primary').click();
    handlers.triage.onDone({ result: { content_type: 'Analysis', tldr: 'T', recommended_modules: [] }, usage: {}, latencyMs: 1 });
    q('.controls .btn.primary').click(); // run all
    q('.icon-btn.dock').click();
    await tick(20);
    assert.equal(snapAtDock.mods.core_claim.status, 'streaming', 'the hand-off flags in-flight work');
    assert.match(host().getAttribute('style'), /display: none/, 'overlay hides while the side panel shows the analysis');
    assert.ok(calls.aborted.includes('core_claim'), 'in-flight requests stop here (the panel resumes them)');
    h.restore({ ...SNAP }, { show: 'panel' });
    assert.doesNotMatch(host().getAttribute('style'), /display: none/);
    assert.equal(q('.panel').hidden, false);
    assert.ok(shadow().querySelectorAll('.drawer')[0].classList.contains('done'));
    assert.ok(shadow().querySelectorAll('.drawer')[1].classList.contains('idle'), 'interrupted modules come back idle, not re-run');
    h.unmount();
  }
  // native panel refused -> in-page sidebar
  {
    const { client } = makeClient();
    const h = mod.mountOverlay({ detection: { kind: 'article', label: 'Article · 4 min read' }, client, onDock: async () => false });
    q('.pill').click();
    q('.icon-btn.dock').click();
    await tick(20);
    assert.ok(q('.root').classList.contains('sidebar'));
    assert.match(host().getAttribute('style'), /top: 0 !important/);
    q('.icon-btn.dock').click(); // back to floating
    h.unmount();
  }
});

test('find sources: on-demand per verifiable claim; only safe http(s) links from the sources reply are rendered', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { client, calls, handlers } = makeClient();
  const lookups = [];
  client.findSources = (args, h) => {
    lookups.push({ args, h });
    return () => calls.aborted.push('sources');
  };
  const h = mod.mountOverlay({ detection: { kind: 'article', label: 'Article' }, client });
  q('.pill').click();
  q('.intro .btn.primary').click();
  handlers.triage.onDone({ result: { content_type: 'News Report', tldr: 'x', recommended_modules: [] }, usage: {}, latencyMs: 1 });
  const drawer = shadow().querySelectorAll('.drawer')[1];
  drawer.querySelector('.drawer-toggle').click(); // run fact_spin

  const result = {
    facts: [
      { statement: 'The report is online at https://evil.example/fake and says costs fell.', evidence_type: 'document', anchor: { quote: 'the board voted', t: -1 } },
      { statement: 'Turnout was 41%.', evidence_type: 'metric', anchor: { quote: '', t: -1 } },
    ],
    spin: [{ statement: 'It will be a disaster.', spin_type: 'prediction', anchor: { quote: '', t: -1 } }],
  };
  // no button while streaming
  handlers.modules.fact_spin.onDelta({ text: JSON.stringify(result).slice(0, 80) });
  await tick();
  assert.equal(drawer.querySelectorAll('.src-find').length, 0, 'no Find sources until the module is done');

  handlers.modules.fact_spin.onDone({ result, usage: { costUsd: 0.001 }, latencyMs: 10 });
  const buttons = drawer.querySelectorAll('.src-find');
  assert.equal(buttons.length, 2, 'one Find sources action per verifiable claim, none on spin');
  assert.match(buttons[0].getAttribute('title'), /search provider through OpenRouter/, 'privacy note in the tooltip');
  assert.equal(lookups.length, 0, 'nothing is searched until the user asks');

  buttons[0].click();
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0].args.claim, result.facts[0].statement);
  assert.equal(lookups[0].args.context, 'the board voted');
  assert.ok(drawer.querySelector('.src-block[aria-busy="true"] .shimmer'), 'loading shimmer while searching');
  assert.match(drawer.querySelector('.src-label').textContent, /Where to check this/);
  drawer.querySelector('.src-find').click(); // second claim, still idle
  assert.equal(lookups.length, 2);

  lookups[0].h.onDone({
    sources: [
      { url: 'javascript:alert(1)', title: 'XSS', domain: 'trusted.gov' },
      { url: 'data:text/html,<b>x</b>', title: 'data', domain: 'trusted.gov' },
      { url: 'https://trusted.gov@evil.example/', title: 'Official report', domain: 'trusted.gov' },
      { url: 'https://www.agency.example.gov/report', title: '<img src=x onerror=alert(1)>Report', domain: 'spoofed.example', kind: 'official', published: '2026-03-12' },
      { url: 'http://stats.example.org/t1', title: 'Table 1', kind: 'dataset', published: 'soon' },
      { url: 'https://news.example.net/a', title: 'News A', kind: 'news' },
      { url: 'https://news.example.net/b', title: 'One too many' },
    ],
    usage: { costUsd: 0.0151 },
    cached: false,
  });
  const links = [...drawer.querySelectorAll('a.src')];
  assert.deepEqual(
    links.map((a) => a.getAttribute('href')),
    ['https://www.agency.example.gov/report', 'http://stats.example.org/t1', 'https://news.example.net/a'],
    'javascript:, data: and credential-disguised URLs are never rendered; at most 3 chips',
  );
  assert.ok(links.every((a) => a.getAttribute('target') === '_blank' && a.getAttribute('rel') === 'noopener noreferrer'));
  assert.equal(links[0].querySelector('.src-d').textContent, 'agency.example.gov', 'domain shown is derived from the real URL');
  assert.equal(links[0].querySelector('img'), null, 'titles are text, never HTML');
  assert.match(links[0].querySelector('.src-t').textContent, /<img/);
  assert.equal(links[0].querySelector('.src-date').textContent, '2026-03-12');
  assert.equal(links[1].querySelector('.src-date'), null, 'malformed dates are hidden');
  assert.ok(![...drawer.querySelectorAll('a')].some((a) => /evil\.example/.test(a.getAttribute('href') || '')), 'URLs inside model text are never linkified');
  assert.ok(!/confirmed|\bfalse\b|debunked|verified/i.test(drawer.querySelector('.src-block').textContent), 'no verdict language');

  lookups[1].h.onDone({ sources: [], usage: { costUsd: 0.012 }, cached: false });
  assert.match(drawer.textContent, /No sources found\./);
  assert.match(drawer.querySelector('.meta').textContent, /Sources.*2 searches.*\$0\.027/, 'search cost counted in the usage facts');

  // the hand-off keeps finished lookups
  const snap = h.exportState();
  assert.equal(snap.mods.fact_spin.sources[0].items.length, 7);
  h.unmount();
});

test('find sources: errors offer a retry; hidden when the client has no findSources', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { client, handlers } = makeClient();
  const lookups = [];
  client.findSources = (args, h) => (lookups.push(h), () => {});
  const h = mod.mountOverlay({ detection: { kind: 'video', label: 'Transcript ready' }, client });
  q('.pill').click();
  q('.intro .btn.primary').click();
  handlers.triage.onDone({ result: { content_type: 'Video Commentary', tldr: 'x', recommended_modules: [] }, usage: {}, latencyMs: 1 });
  const drawer = shadow().querySelectorAll('.drawer')[1];
  drawer.querySelector('.drawer-toggle').click();
  handlers.modules.fact_spin.onDone({ result: { facts: [{ statement: 'He cites a 2024 study.', evidence_type: 'attributed_report', anchor: { quote: 'x', t: 30 } }], spin: [] }, usage: {}, latencyMs: 1 });
  assert.ok(drawer.querySelector('.cite-time'), 'video timestamp chip still shown');
  drawer.querySelector('.src-find').click();
  lookups[0].onError({ code: 'upstream_error', message: 'x' });
  assert.match(drawer.querySelector('.src-none').textContent, /Couldn't search/);
  drawer.querySelector('.src-retry').click();
  assert.equal(lookups.length, 2, 'retry runs a new search');
  h.unmount();

  // a client without findSources (older build) shows no action at all
  const plain = makeClient();
  const h2 = mod.mountOverlay({ detection: { kind: 'article', label: 'Article' }, client: plain.client });
  q('.pill').click();
  q('.intro .btn.primary').click();
  plain.handlers.triage.onDone({ result: { content_type: 'News Report', tldr: 'x', recommended_modules: [] }, usage: {}, latencyMs: 1 });
  shadow().querySelectorAll('.drawer-toggle')[1].click();
  plain.handlers.modules.fact_spin.onDone({ result: { facts: [{ statement: 'A.', evidence_type: 'metric', anchor: { quote: '', t: -1 } }], spin: [] }, usage: {}, latencyMs: 1 });
  assert.equal(shadow().querySelectorAll('.src-find').length, 0);
  h2.unmount();
});

test('dark mode toggle switches theme class, persists to storage, and syncs across panels', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const store = { beliefLensDark: false };
  const listeners = new Set();
  globalThis.chrome = {
    storage: {
      sync: {
        get: async (defaults) => ({ ...defaults, ...store }),
        set: async (patch) => Object.assign(store, patch),
      },
      onChanged: {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
      },
    },
  };
  try {
    const { client } = makeClient();
    const h = mod.mountOverlay({ detection: { kind: 'article', label: 'Article' }, client });
    await tick(20);
    q('.pill').click();
    const root = q('.root');
    const btn = q('.icon-btn.theme');
    assert.ok(btn, 'dark mode toggle button exists in panel header');
    assert.equal(root.classList.contains('dark'), false);
    assert.equal(btn.getAttribute('aria-pressed'), 'false');

    btn.click();
    assert.equal(root.classList.contains('dark'), true, 'clicking enables dark mode');
    assert.equal(btn.getAttribute('aria-pressed'), 'true');
    assert.equal(store.beliefLensDark, true, 'dark mode saved to chrome.storage.sync');

    // Synced change from another tab/panel flips theme live.
    for (const fn of listeners) fn({ beliefLensDark: { newValue: false } }, 'sync');
    assert.equal(root.classList.contains('dark'), false, 'storage.onChanged syncs theme');

    h.unmount();
    assert.equal(listeners.size, 0, 'storage listener removed on unmount');
  } finally {
    delete globalThis.chrome;
  }
});

test('closing panel and reopening via toggle preserves completed outputs, sources, and restores highlights', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { client, handlers } = makeClient();
  let findCb;
  client.findSources = (_req, h) => {
    findCb = h;
    return () => {};
  };
  const h = mod.mountOverlay({ detection: { kind: 'article', label: 'Article' }, client });
  q('.pill').click();
  q('.intro .btn.primary').click();

  const tri = { content_type: 'Opinion/Editorial', tldr: 'Preserved summary after close.', rhetoric_density: 6, verifiable_claim_count: 2, ideological_framing: 5, recommended_modules: ['fact_spin'] };
  handlers.triage.onDone({ result: tri, usage: {}, latencyMs: 100, ttftMs: 50 });

  // Complete fact_spin (with a found source) and rhetoric; leave omissions streaming.
  shadow().querySelectorAll('.drawer-toggle')[1].click();
  handlers.modules.fact_spin.onDone({
    result: { facts: [{ statement: 'Claim A', evidence_type: 'document', anchor: { quote: '', t: -1 } }], spin: [] },
    usage: { costUsd: 0.001 },
    latencyMs: 200,
    ttftMs: 50,
  });
  q('.src-find').click();
  findCb.onDone({
    sources: [{ url: 'https://agency.example.gov/doc', title: 'Official doc', domain: 'agency.example.gov', kind: 'official', published: '2026-01', snippet: '' }],
    usage: { costUsd: 0.015 },
    cached: false,
  });

  shadow().querySelectorAll('.drawer-toggle')[4].click();
  handlers.modules.rhetoric.onDone({
    result: { overall_tone: 'heated', techniques: [{ technique: 'loaded_language', explanation: 'Loaded', anchor: { quote: 'a giveaway of public land', t: -1 } }] },
    usage: {},
    latencyMs: 150,
    ttftMs: 40,
  });
  assert.ok(document.querySelectorAll('mark[data-belief-lens="rhetoric"]').length > 0);

  // Start omissions (still streaming when user closes).
  shadow().querySelectorAll('.drawer-toggle')[3].click();
  assert.ok(shadow().querySelectorAll('.drawer')[3].classList.contains('streaming'));

  // Close the panel via X.
  q('.icon-btn.close').click();
  assert.match(host().getAttribute('style'), /display:\s*none/, 'host hidden on close');
  assert.equal(document.querySelectorAll('mark[data-belief-lens]').length, 0, 'highlights cleared while closed');

  // Reopen via extension toolbar icon (toggle()).
  h.toggle();
  assert.ok(!/display:\s*none/.test(host().getAttribute('style')), 'host visible again after toggle()');
  assert.equal(q('.panel').hidden, false, 'panel open again');
  assert.equal(q('.tldr').textContent, 'Preserved summary after close.', 'triage summary preserved');
  assert.ok(shadow().querySelectorAll('.drawer')[1].classList.contains('done'), 'fact_spin result preserved');
  assert.equal(q('.src')?.getAttribute('href'), 'https://agency.example.gov/doc', 'found sources preserved');
  assert.ok(shadow().querySelectorAll('.drawer')[4].classList.contains('done'), 'rhetoric result preserved');
  assert.ok(document.querySelectorAll('mark[data-belief-lens="rhetoric"]').length > 0, 'rhetoric highlights restored');
  assert.ok(shadow().querySelectorAll('.drawer')[3].classList.contains('idle'), 'interrupted streaming module reset to idle');

  // Closing from native side panel with snapshot also preserves side-panel results on toggle().
  const sidePanelSnap = {
    v: 1,
    stage: 'ready',
    detection: { kind: 'article', label: 'Article' },
    kind: 'article',
    triage: { ...tri, tldr: 'Analyzed inside side panel.' },
    mods: {
      core_claim: { status: 'done', open: true, result: { original_hook: 'H', neutral_claim: 'Neutral claim kept.', removed_framing: [], anchor: { quote: '', t: -1 } }, meta: null, usage: {}, latencyMs: 100, error: null, sources: {} },
    },
  };
  h.dismiss(sidePanelSnap);
  assert.match(host().getAttribute('style'), /display:\s*none/);
  h.toggle();
  assert.equal(q('.tldr').textContent, 'Analyzed inside side panel.', 'side-panel triage retained on reopen');
  assert.match(shadow().querySelectorAll('.drawer')[0].textContent, /Neutral claim kept/, 'side-panel module retained on reopen');

  h.unmount();
});
