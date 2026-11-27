import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePartialJson } from '../../extension/src/ui/partial-json.js';

const FULL = {
  content_type: 'Opinion/Editorial',
  tldr: 'A "quoted" summary with \\ backslash, unicode é中 and emoji 😀.\nSecond line.',
  rhetoric_density: 7,
  ratio: -12.5e1,
  flag: true,
  nothing: null,
  recommended_modules: ['assumptions', 'rhetoric'],
  facts: [
    { statement: 'First claim', evidence_type: 'metric', anchor: { quote: 'the council voted 5-2', t: -1 } },
    { statement: 'Second claim', evidence_type: 'document', anchor: { quote: 'filed on "Tuesday"', t: 125 } },
    { statement: 'Third', evidence_type: 'direct_quote', anchor: { quote: '', t: 3600 } },
  ],
  empty_arr: [],
  empty_obj: {},
};
const TEXT = JSON.stringify(FULL, null, 2);

function isPrefixValue(partial, full) {
  // every value in partial must be consistent with the final value (strings are prefixes)
  if (typeof partial === 'string') return typeof full === 'string' && full.startsWith(partial);
  if (Array.isArray(partial)) {
    return Array.isArray(full) && partial.length <= full.length && partial.every((v, i) => isPrefixValue(v, full[i]));
  }
  if (partial && typeof partial === 'object') {
    return (
      full && typeof full === 'object' && Object.keys(partial).every((k) => k in full && isPrefixValue(partial[k], full[k]))
    );
  }
  return true; // numbers/literals: may be mid-token; checked by the final equality test
}

test('full text parses to the same value as JSON.parse', () => {
  assert.deepEqual(parsePartialJson(TEXT), FULL);
  assert.deepEqual(parsePartialJson(JSON.stringify(FULL)), FULL);
});

test('never throws and stays consistent at every truncation point', () => {
  for (let i = 0; i <= TEXT.length; i++) {
    const out = parsePartialJson(TEXT.slice(0, i));
    assert.equal(typeof out, 'object', `at ${i}`);
    assert.ok(out !== null, `at ${i}`);
    assert.ok(isPrefixValue(out, FULL), `inconsistent at ${i}: ${JSON.stringify(out)}`);
  }
});

test('arrays grow monotonically and strings fill in progressively', () => {
  let lastFacts = 0;
  let lastModules = 0;
  let lastTldr = 0;
  for (let i = 0; i <= TEXT.length; i++) {
    const out = parsePartialJson(TEXT.slice(0, i));
    const facts = Array.isArray(out.facts) ? out.facts.length : 0;
    const mods = Array.isArray(out.recommended_modules) ? out.recommended_modules.length : 0;
    const tl = typeof out.tldr === 'string' ? out.tldr.length : 0;
    assert.ok(facts >= lastFacts, `facts shrank at ${i}`);
    assert.ok(mods >= lastModules, `modules shrank at ${i}`);
    assert.ok(tl >= lastTldr, `tldr shrank at ${i}`);
    lastFacts = facts;
    lastModules = mods;
    lastTldr = tl;
  }
  assert.equal(lastFacts, 3);
  assert.equal(lastTldr, FULL.tldr.length);
});

test('partial string values appear mid-stream', () => {
  const out = parsePartialJson('{"content_type":"Analysis","tldr":"The council ap');
  assert.equal(out.content_type, 'Analysis');
  assert.equal(out.tldr, 'The council ap');
});

test('dangling keys, incomplete literals and numbers are dropped', () => {
  assert.deepEqual(parsePartialJson('{"a":1,"b'), { a: 1 });
  assert.deepEqual(parsePartialJson('{"a":1,"b"'), { a: 1 });
  assert.deepEqual(parsePartialJson('{"a":1,"b":'), { a: 1 });
  assert.deepEqual(parsePartialJson('{"a":1,"b":tr'), { a: 1 });
  assert.deepEqual(parsePartialJson('{"a":1,"b":-'), { a: 1 });
  assert.deepEqual(parsePartialJson('{"a":[tru'), { a: [] });
  assert.deepEqual(parsePartialJson('{"a":[1,2,'), { a: [1, 2] });
  assert.deepEqual(parsePartialJson('{"a":"x\\'), { a: 'x' });
  assert.deepEqual(parsePartialJson('{"a":"x\\u00'), { a: 'x' });
  assert.deepEqual(parsePartialJson('{"a":{"b":{"c":["d'), { a: { b: { c: ['d'] } } });
});

test('strips leading ```json fence and tolerates trailing fence', () => {
  assert.deepEqual(parsePartialJson('```json\n{"a": 1, "b": "x'), { a: 1, b: 'x' });
  assert.deepEqual(parsePartialJson('```\n{"a": 1}\n```'), { a: 1 });
});

test('garbage and non-string inputs return an object and never throw', () => {
  for (const bad of ['', '   ', 'null', 'hello', '}{', '{"a" 1}', '{"a":}', '[', undefined, null, 42, {}, '\u0000']) {
    const out = parsePartialJson(bad);
    assert.equal(typeof out, 'object');
    assert.ok(out !== null);
  }
  assert.deepEqual(parsePartialJson('{"a":1} trailing junk'), { a: 1 });
  assert.deepEqual(parsePartialJson('{"__proto__":{"x":1},"a":1}'), { a: 1 });
});
