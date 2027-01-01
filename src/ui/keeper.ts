// Gets what has arrived off the page and onto the device, the same way on both pages.
import type { Bytes } from '../crypto/bytes.ts';
import type { InBundle } from '../transfer/inbox.ts';
import { byId, setText } from './dom.ts';
import { needsTap, save, share, unshared, wayOf } from './save.ts';

export class Keeper {
  /** Arrived, but not on this device for good yet. */
  readonly unsaved = new Set<InBundle>();
  /** Asked for with a tap, not by auto-download: only then may the share menu open when it arrives. */
  readonly tapped = new WeakSet<InBundle>();
  readonly #collect: (stream: ReadableStream<Bytes>) => Promise<Blob>;
  readonly #changed: () => void;
  constructor(collect: (stream: ReadableStream<Bytes>) => Promise<Blob>, changed: () => void) {
    this.#collect = collect;
    this.#changed = changed;
    byId('keep').addEventListener('click', () => void this.#share(this.#photos));
  }

  /** Photos that wait for a tap. */
  get #photos(): InBundle[] { return [...this.unsaved].filter((b) => wayOf(b) === 'photos'); }

  /** `last`: nothing else is on its way. */
  arrived(bundle: InBundle, last: boolean): void {
    this.unsaved.add(bundle);
    if (!needsTap(bundle)) { void this.save(bundle); return; }
    // Small photos arrive while the tap that asked for them still counts, so that one tap is enough.
    if (last && this.tapped.has(bundle) && !document.hidden && navigator.userActivation?.isActive) void this.#share(wayOf(bundle) === 'photos' ? this.#photos : [bundle]);
  }
  /** Somebody pressed the button in its row. */
  save(bundle: InBundle): Promise<void> { return needsTap(bundle) ? this.#share([bundle]) : this.#write(bundle, false); }
  /** Several that are here already, from one tap. */
  all(bundles: InBundle[]): void {
    for (const b of bundles) { this.unsaved.add(b); if (!needsTap(b)) void this.save(b); }
    const photos = this.#photos;
    if (photos.length) void this.#share(photos);
  }
  zip(bundle: InBundle): Promise<void> { return this.#write(bundle, true); }

  async #write(bundle: InBundle, zipped: boolean) {
    try {
      await save(bundle, this.#collect, zipped);
      this.unsaved.delete(bundle);
      bundle.unsaved = false;
    } catch (error) { bundle.unsaved = true; console.error('Couldn\'t save.', error); }
    this.#changed();
  }
  async #share(bundles: InBundle[]) {
    try {
      if (await share(bundles)) for (const b of bundles) if (!unshared([b])) this.unsaved.delete(b);
    } catch (error) {
      // InvalidStateError: a share menu is open already.
      if (!(error instanceof DOMException && error.name === 'InvalidStateError')) { console.error('Couldn\'t share.', error); for (const b of bundles) await this.#write(b, false); }
    }
    this.#changed();
  }
  /** One button for everything that waits, and one for everything that's offered. */
  draw(offered: InBundle[]): void {
    const gallery = offered.length > 0 && offered.every((b) => wayOf(b) === 'gallery');
    setText(byId('all-label'), gallery ? `Save all ${offered.reduce((n, b) => n + b.info.count, 0)} to Photos` : 'Download all');
    byId('all').classList.toggle('button--main', gallery);
    const photos = this.#photos;
    byId('keep').hidden = photos.length < 2;
    setText(byId('keep-label'), `Save all ${unshared(photos)} to Photos`);
  }
}
