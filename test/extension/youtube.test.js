import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import {
  pickTrack,
  parseJson3,
  mergeSegments,
  parseTimestamp,
  parseTranscriptDom,
  scrapeTranscriptPanel,
  fetchJson3Segments,
  extractYouTube,
} from '../../extension/src/extract/youtube.js';
import { sanitizeYouTubeData, isSafeCaptionUrl } from '../../extension/src/extract/yt-bridge.js';

const json3 = {
  events: [
    { tStartMs: 0, dDurationMs: 500 }, // window event, no segs
    { tStartMs: 1000, segs: [{ utf8: 'So in' }, { utf8: ' college,', tOffsetMs: 200 }] },
    { tStartMs: 3000, segs: [{ utf8: '\n' }] }, // newline-only
    { tStartMs: 4500, segs: [{ utf8: 'I was a government\nmajor.' }] },
    { tStartMs: 9000, segs: [{ utf8: 'Then things' }] },
    { tStartMs: 12000, segs: [{ utf8: 'changed quickly' }] },
    { tStartMs: 16000, segs: [{ utf8: 'and I never looked back.' }] },
    { tStartMs: 21000, segs: [{ utf8: 'Next chunk begins here' }] },
    { tStartMs: 30000, segs: [{ utf8: 'and goes on' }] },
    { tStartMs: 41000, segs: [{ utf8: 'Final bit' }] },
  ],
};

test('parseJson3 flattens segs and skips empty events', () => {
  const raw = parseJson3(json3);
  assert.equal(raw.length, 8);
  assert.deepEqual(raw[0], { t: 1, text: 'So in college,' });
  assert.equal(raw[1].text, 'I was a government major.');
  assert.deepEqual(parseJson3({}), []);
  assert.deepEqual(parseJson3(null), []);
});

test('mergeSegments builds ~10-20s chunks keeping start times', () => {
  const merged = mergeSegments(parseJson3(json3));
  assert.deepEqual(
    merged.map((s) => s.t),
    [1, 21, 41],
  );
  assert.equal(
    merged[0].text,
    'So in college, I was a government major. Then things changed quickly and I never looked back.',
  );
  assert.equal(merged[1].text, 'Next chunk begins here and goes on');
  assert.equal(merged[2].text, 'Final bit');
  for (const [i, s] of merged.entries()) {
    const next = merged[i + 1];
    if (next) assert.ok(next.t - s.t <= 25);
  }
});

test('pickTrack prefers manual English, then ASR English, then first', () => {
  const asrEn = { languageCode: 'en', kind: 'asr', baseUrl: 'a' };
  const manEn = { languageCode: 'en-GB', kind: '', baseUrl: 'b' };
  const fr = { languageCode: 'fr', kind: '', baseUrl: 'c' };
  assert.equal(pickTrack([fr, asrEn, manEn]), manEn);
  assert.equal(pickTrack([fr, asrEn]), asrEn);
  assert.equal(pickTrack([fr]), fr);
  assert.equal(pickTrack([]), null);
});

test('parseTimestamp handles m:ss and h:mm:ss', () => {
  assert.equal(parseTimestamp('0:12'), 12);
  assert.equal(parseTimestamp(' 1:05 '), 65);
  assert.equal(parseTimestamp('1:02:03'), 3723);
  assert.ok(Number.isNaN(parseTimestamp('soon')));
  assert.ok(Number.isNaN(parseTimestamp('')));
});

const NEW_DOM = `<html><body>
<ytd-engagement-panel-section-list-renderer>
  <transcript-segment-view-model class="ytwTranscriptSegmentViewModelHost">
    <div aria-hidden="true" class="ytwTranscriptSegmentViewModelTimestamp">0:12</div>
    <div class="ytwTranscriptSegmentViewModelTimestampA11yLabel">12 seconds</div>
    <span class="ytAttributedStringHost ytAttributedStringHostSmall" role="text">So in college, I was a government major...</span>
  </transcript-segment-view-model>
  <transcript-segment-view-model class="ytwTranscriptSegmentViewModelHost">
    <div aria-hidden="true" class="ytwTranscriptSegmentViewModelTimestamp">1:02:03</div>
    <div class="ytwTranscriptSegmentViewModelTimestampA11yLabel">1 hour, 2 minutes, 3 seconds</div>
    <span class="ytAttributedStringHost" role="text">  and  then
      everything changed.  </span>
  </transcript-segment-view-model>
</ytd-engagement-panel-section-list-renderer>
</body></html>`;

test('parseTranscriptDom reads the new transcript-segment-view-model markup', () => {
  const { document } = parseHTML(NEW_DOM);
  assert.deepEqual(parseTranscriptDom(document), [
    { t: 12, text: 'So in college, I was a government major...' },
    { t: 3723, text: 'and then everything changed.' },
  ]);
});

test('parseTranscriptDom falls back to legacy ytd-transcript-segment-renderer', () => {
  const { document } = parseHTML(`<html><body>
    <ytd-transcript-segment-renderer>
      <div class="segment-timestamp">0:05</div>
      <yt-formatted-string class="segment-text">Legacy text</yt-formatted-string>
    </ytd-transcript-segment-renderer></body></html>`);
  assert.deepEqual(parseTranscriptDom(document), [{ t: 5, text: 'Legacy text' }]);
});

