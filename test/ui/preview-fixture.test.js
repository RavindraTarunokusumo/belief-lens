// The dev preview's canned anchors must actually exist in the sample article.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { locateQuote } from '../../extension/src/ui/anchors.js';
import { CANNED } from '../../dev/ui-preview/canned.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, '..', '..', 'dev', 'ui-preview', 'index.html'), 'utf8');
const UNFOUND = 'residents were shut out of the process entirely'; // intentionally absent

function* anchors(obj) {
  if (Array.isArray(obj)) for (const v of obj) yield* anchors(v);
  else if (obj && typeof obj === 'object') {
    if (typeof obj.quote === 'string' && 't' in obj) yield obj;
    for (const v of Object.values(obj)) yield* anchors(v);
  }
}

test('every canned anchor quote is found verbatim (no fuzzy) in the sample article', () => {
  const { document } = parseHTML(html);
  let count = 0;
  let unfound = 0;
  for (const a of anchors(CANNED)) {
    count++;
    const hit = locateQuote(document.body, a.quote);
    if (a.quote === UNFOUND) {
      unfound++;
      assert.equal(hit, null, 'intentionally unfound quote must not match');
      continue;
    }
    assert.ok(hit, `not found: ${a.quote}`);
    assert.equal(hit.fuzzy, false, `needs exact match: ${a.quote}`);
  }
  assert.ok(count >= 15);
  assert.equal(unfound, 1);
});

test('canned data covers a quote spanning <em> and one spanning <a>', () => {
  const { document } = parseHTML(html);
  const em = locateQuote(document.body, 'a careful, deliberate step toward fixing a quay that has been crumbling for two decades');
  assert.ok(em.segments.length >= 3, 'spans the <em> boundary');
  const a = locateQuote(document.body, 'the lease amounts to a giveaway of public land that residents will regret for a generation');
  assert.ok(a.segments.length >= 2, 'spans the <a> boundary');
});
