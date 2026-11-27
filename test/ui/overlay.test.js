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
  mod = await import(pathToFileURL(file).href);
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
const shadow = () => host().shadowRoot;
const q = (sel) => shadow().querySelector(sel);

test('mounts a shadow host with a dormant pill; zero API calls until Analyze', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { client, calls } = makeClient();
  const h = mod.mountOverlay({ detection: { kind: 'article', label: 'Article · 6 min read' }, client, sourceKind: 'article' });
  assert.ok(host(), 'host in document');
  assert.ok(shadow(), 'open shadow root');
  assert.match(q('.pill').textContent, /6 min read/);
  assert.equal(q('.panel').hidden, true);
  assert.equal(calls.triage, 0);
  assert.deepEqual(calls.telemetry, [], 'Stage 0 sends nothing before the user interacts');
  q('.pill').click();
  assert.deepEqual(calls.telemetry, ['pill_shown'], 'pill impression flushed when the panel opens');
  assert.ok(shadow().querySelector('style').textContent.includes('.pill'), 'styles injected');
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

  const pills = shadow().querySelectorAll('.mpill');
  assert.equal(pills.length, 5);
  const suggested = [...pills].filter((p) => p.classList.contains('suggested'));
  assert.equal(suggested.length, 1);
  assert.match(suggested[0].getAttribute('title'), /Suggested/);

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
  const pill = shadow().querySelectorAll('.mpill')[1];
  pill.click(); // run + open fact_spin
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
  assert.equal(shadow().querySelectorAll('.drawer')[1].hidden, true, 'drawers reset');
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
  [...shadow().querySelectorAll('.mpill')][4].click();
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
