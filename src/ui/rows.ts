// The two lists: what you're sending and what you were sent.
import type { InBundle, InNote, Problem } from '../transfer/inbox.ts';
import type { OutBundle, OutNote } from '../transfer/outbox.ts';
import type { ShelfBundle } from '../transfer/shelf.ts';
import { button, copyButton, h, setText } from './dom.ts';
import { icon, kindOf } from './icons.ts';
import type { IconName } from './icons.ts';
import { bytes, count, Speed, timeLeft } from './format.ts';
import { picture } from './picture.ts';

/** Longer lists than this are cut short on the page. */
const LISTED = 500;

export interface Row { element: HTMLLIElement; update(): void }

/** Keeps a list on the page in step with the data, reusing rows so nothing loses focus. */
export class Rows<T extends object> {
  readonly #rows = new Map<T, Row>();
  readonly #list: HTMLElement;
  readonly #make: (item: T) => Row;
  constructor(list: HTMLElement, make: (item: T) => Row) { this.#list = list; this.#make = make; }
  show(items: T[]): void {
    const now = new Set(items);
    for (const [item, row] of this.#rows) if (!now.has(item)) { row.element.remove(); this.#rows.delete(item); }
    for (const item of items) {
      let row = this.#rows.get(item);
      if (!row) { this.#rows.set(item, row = this.#make(item)); this.#list.prepend(row.element); }
      row.update();
    }
  }
}

/** What's under a file: first how it will be checked, then the proof, the same on both devices. */
function fingerprint(folder: boolean, files: () => { path: string; sha256: string | null }[]) {
  const before = h('p', { class: 'check' }, icon('shield'), 'SHA-256 is checked on arrival');
  before.dataset['tip'] = 'Both devices work out the file\'s fingerprint. It\'s only saved if they\'re identical.';
  const proof = h('details', { class: 'proof', hidden: true }, h('summary', {}, icon('shield'), 'Verified with SHA-256', icon('chevron')));
  return {
    parts: [before, proof],
    show(verified: boolean) {
      before.hidden = verified;
      if (!verified || !proof.hidden) return;
      proof.hidden = false;
      const list = files();
      proof.append(
        h('p', {}, 'Identical on both devices, down to the last bit.'),
        h('ul', {}, ...list.slice(0, LISTED).map((f) => h('li', {}, folder && h('span', {}, f.path), h('code', {}, f.sha256 ?? ''), copyButton('Copy SHA-256', () => f.sha256 ?? '', 'icon-button')))),
      );
    },
  };
}
export function frame(name: string, kind: IconName) {
  const title = h('p', { class: 'item__name', title: name, dir: 'auto' }, name);
  const note = h('p', { class: 'item__note' });
  const actions = h('div', { class: 'item__actions' });
  const tile = h('span', { class: 'tile' }, icon(kind));
  const progress = h('progress', { class: 'item__progress', max: 1, value: 0, hidden: true, aria: { label: `Progress of ${name}` } });
  const element = h('li', { class: 'item' }, tile, h('div', { class: 'item__text' }, title, note), actions, progress);
  return { element, tile, note, actions, progress };
}
export const iconFor = (b: ShelfBundle | OutBundle | InBundle): IconName => (b.info.folder ? 'folder' : kindOf(b.info.name));
export const contents = (b: ShelfBundle | OutBundle | InBundle) => (b.info.folder ? `${count(b.info.count, 'file')}, ` : '') + bytes(b.info.size);
/** What's in a folder, to look through before downloading it. */
export function inside(bundle: ShelfBundle | OutBundle | InBundle) {
  const list = h('ul');
  const all = h('details', { class: 'proof inside' }, h('summary', {}, icon('files'), 'See what\'s inside', icon('chevron')), list);
  /** Only once somebody looks, because a folder can have thousands of files, and only when all of them are known. */
  const fill = () => {
    if (!all.open || list.childElementCount || bundle.files.length < bundle.info.count) return;
    const top = `${bundle.info.name}/`;
    list.replaceChildren(
      ...bundle.files.slice(0, LISTED).map(({ info }) => h('li', {}, h('bdi', {}, info.path.startsWith(top) ? info.path.slice(top.length) : info.path), h('small', {}, bytes(info.size)))),
      ...(bundle.files.length > LISTED ? [h('li', {}, `and ${count(bundle.files.length - LISTED, 'more file')}`)] : []),
    );
  };
  all.addEventListener('toggle', fill);
  return { element: all, fill };
}
/** The address, if that's all the text is. Only web pages: other kinds can run things. */
function address(text: string): string | null {
  if (/\s/.test(text.trim()) || !URL.canParse(text)) return null;
  const url = new URL(text);
  return (url.protocol === 'https:' || url.protocol === 'http:') ? url.href : null;
}
/** Something that's text on both sides. */
export function noteRow(note: OutNote | InNote, received = false, from?: () => string): Row {
  const text = h('p', { class: 'item__said', dir: 'auto' }, note.text);
  const who = from && h('p', { class: 'item__note' });
  const href = received ? address(note.text) : null;
  const open = href && h('a', { class: 'button button--small button--main', href, target: '_blank', rel: 'noopener noreferrer', title: href }, icon('open'), 'Open');
  return { element: h('li', { class: 'item item--note' }, h('span', { class: 'tile' }, icon('text')), who ? h('div', { class: 'item__text' }, text, who) : text, h('div', { class: 'item__actions' }, open, copyButton('Copy', () => note.text, 'button button--small'))), update() { if (who) setText(who, `From ${from()}`); } };
}

export function sentRow(bundle: OutBundle, o: { state: () => 'connected' | 'waiting' | 'ended'; wanted: () => boolean; withdraw: () => void }): Row {
  const { element, tile, note, actions, progress } = frame(bundle.info.name, iconFor(bundle));
  const remove = button('Remove', 'close', o.withdraw, { look: 'icon', about: bundle.info.name });
  const arrived = h('span', { class: 'seal', title: 'Arrived and verified' }, icon('check'));
  actions.append(remove, arrived);
  const check = fingerprint(bundle.info.folder, () => bundle.files.map((f) => ({ path: f.info.path, sha256: f.sha256 })));
  const contained = bundle.info.folder ? inside(bundle) : null;
  element.append(...contained ? [contained.element] : [], ...check.parts);
  if (!bundle.info.folder) void picture(tile, bundle.info.name, bundle.files[0]?.file);
  const speed = new Speed();
  return {
    element,
    update() {
      const at = bundle.files.reduce((n, f) => n + f.confirmed, 0);
      const saved = bundle.files.every((f) => f.saved);
      const begun = !saved && at > 0;
      const moving = begun && o.wanted();
      const rate = moving ? speed.add(at) : 0;
      element.dataset['state'] = saved ? 'verified' : moving ? 'moving' : 'still';
      progress.hidden = !begun;
      progress.value = bundle.info.size ? at / bundle.info.size : 0;
      remove.hidden = saved;
      arrived.hidden = !saved;
      check.show(saved);
      setText(note, bundle.files.some((f) => f.failed) ? 'Couldn\'t be read. Was it moved or changed?'
        : saved ? `${contents(bundle)}, arrived`
        : moving || (begun && at === bundle.info.size) ? moved(at, bundle.info.size, rate)
        : begun ? `${moved(at, bundle.info.size, 0)}, on hold`
        : `${contents(bundle)}, ${{ connected: 'waiting for them to download it', waiting: 'ready to send', ended: 'not sent' }[o.state()]}`);
    },
  };
}
const moved = (at: number, size: number, rate: number) =>
  [`${bytes(at)} of ${bytes(size)}`, rate > 0 ? `${bytes(rate)}/s` : '', rate > 0 ? timeLeft((size - at) / rate) : ''].filter(Boolean).join(', ');

const PROBLEMS: Record<Problem, string> = {
  mismatch: 'What arrived didn\'t match the original, so it was thrown away.',
  gone: 'The sender\'s device can\'t read this any more.',
  full: 'There isn\'t enough free space on this device.',
};

export function receivedRow(bundle: InBundle, o: { download: () => void; pause: () => void; resume: () => void; cancel: () => void; save: () => void; share: (() => void) | null; connected: () => boolean; /** Whose it is, where that isn't obvious. */ from?: () => string }): Row {
  const name = bundle.info.name;
  const { element, tile, note, actions, progress } = frame(name, iconFor(bundle));
  const get = button('Download', 'download', o.download, { look: 'main', about: name });
  const pause = button('Pause', 'pause', o.pause, { look: 'icon', about: name });
  const resume = button('Resume', 'resume', o.resume, { look: 'main', about: name });
  const stop = button('Cancel', 'close', o.cancel, { look: 'icon', about: name });
  const save = button('Save again', 'download', o.save, { about: name });
  const share = o.share && button('Save to phone', 'share', o.share, { look: 'main', about: name });
  actions.append(...[get, resume, pause, stop, share, save].filter((b) => b !== null));
  const check = fingerprint(bundle.info.folder, () => bundle.files.map((f) => ({ path: f.info.path, sha256: f.sha256 })));
  const contained = bundle.info.folder ? inside(bundle) : null;
  element.append(...contained ? [contained.element] : [], ...check.parts);
  let drawn = false;
  const speed = new Speed();
  return {
    element,
    update() {
      contained?.fill();
      const states = new Set(bundle.files.map((f) => f.state));
      const verified = bundle.files.length === bundle.info.count && states.size === 1 && states.has('verified');
      const paused = states.has('paused');
      const moving = !paused && (states.has('receiving') || states.has('checking') || states.has('queued'));
      const at = bundle.files.reduce((n, f) => n + (f.state === 'verified' ? f.info.size : f.written), 0);
      const rate = moving ? speed.add(at) : 0;
      element.dataset['state'] = verified ? 'verified' : bundle.problem ? 'failed' : moving ? 'moving' : 'still';
      get.hidden = verified || moving || paused;
      get.disabled = !o.connected() || bundle.files.length < bundle.info.count;
      setText(get.querySelector('span')!, bundle.problem ? 'Try again' : 'Download');
      pause.hidden = !moving;
      resume.hidden = !paused;
      resume.disabled = !o.connected();
      stop.hidden = !moving && !paused;
      save.hidden = !verified;
      if (share) share.hidden = !verified;
      if (verified && !drawn && !bundle.info.folder) { drawn = true; void picture(tile, name, bundle.files[0]?.blob); }
      progress.hidden = !moving && !paused;
      progress.value = bundle.info.size ? at / bundle.info.size : 0;
      const from = o.from ? `From ${o.from()}, ` : '';
      setText(note, bundle.unsaved ? 'Couldn\'t be saved. Is there enough free space?' : verified ? from + contents(bundle) : bundle.problem ? PROBLEMS[bundle.problem] : moving ? moved(at, bundle.info.size, rate) : paused ? `${moved(at, bundle.info.size, 0)}, paused` : from + contents(bundle));
      check.show(verified);
    },
  };
}
