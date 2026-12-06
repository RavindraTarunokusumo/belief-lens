// Phosphor bold icons (closest weight to the 2px-stroke glyph style), imported as strings (esbuild loader: text).
import target from '@phosphor-icons/core/assets/bold/target-bold.svg';
import scales from '@phosphor-icons/core/assets/bold/scales-bold.svg';
import eye from '@phosphor-icons/core/assets/bold/eye-bold.svg';
import binoculars from '@phosphor-icons/core/assets/bold/binoculars-bold.svg';
import megaphone from '@phosphor-icons/core/assets/bold/megaphone-bold.svg';
import arrowRight from '@phosphor-icons/core/assets/bold/arrow-right-bold.svg';
import sidebarSimple from '@phosphor-icons/core/assets/bold/sidebar-simple-bold.svg';
import arrowsInSimple from '@phosphor-icons/core/assets/bold/arrows-in-simple-bold.svg';
import lightning from '@phosphor-icons/core/assets/bold/lightning-bold.svg';
import caretDown from '@phosphor-icons/core/assets/bold/caret-down-bold.svg';
import x from '@phosphor-icons/core/assets/bold/x-bold.svg';
import minus from '@phosphor-icons/core/assets/bold/minus-bold.svg';
import warning from '@phosphor-icons/core/assets/bold/warning-bold.svg';
import checkCircle from '@phosphor-icons/core/assets/bold/check-circle-bold.svg';
import article from '@phosphor-icons/core/assets/bold/article-bold.svg';
import playCircle from '@phosphor-icons/core/assets/bold/play-circle-bold.svg';
import arrowClockwise from '@phosphor-icons/core/assets/bold/arrow-clockwise-bold.svg';
import quotes from '@phosphor-icons/core/assets/bold/quotes-bold.svg';
import clock from '@phosphor-icons/core/assets/bold/clock-bold.svg';
import magnifyingGlass from '@phosphor-icons/core/assets/bold/magnifying-glass-bold.svg';
import arrowUpRight from '@phosphor-icons/core/assets/bold/arrow-up-right-bold.svg';
import moon from '@phosphor-icons/core/assets/bold/moon-bold.svg';
import sun from '@phosphor-icons/core/assets/bold/sun-bold.svg';

const ICONS = {
  'sidebar-simple': sidebarSimple,
  'arrows-in-simple': arrowsInSimple,
  target,
  scales,
  eye,
  binoculars,
  megaphone,
  'arrow-right': arrowRight,
  lightning,
  'caret-down': caretDown,
  x,
  minus,
  warning,
  'check-circle': checkCircle,
  article,
  'play-circle': playCircle,
  'arrow-clockwise': arrowClockwise,
  quotes,
  clock,
  'magnifying-glass': magnifyingGlass,
  'arrow-up-right': arrowUpRight,
  moon,
  sun,
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const SAFE_SVG_TAGS = new Set(['svg', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'g']);

/** Build an SVG element from a bundled Phosphor SVG string without using innerHTML. */
function buildSvgNode(raw) {
  if (typeof DOMParser === 'function') {
    const parsed = new DOMParser().parseFromString(raw, 'image/svg+xml');
    const root = parsed && parsed.documentElement;
    if (root && root.tagName.toLowerCase() === 'svg' && !parsed.querySelector('parsererror')) {
      return typeof document.importNode === 'function' ? document.importNode(root, true) : root;
    }
  }
  // Fallback for lightweight DOMs (e.g. linkedom unit tests without global DOMParser).
  const el = (tag) => (typeof document.createElementNS === 'function' ? document.createElementNS(SVG_NS, tag) : document.createElement(tag));
  const svg = el('svg');
  const open = /<svg\b([^>]*)>/i.exec(raw);
  if (open) {
    for (const [, k, v] of open[1].matchAll(/([a-zA-Z_:][\w:.-]*)\s*=\s*"([^"]*)"/g)) svg.setAttribute(k, v);
  }
  for (const [, tag, attrs] of raw.matchAll(/<([a-zA-Z]+)\b([^>]*?)\s*\/>/g)) {
    if (!SAFE_SVG_TAGS.has(tag.toLowerCase()) || tag.toLowerCase() === 'svg') continue;
    const child = el(tag.toLowerCase());
    for (const [, k, v] of attrs.matchAll(/([a-zA-Z_:][\w:.-]*)\s*=\s*"([^"]*)"/g)) child.setAttribute(k, v);
    svg.appendChild(child);
  }
  return svg;
}

/** Returns a <span class="icon"> holding the SVG (currentColor). */
export function icon(name, extraClass = '') {
  const span = document.createElement('span');
  span.className = extraClass ? `icon ${extraClass}` : 'icon';
  span.setAttribute('aria-hidden', 'true');
  const svg = ICONS[name];
  if (svg) span.appendChild(buildSvgNode(svg));
  return span;
}

export const ICON_NAMES = Object.keys(ICONS);
