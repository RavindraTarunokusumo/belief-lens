// Article extraction via Mozilla Readability on a clone of the document.
import { Readability } from '@mozilla/readability';

const BLOCKS = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, figcaption';
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const countWords = (s) => (String(s).match(/\S+/g) || []).length;

function meta(doc, selector) {
  const el = doc.querySelector(selector);
  return norm(el?.getAttribute('content'));
}

function toIso(s) {
  const v = norm(s);
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

/** Readability HTML -> paragraphs joined by blank lines. */
export function htmlToParagraphs(doc, html, fallbackText = '') {
  // Parse in an inert document: assigning innerHTML on an element owned by the live page
  // would fetch images and fire inline handlers again.
  const inert = doc.implementation?.createHTMLDocument
    ? doc.implementation.createHTMLDocument('')
    : typeof DOMParser !== 'undefined'
      ? new DOMParser().parseFromString('<!doctype html><body></body>', 'text/html')
      : doc; // non-browser test DOMs without either API
  const box = inert.createElement('div');
  box.innerHTML = html || '';
  const paras = [];
  for (const el of box.querySelectorAll(BLOCKS)) {
    if (el.querySelector(BLOCKS)) continue; // container of other blocks
    const t = norm(el.textContent);
    if (t) paras.push(t);
  }
  const fallbackNorm = norm(fallbackText || box.textContent);
  const joinedLen = paras.join(' ').length;
  if (!paras.length || joinedLen < fallbackNorm.length * 0.6) {
    // text lives in div/br markup: split raw text by line breaks
    const raw = String(fallbackText || box.textContent || '');
    const lines = raw
      .split(/\n+/)
      .map(norm)
      .filter(Boolean);
    if (lines.join(' ').length > joinedLen) return lines.join('\n\n');
  }
  return paras.join('\n\n');
}

export function extractArticle(doc = document, { url } = {}) {
  const pageUrl =
    url || doc.defaultView?.location?.href || doc.location?.href || doc.URL || '';
  const parsed = new Readability(doc.cloneNode(true)).parse();
  if (!parsed || !norm(parsed.textContent)) {
    throw new Error('Could not extract readable article text from this page.');
  }

  const text = htmlToParagraphs(doc, parsed.content, parsed.textContent);
  let host = '';
  try {
    host = new URL(pageUrl).hostname.replace(/^www\./, '');
  } catch {
    // ignore
  }

  const authorMeta = meta(doc, 'meta[name="author"]');
  const articleAuthor = meta(doc, 'meta[property="article:author"]');
  const byline =
    norm(parsed.byline) ||
    authorMeta ||
    (articleAuthor && !/^https?:/i.test(articleAuthor) ? articleAuthor : '');

  const published =
    parsed.publishedTime ||
    meta(doc, 'meta[property="article:published_time"]') ||
    meta(doc, 'meta[itemprop="datePublished"]') ||
    doc.querySelector('time[datetime]')?.getAttribute('datetime') ||
    '';

  return {
    kind: 'article',
    url: pageUrl,
    title: norm(parsed.title) || meta(doc, 'meta[property="og:title"]') || norm(doc.title),
    siteName: norm(parsed.siteName) || meta(doc, 'meta[property="og:site_name"]') || host,
    byline,
    publishedTime: toIso(published),
    lang: norm(parsed.lang || doc.documentElement?.getAttribute('lang')),
    text,
    segments: [],
    durationSec: 0,
    wordCount: countWords(text),
  };
}
