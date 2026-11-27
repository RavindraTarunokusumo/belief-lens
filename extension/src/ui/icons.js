// Phosphor duotone icons, imported as strings (esbuild loader: text for .svg).
import target from '@phosphor-icons/core/assets/duotone/target-duotone.svg';
import scales from '@phosphor-icons/core/assets/duotone/scales-duotone.svg';
import eye from '@phosphor-icons/core/assets/duotone/eye-duotone.svg';
import binoculars from '@phosphor-icons/core/assets/duotone/binoculars-duotone.svg';
import megaphone from '@phosphor-icons/core/assets/duotone/megaphone-duotone.svg';
import sparkle from '@phosphor-icons/core/assets/duotone/sparkle-duotone.svg';
import lightning from '@phosphor-icons/core/assets/duotone/lightning-duotone.svg';
import caretDown from '@phosphor-icons/core/assets/duotone/caret-down-duotone.svg';
import x from '@phosphor-icons/core/assets/duotone/x-duotone.svg';
import minus from '@phosphor-icons/core/assets/duotone/minus-duotone.svg';
import warning from '@phosphor-icons/core/assets/duotone/warning-duotone.svg';
import checkCircle from '@phosphor-icons/core/assets/duotone/check-circle-duotone.svg';
import article from '@phosphor-icons/core/assets/duotone/article-duotone.svg';
import playCircle from '@phosphor-icons/core/assets/duotone/play-circle-duotone.svg';
import arrowClockwise from '@phosphor-icons/core/assets/duotone/arrow-clockwise-duotone.svg';
import quotes from '@phosphor-icons/core/assets/duotone/quotes-duotone.svg';
import clock from '@phosphor-icons/core/assets/duotone/clock-duotone.svg';

const ICONS = {
  target,
  scales,
  eye,
  binoculars,
  megaphone,
  sparkle,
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
};

/** Returns a <span class="icon"> holding the SVG (currentColor; duotone layer dimmed via CSS). */
export function icon(name, extraClass = '') {
  const span = document.createElement('span');
  span.className = extraClass ? `icon ${extraClass}` : 'icon';
  span.setAttribute('aria-hidden', 'true');
  const svg = ICONS[name];
  if (svg) span.innerHTML = svg;
  return span;
}

export const ICON_NAMES = Object.keys(ICONS);
