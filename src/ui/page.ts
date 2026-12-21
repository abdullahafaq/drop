// What both pages start with.
import '@fontsource-variable/archivo/wdth.css';
import '@fontsource-variable/geist/wght.css';
import '@fontsource-variable/geist-mono/wght.css';
import './style.css';
import { fillIcons } from './icons.ts';
import { fillPond } from './pond.ts';
import type { Pond } from './pond.ts';
import { themeSwitch } from './theme.ts';

export function page(): Pond {
  fillIcons();
  themeSwitch();
  return fillPond();
}
