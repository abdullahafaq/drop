// The lists only a group has: who's in it, and what everybody was given.
import type { OutBundle } from '../transfer/outbox.ts';
import type { ShelfBundle } from '../transfer/shelf.ts';
import { button, h, setText } from './dom.ts';
import { bytes, count, Speed } from './format.ts';
import { icon } from './icons.ts';
import { picture } from './picture.ts';
import { contents, frame, iconFor, inside } from './rows.ts';
import type { Row } from './rows.ts';

const isPhone = (name: string) => /phone|ipad/i.test(name);

export function personRow(o: { name: () => string; note: () => string; here: () => boolean; remove: () => void }): Row {
  const name = h('p', { class: 'item__name', dir: 'auto' });
  const note = h('p', { class: 'item__note' });
  const tile = h('span', { class: 'tile' });
  const remove = button('Remove', 'remove', o.remove, { look: 'icon' });
  const element = h('li', { class: 'item' }, tile, h('div', { class: 'item__text' }, name, note), h('div', { class: 'item__actions' }, remove));
  let drawn: boolean | null = null;
  return {
    element,
    update() {
      const called = o.name();
      setText(name, called);
      setText(note, o.note());
      remove.setAttribute('aria-label', `Remove: ${called}`);
      element.dataset['state'] = o.here() ? 'here' : 'away';
      if (drawn !== isPhone(called)) { drawn = isPhone(called); tile.replaceChildren(icon(drawn ? 'phone' : 'laptop')); }
    },
  };
}

/** How far one person is with something. */
export interface Progress { name: string; bundle: OutBundle; wanted: boolean }

function progressOf({ bundle, wanted }: Progress) {
  const at = bundle.files.reduce((n, f) => n + f.confirmed, 0);
  const has = bundle.files.every((f) => f.saved);
  const share = `${Math.floor((bundle.info.size ? at / bundle.info.size : 0) * 100)}%`;
  return {
    at, has, moving: !has && wanted, begun: !has && at > 0,
    words: has ? 'has it' : bundle.files.some((f) => f.failed) ? 'couldn\'t get it' : wanted ? share : at > 0 ? `${share}, on hold` : 'not yet',
  };
}

export function sharedRow(bundle: ShelfBundle, o: { people: () => Progress[]; ended: () => boolean; withdraw: () => void }): Row {
  const { element, tile, note, actions, progress } = frame(bundle.info.name, iconFor(bundle));
  const remove = button('Remove', 'close', o.withdraw, { look: 'icon', about: bundle.info.name });
  remove.title = 'Stop offering this';
  const arrived = h('span', { class: 'seal', title: 'Everyone has it, verified' }, icon('check'));
  actions.append(arrived, remove);
  const list = h('ul');
  const who = h('details', { class: 'proof inside who' }, h('summary', {}, icon('people'), 'See who has it', icon('chevron')), list);
  element.append(...bundle.info.folder ? [inside(bundle).element] : [], who);
  if (!bundle.info.folder) void picture(tile, bundle.info.name, bundle.files[0]?.file);
  const speed = new Speed();
  let listed = '';
  return {
    element,
    update() {
      const people = o.people();
      const each = people.map(progressOf);
      const have = each.filter((e) => e.has).length;
      const moving = each.filter((e) => e.moving).length;
      const everyone = people.length > 0 && have === people.length;
      const busy = each.filter((e) => e.begun || e.moving);
      const [at, size] = [busy.reduce((n, e) => n + e.at, 0), busy.length * bundle.info.size];
      const rate = moving ? speed.add(at) : 0;
      element.dataset['state'] = everyone ? 'verified' : moving ? 'moving' : 'still';
      progress.hidden = !busy.length;
      progress.value = size ? at / size : 0;
      arrived.hidden = !everyone;
      remove.hidden = o.ended();
      who.hidden = !people.length;
      const got = everyone ? 'everyone has it' : `${have} of ${people.length} have it`;
      setText(note, bundle.files.some((f) => f.file.size !== f.info.size) || each.some((e) => e.words === 'couldn\'t get it') ? 'Couldn\'t be read. Was it moved or changed?'
        : !people.length ? `${contents(bundle)}, ${o.ended() ? 'not shared any more' : 'ready for whoever joins'}`
        : moving ? `${got}, sending to ${count(moving, 'person').replace('persons', 'people')}${rate > 0 ? `, ${bytes(rate)}/s` : ''}`
        : `${contents(bundle)}, ${got}`);
      const words = people.map((p, i) => [p.name, each[i]?.words ?? '']);
      const now = JSON.stringify(words);
      if (now === listed) return;
      listed = now;
      list.replaceChildren(...words.map(([name = '', state = '']) => h('li', {}, h('bdi', {}, name), h('small', {}, state))));
    },
  };
}