test('scrapeTranscriptPanel returns already-rendered segments without clicking', async () => {
  const { document } = parseHTML(NEW_DOM);
  const segs = await scrapeTranscriptPanel(document, { timeoutMs: 50 });
  assert.equal(segs.length, 2);
});

test('scrapeTranscriptPanel clicks "Show transcript" and waits for segments', async () => {
  const { document } = parseHTML(`<html><body>
    <ytd-video-description-transcript-section-renderer>
      <button aria-label="Show transcript">Show transcript</button>
    </ytd-video-description-transcript-section-renderer>
    <div id="panel"></div></body></html>`);
  const btn = document.querySelector('button');
  let clicked = 0;
  btn.click = () => {
    clicked++;
    setTimeout(() => {
      document.getElementById('panel').innerHTML = `
        <transcript-segment-view-model>
          <div class="ytwTranscriptSegmentViewModelTimestamp">0:03</div>
          <span role="text">Hello there</span>
        </transcript-segment-view-model>`;
    }, 30);
  };
  const segs = await scrapeTranscriptPanel(document, { timeoutMs: 2000 });
  assert.equal(clicked, 1);
  assert.deepEqual(segs, [{ t: 3, text: 'Hello there' }]);
});

test('scrapeTranscriptPanel falls back to button[aria-label*=transcript i]', async () => {
  const { document } = parseHTML(
    '<html><body><button aria-label="SHOW TRANSCRIPT">x</button></body></html>',
  );
  let clicked = 0;
  document.querySelector('button').click = () => clicked++;
  const segs = await scrapeTranscriptPanel(document, { timeoutMs: 100 });
  assert.equal(clicked, 1);
  assert.deepEqual(segs, []);
});

const track = { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en', languageCode: 'en', kind: '' };
const resp = (body, ok = true) => ({ ok, text: async () => body });

test('fetchJson3Segments: empty body (PO-token gated) is a failure', async () => {
  assert.deepEqual(await fetchJson3Segments(track, async () => resp('')), []);
  assert.deepEqual(await fetchJson3Segments(track, async () => resp('not json')), []);
  assert.deepEqual(await fetchJson3Segments(track, async () => resp('{}', false)), []);
  assert.deepEqual(
    await fetchJson3Segments({ ...track, baseUrl: 'https://evil.example/x' }, async () => {
      throw new Error('must not fetch');
    }),
    [],
  );
});

test('fetchJson3Segments requests fmt=json3', async () => {
  let requested;
  const segs = await fetchJson3Segments(track, async (u) => {
    requested = u;
    return resp(JSON.stringify(json3));
  });
  assert.ok(new URL(requested).searchParams.get('fmt') === 'json3');
  assert.equal(segs.length, 8);
});

test('extractYouTube: empty json3 falls back to DOM scraping and builds a video Source', async () => {
  const { document } = parseHTML(NEW_DOM);
  const s = await extractYouTube({
    doc: document,
    fetchImpl: async () => resp(''),
    getData: async () => ({
      videoId: 'abc',
      title: 'A Talk',
      author: 'Speaker',
      lengthSeconds: 600,
      publishDate: '2023-03-04',
      captionTracks: [track],
    }),
    scrapeTimeoutMs: 100,
  });
  assert.equal(s.kind, 'video');
  assert.equal(s.url, 'https://www.youtube.com/watch?v=abc');
  assert.equal(s.title, 'A Talk');
  assert.equal(s.byline, 'Speaker');
  assert.equal(s.siteName, 'YouTube');
  assert.equal(s.durationSec, 600);
  assert.equal(s.text, '');
  assert.equal(s.segments[0].t, 12);
  assert.ok(s.wordCount > 5);
  assert.match(s.publishedTime, /^2023-03-04/);
});

test('extractYouTube throws a clear error when nothing works', async () => {
  const { document } = parseHTML('<html><body></body></html>');
  await assert.rejects(
    extractYouTube({
      doc: document,
      fetchImpl: async () => resp(''),
      getData: async () => ({ videoId: 'abc', title: 't', author: '', lengthSeconds: 1, publishDate: '', captionTracks: [track] }),
      scrapeTimeoutMs: 50,
    }),
    /No transcript available/,
  );
});

test('bridge sanitization drops unsafe caption URLs and bad payloads', () => {
  assert.equal(sanitizeYouTubeData(null), null);
  assert.equal(sanitizeYouTubeData({ videoId: 5 }), null);
  const d = sanitizeYouTubeData({
    videoId: 'abc',
    title: 'T',
    lengthSeconds: '90',
    captionTracks: [
      { baseUrl: 'https://www.youtube.com/api/timedtext?x=1', languageCode: 'en', kind: 'asr', name: 'English' },
      { baseUrl: 'https://evil.example/steal', languageCode: 'en' },
      { baseUrl: 'http://www.youtube.com/insecure' },
      null,
    ],
  });
  assert.equal(d.captionTracks.length, 1);
  assert.equal(d.lengthSeconds, 90);
  assert.equal(sanitizeYouTubeData({ videoId: 'bad/id?x=1' }), null);
  assert.ok(isSafeCaptionUrl('https://www.youtube.com/api/timedtext'));
  assert.ok(!isSafeCaptionUrl('https://www.youtube.com/watch?v=abc'));
  assert.ok(!isSafeCaptionUrl('https://user:pass@www.youtube.com/api/timedtext'));
  assert.ok(!isSafeCaptionUrl('https://youtube.com.evil.example/api/timedtext'));
});
