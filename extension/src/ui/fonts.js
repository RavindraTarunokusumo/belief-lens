// DESIGN.md three-voice type stack (Geist / Instrument Serif / JetBrains Mono), bundled as bytes.
// @font-face inside a shadow root is ignored by Chrome, so faces are registered on the document's
// FontFaceSet under private family names ("BL …") that can never clash with a host page's fonts.
// Bundling the bytes means no web_accessible_resources, no page-CSP font-src exposure, no requests.
import geist from '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2';
import serif from '@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2';
import serifItalic from '@fontsource/instrument-serif/files/instrument-serif-latin-400-italic.woff2';
import mono from '@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2';

const LATIN =
  'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';

const FACES = [
  ['BL Geist', geist, { weight: '100 900', style: 'normal' }],
  ['BL Instrument Serif', serif, { weight: '400', style: 'normal' }],
  ['BL Instrument Serif', serifItalic, { weight: '400', style: 'italic' }],
  ['BL JBMono', mono, { weight: '100 800', style: 'normal' }],
];

let registered = false;

/** Idempotent; a no-op where the FontFace API is missing (tests) or the page refuses it. */
export function ensureFonts(doc = globalThis.document) {
  if (registered) return;
  registered = true;
  try {
    const FF = globalThis.FontFace;
    const set = doc && doc.fonts;
    if (typeof FF !== 'function' || !set || typeof set.add !== 'function') return;
    for (const [family, bytes, desc] of FACES) {
      if (!bytes || !bytes.byteLength) continue;
      try {
        const face = new FF(family, bytes, { ...desc, display: 'swap', unicodeRange: LATIN });
        set.add(face);
        face.load().catch(() => {});
      } catch {
        /* fall back to the system stack */
      }
    }
  } catch {
    /* fall back to the system stack */
  }
}
