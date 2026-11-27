import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import {
  findQuote,
  clearHighlights,
  locateQuote,
  ensureMarks,
  formatTime,
  seekVideo,
  normalizeQuote,
  HOST_ATTR,
} from '../../extension/src/ui/anchors.js';

const HTML = `<!doctype html><html><head><title>t</title><style>.x{}</style></head><body>
<article>
<h1>Harbor board <em>approves</em> the plan</h1>
<p>Mayor Odette Varga said the plan was “a careful, <em>deliberate</em> step” toward
   fixing the quay — and
   critics disagreed.</p>
<p>Residents of <a href="/x">Little Marrow</a> were not consulted, according to the minutes.</p>
<p>It’s a short article.</p>
<script>var secret = "hidden quote text in script";</script>
</article>
<div ${HOST_ATTR}="1"><p>Mayor Odette Varga said the plan inside overlay host</p></div>
</body></html>`;

function setup() {
  const { document } = parseHTML(HTML);
  return { document, body: document.body };
}

const textOf = (el) => el.textContent;

test('normalizeQuote unifies quotes, dashes, whitespace and case', () => {
  assert.equal(normalizeQuote('  “Hello,   World” — It’s '), '"hello,world"-it\'s');
});

test('finds a simple quote and wraps it in a mark with inline styles', () => {
  const { body } = setup();
  const res = findQuote(body, 'Residents of Little Marrow were not consulted', { module: 'fact_spin', color: '#2fb380' });
  assert.ok(res, 'found');
  assert.equal(res.fuzzy, false);
  assert.ok(res.marks.length >= 2, 'spans the <a> boundary -> multiple fragments');
  for (const m of res.marks) {
    assert.equal(m.getAttribute('data-belief-lens'), 'fact_spin');
    assert.match(m.getAttribute('style'), /background/);
  }
  assert.equal(res.marks.map(textOf).join(''), 'Residents of Little Marrow were not consulted');
});

test('matches across inline <em>, curly vs straight quotes, newlines/extra whitespace, em dash', () => {
  const { body } = setup();
  const q = 'said the plan was "a careful, deliberate step" toward fixing the quay - and critics disagreed';
  const res = findQuote(body, q, { module: 'rhetoric' });
  assert.ok(res, 'found');
  assert.equal(res.fuzzy, false);
  const joined = res.marks.map(textOf).join('').replace(/\s+/g, ' ');
  assert.match(joined, /^said the plan was “a careful, deliberate step” toward fixing the quay — and critics disagreed$/);
});

test('case-insensitive and apostrophe-normalized', () => {
  const { body } = setup();
  const res = findQuote(body, "IT'S A SHORT ARTICLE", { module: 'core_claim' });
  assert.ok(res);
  assert.equal(res.marks.map(textOf).join(''), 'It’s a short article');
});

test('quote spanning the heading <em> works', () => {
  const { body } = setup();
  const res = findQuote(body, 'Harbor board approves the plan');
  assert.ok(res);
  assert.equal(res.marks.map(textOf).join(''), 'Harbor board approves the plan');
});

test('does not match inside script/style or the overlay host', () => {
  const { body } = setup();
  assert.equal(findQuote(body, 'hidden quote text in script'), null);
  assert.equal(locateQuote(body, 'plan inside overlay host'), null);
  // text that exists both in article and in the host: only the article copy is wrapped
  const res = findQuote(body, 'Mayor Odette Varga said the plan', { module: 'x' });
  assert.ok(res);
  const hostMarks = body.querySelectorAll(`[${HOST_ATTR}] mark`);
  assert.equal(hostMarks.length, 0);
});

test('fuzzy fallback matches the longest run of >= 6 consecutive words', () => {
  const { body } = setup();
  const q = 'Honestly, Residents of Little Marrow were not consulted, sadly and completely';
  const res = findQuote(body, q, { module: 'omissions' });
  assert.ok(res, 'found via fuzzy');
  assert.equal(res.fuzzy, true);
  const joined = res.marks.map(textOf).join('');
  assert.ok(joined.includes('Little Marrow were not'), joined);
  // too short a run -> no match
  assert.equal(findQuote(body, 'Totally unrelated words appear here only Little Marrow'), null);
});

test('returns null for missing, empty and tiny quotes without throwing', () => {
  const { body } = setup();
  assert.equal(findQuote(body, 'this sentence does not occur anywhere in the page'), null);
  assert.equal(findQuote(body, ''), null);
  assert.equal(findQuote(body, undefined), null);
  assert.equal(findQuote(null, 'abc def'), null);
});

test('clearHighlights unwraps all marks and restores the original text structure', () => {
  const { body } = setup();
  const before = body.innerHTML;
  const beforeText = body.textContent;
  findQuote(body, 'Residents of Little Marrow were not consulted', { module: 'a' });
  findQuote(body, 'said the plan was "a careful, deliberate step"', { module: 'b' });
  findQuote(body, 'careful', { module: 'c' }); // overlaps an existing highlight
  assert.ok(body.querySelectorAll('mark').length > 3);
  assert.equal(body.textContent, beforeText, 'text unchanged while highlighted');
  clearHighlights(body);
  assert.equal(body.querySelectorAll('mark').length, 0);
  assert.equal(body.textContent, beforeText);
  assert.equal(body.innerHTML, before);
});

test('clearHighlights(root, module) only removes that module’s marks', () => {
  const { body } = setup();
  findQuote(body, 'a short article', { module: 'keep' });
  findQuote(body, 'were not consulted', { module: 'drop' });
  clearHighlights(body, 'drop');
  assert.equal(body.querySelectorAll('mark[data-belief-lens="drop"]').length, 0);
  assert.ok(body.querySelectorAll('mark[data-belief-lens="keep"]').length > 0);
});

test('ensureMarks reuses existing highlights for the same module+quote', () => {
  const { body } = setup();
  const a = ensureMarks(body, 'were not consulted', { module: 'reuse' });
  const b = ensureMarks(body, 'were not consulted', { module: 'reuse' });
  assert.ok(a && b);
  assert.strictEqual(a, b);
  assert.equal(body.querySelectorAll('mark[data-belief-lens="reuse"]').length, a.marks.length);
});

test('formatTime and seekVideo', () => {
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(65), '1:05');
  assert.equal(formatTime(3600), '1:00:00');
  assert.equal(formatTime(3725.9), '1:02:05');
  const { document } = parseHTML('<body><video></video></body>');
  const v = document.querySelector('video');
  let played = false;
  v.play = () => {
    played = true;
    return Promise.resolve();
  };
  assert.equal(seekVideo(125, document), true);
  assert.equal(v.currentTime, 125);
  assert.equal(played, true);
  assert.equal(seekVideo(5, parseHTML('<body></body>').document), false);
});
