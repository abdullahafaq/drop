// The other device's half before it's connected: making a link, typing a code, and what went wrong.
import { encode } from 'uqr';
import { ROOM } from '../shared/config.ts';
import type { Invite } from '../crypto/invite.ts';
import type { Ending } from '../net/link.ts';
import { copyButton, h } from './dom.ts';
import { icon } from './icons.ts';
import type { IconName } from './icons.ts';
import { canScan, scanner } from './scan.ts';

export const ENDINGS: Record<Ending, [title: string, what: string]> = {
  'no-room': ['That link has expired', 'Ask for a new link or code. They last 12 hours, or 10 minutes after everyone has left.'],
  full: ['Two devices are already connected', 'Each link joins two devices. Ask for a new one to connect this device.'],
  replaced: ['Opened somewhere else', 'This connection moved to another tab or window.'],
  ended: ['Disconnected', 'Anything you received is still here until you close this page.'],
  rejected: ['That code isn\'t right', 'Check it and try again.'],
  wrong: ['That code isn\'t right', 'Check it with the other person and try again. After three wrong tries the code stops working.'],
  'code-off': ['That code was switched off', 'There were too many wrong tries. Ask for the link instead.'],
  offline: ['Couldn\'t connect', 'Check your internet connection and make sure the other page is still open, then try again.'],
  busy: ['Couldn\'t make a link just now', 'Wait a minute, then try again.'],
  elsewhere: ['One moment', 'Opening the right page.'],
  'group-full': ['This group is full', `Up to ${ROOM.groupGuests} people can join one. Ask to be let in when somebody has left.`],
  locked: ['This group is locked', 'Nobody new can join right now. Ask the person who opened it to unlock it.'],
  removed: ['You were removed from this group', 'Anything you received is still here until you close this page.'],
};

