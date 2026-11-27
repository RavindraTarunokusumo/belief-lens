import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { detect, detectAsync } from '../../extension/src/extract/detect.js';
import { extractArticle } from '../../extension/src/extract/article.js';

const SENTENCE =
  'The committee reviewed the proposal at length and several members raised concerns about the cost, the timeline and the lack of independent oversight in the plan. ';

function para(n) {
  return `<p>${SENTENCE.repeat(n)}</p>`;
}

function articleHtml(paragraphs) {
  return `<!doctype html><html lang="en"><head>
    <title>Council weighs new transit plan</title>
    <meta property="og:site_name" content="Daily Example">
    <meta name="author" content="Jane Reporter">
    <meta property="article:published_time" content="2024-05-01T10:30:00Z">
  </head><body>
    <nav><a href="/">Home</a> <a href="/news">News</a></nav>
    <article>
      <h1>Council weighs new transit plan</h1>
      <p class="byline">By Jane Reporter</p>
      <time datetime="2024-05-01T10:30:00Z">May 1</time>
      ${Array.from({ length: paragraphs }, () => para(2)).join('\n')}
    </article>
    <footer>Copyright</footer>
  </body></html>`;
}

function makeDoc(html, url = 'https://example.com/news/transit') {
  const { document } = parseHTML(html);
  return { document, loc: new URL(url) };
}

test('detect: long article gets a min-read label', () => {
  const { document, loc } = makeDoc(articleHtml(12));
  const d = detect(document, loc);
  assert.ok(d, 'expected detection');
  assert.equal(d.kind, 'article');
  assert.match(d.label, /^Article · \d+ min read$/);
  const minutes = Number(d.label.match(/(\d+) min/)[1]);
  assert.ok(minutes >= 3 && minutes <= 8, `minutes=${minutes}`);
});

test('detect: short page returns null', () => {
  const { document, loc } = makeDoc(articleHtml(2));
  assert.equal(detect(document, loc), null);
});

test('detect: non-article page returns null', () => {
  const { document, loc } = makeDoc(
    '<html><body><div><a href="/a">a</a> <a href="/b">b</a></div></body></html>',
  );
  assert.equal(detect(document, loc), null);
});

test('detect: YouTube watch page without bridge data is null; non-watch is null', async () => {
  const { document } = makeDoc('<html><body></body></html>');
  assert.equal(detect(document, new URL('https://www.youtube.com/watch?v=abc')), null);
  assert.equal(detect(document, new URL('https://www.youtube.com/')), null);
  assert.equal(await detectAsync(document, new URL('https://www.youtube.com/feed')), null);
});

test('detectAsync matches detect for articles', async () => {
  const { document, loc } = makeDoc(articleHtml(12));
  assert.deepEqual(await detectAsync(document, loc), detect(document, loc));
});

test('extractArticle: metadata, paragraphs, word count', () => {
  const { document } = makeDoc(articleHtml(12));
  const s = extractArticle(document, { url: 'https://example.com/news/transit' });
  assert.equal(s.kind, 'article');
  assert.equal(s.url, 'https://example.com/news/transit');
  assert.match(s.title, /Council weighs new transit plan/);
  assert.equal(s.siteName, 'Daily Example');
  assert.match(s.byline, /Jane Reporter/);
  assert.equal(s.publishedTime, '2024-05-01T10:30:00.000Z');
  assert.equal(s.lang, 'en');
  assert.deepEqual(s.segments, []);
  assert.equal(s.durationSec, 0);

  const paras = s.text.split('\n\n');
  assert.ok(paras.length >= 12, `paragraphs=${paras.length}`);
  assert.ok(paras.some((p) => p.startsWith('The committee reviewed')));
  assert.ok(!s.text.includes('Copyright'));
  assert.ok(s.wordCount > 400);
  assert.equal(s.wordCount, s.text.match(/\S+/g).length);
});

test('extractArticle does not mutate the live document', () => {
  const { document } = makeDoc(articleHtml(12));
  const before = document.documentElement.outerHTML;
  extractArticle(document, { url: 'https://example.com/x' });
  assert.equal(document.documentElement.outerHTML, before);
});