/** Eight boxes for a code, with one ordinary text field on top, so typing, pasting and screen readers just work. */
export function receive(o: { create: () => void; join: (typed: string) => boolean; scanned: (invite: Invite) => void; or?: string; open?: string }): HTMLElement {
  const length = ROOM.nameLength + ROOM.secretLength;
  const input = h('input', { id: 'code', class: 'cells__input', autocomplete: 'off', autocapitalize: 'characters', spellcheck: false, enterKeyHint: 'go', aria: { describedby: 'code-help' } });
  const boxes = Array.from({ length }, () => h('span', { class: 'cell' }));
  const help = h('p', { class: 'hint', id: 'code-help', aria: { live: 'polite' } }, 'The eight letters shown on the other device');
  const lettersIn = () => input.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, length);
  const paint = () => {
    const letters = lettersIn();
    for (const [i, box] of boxes.entries()) { box.textContent = letters.charAt(i); box.classList.toggle('is-next', i === Math.min(letters.length, length - 1)); }
  };
  const go = () => {
    if (o.join(input.value)) return;
    help.textContent = 'That isn\'t a Drop code. They have eight letters and no vowels.';
    help.classList.add('is-wrong');
  };
  input.addEventListener('input', () => {
    help.classList.remove('is-wrong');
    // A whole link works too.
    if (input.value.includes('#')) { go(); return; }
    input.value = lettersIn();
    paint();
    if (input.value.length === length) go();
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  paint();
  const create = h('button', { type: 'button', class: 'button', id: 'create' }, icon('link'), o.open ?? 'Create a link');
  create.addEventListener('click', o.create);
  const scan = canScan() ? h('button', { type: 'button', class: 'button button--main', id: 'scan' }, icon('scan'), 'Scan the QR code') : null;
  const typed = h('div', { class: 'stage__in' },
    h('label', { class: 'stage__title', htmlFor: 'code' }, 'Enter the code'),
    h('div', { class: 'cells cells--in' }, ...split(boxes), input), help,
    ...(scan ? [h('div', { class: 'or' }, h('span', {}, 'or')), scan] : []),
    h('div', { class: 'or' }, h('span', {}, o.or ?? 'or let them open yours')), create);
  const place = h('div', {}, typed);
  scan?.addEventListener('click', () => place.replaceChildren(scanner({ found: o.scanned, close: () => { place.replaceChildren(typed); scan.focus(); } })));
  return place;
}
/** Leaves a gap in the middle, the way codes are read out. */
const split = (boxes: HTMLElement[]) => [...boxes.slice(0, ROOM.nameLength), h('span', { class: 'cells__gap' }, '-'), ...boxes.slice(ROOM.nameLength)];

export function waiting(o: { link: string; code: string | null; title?: string; hint?: string; share?: string; tries?: string; /** What's waiting to be sent, so people see that it was added. */ ready?: string }): HTMLElement {
  const share = 'share' in navigator ? h('button', { type: 'button', class: 'button' }, icon('share'), 'Share') : null;
  share?.addEventListener('click', () => { navigator.share({ title: 'Drop', text: o.share ?? 'Open this to connect with me on Drop', url: o.link }).catch(() => { /* closed */ }); });
  return h('div', { class: 'stage__in invite' },
    o.ready ? h('p', { class: 'ready' }, icon('check'), `${o.ready} ready to send`) : null,
    qr(o.link),
    h('div', { class: 'invite__text' },
      h('p', { class: 'stage__title' }, o.title ?? 'Open this on the other device'),
      h('p', { class: 'hint' }, o.hint ?? 'Scan the code with its camera, or send the link.'),
      h('div', { class: 'row' }, copyButton('Copy link', () => o.link, 'button button--main'), share),
      o.code ? h('div', { class: 'spoken' }, h('p', { class: 'hint' }, 'Or type this at ', h('b', {}, location.host)),
        h('div', { class: 'cells' }, h('p', { class: 'cells code' }, ...split([...o.code.replace('-', '')].map((c) => h('span', { class: 'cell' }, c)))), copyButton('Copy code', () => o.code ?? '', 'icon-button')))
        : h('p', { class: 'hint' }, `The short code was switched off after ${o.tries ?? 'three'} wrong tries. The link still works.`)));
}
/** Our mark, on the same 64×64 grid as public/icon.svg. */
const MARK = 'M10 6h20c15 0 26 11 26 26S45 58 30 58H10zM30 16.500s-11 11.800-11 20a11 11 0 0 0 22 0c0-8.200-11-20-11-20z';

/** A QR code in our own style: round dots, soft corners and the mark in the middle. A quarter of it
 *  may be missing and it still reads; the mark hides about 5%. */
function qr(text: string): HTMLElement {
  const { size, data } = encode(text, { ecc: 'Q', border: 0 });
  const NS = 'http://www.w3.org/2000/svg';
  const draw = (d: string, o: Record<string, string> = {}) => {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    for (const [key, value] of Object.entries(o)) path.setAttribute(key, value);
    return path;
  };
  const middle = size / 2;
  const clear = Math.round(size * 0.11) + 0.5;
  const isEye = (x: number, y: number) => (x < 7 && (y < 7 || y >= size - 7)) || (x >= size - 7 && y < 7);
  const isMark = (x: number, y: number) => Math.abs(x + 0.5 - middle) < clear && Math.abs(y + 0.5 - middle) < clear;
  let dots = '';
  for (const [y, line] of data.entries()) {
    for (const [x, on] of line.entries()) if (on && !isEye(x, y) && !isMark(x, y)) dots += `M${x + 0.05} ${y + 0.5}a.45 .45 0 1 0 .9 0a.45 .45 0 1 0-.9 0`;
  }
  /** A rounded square, drawn from its corner. */
  const soft = (x: number, y: number, s: number, r: number) => `M${x + r} ${y}h${s - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${s - 2 * r}a${r} ${r} 0 0 1-${r} ${r}h-${s - 2 * r}a${r} ${r} 0 0 1-${r}-${r}v-${s - 2 * r}a${r} ${r} 0 0 1 ${r}-${r}z`;
  const corners = [[0, 0], [size - 7, 0], [0, size - 7]] as const;
  const wide = clear * 2 - 1.5;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'QR code with the link');
  svg.append(
    draw(dots),
    draw(corners.map(([x, y]) => soft(x, y, 7, 2.1) + soft(x + 1, y + 1, 5, 1.3)).join(''), { 'fill-rule': 'evenodd' }),
    draw(corners.map(([x, y]) => soft(x + 2, y + 2, 3, 0.95)).join(''), { class: 'qr__eye' }),
    draw(MARK, { 'fill-rule': 'evenodd', transform: `translate(${middle - wide / 2} ${middle - wide / 2}) scale(${wide / 64})` }),
  );
  const box = h('div', { class: 'qr' });
  box.append(svg);
  return box;
}

export const message = (name: IconName, title: string, what: string, action?: { label: string; act: () => void; icon?: IconName }): HTMLElement => {
  const button = action && h('button', { type: 'button', class: 'button button--main' }, icon(action.icon ?? 'again'), action.label);
  button?.addEventListener('click', action!.act);
  return h('div', { class: 'stage__in' }, h('span', { class: 'badge' }, icon(name)), h('p', { class: 'stage__title' }, title), h('p', { class: 'hint' }, what), button ?? null);
};
