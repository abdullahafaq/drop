// Everything this device offers. The other side asks for files, from any point, and gets them in order.
import { TRANSFER } from '../shared/config.ts';
import { batches, encodeChunk } from './protocol.ts';
import type { BundleInfo, FileInfo, Message, Want } from './protocol.ts';
import { Shelf } from './shelf.ts';
import type { Picked, Print, ShelfBundle, ShelfFile, ShelfNote } from './shelf.ts';
export type { Picked } from './shelf.ts';

/** The connection, as far as sending goes. */
export interface Wire {
  send(message: Message): Promise<boolean>;
  sendChunk(chunk: ReturnType<typeof encodeChunk>): Promise<boolean>;
  /** Waits until bulk data may be sent; false once the connection is over. */
  clear(): Promise<boolean>;
  readonly window: number;
}

export interface OutFile { info: FileInfo; source: ShelfFile; print: Print; readonly preview: string | null; confirmed: number; saved: boolean; readonly sha256: string | null; failed: boolean }
export interface OutBundle { info: BundleInfo; files: OutFile[]; at: number }
export type OutNote = ShelfNote;

const said = ({ id, text, uid, from }: OutNote): Message => ({ t: 'note', id, text, uid, ...(from !== undefined && { from }) });

interface Stream extends Want { at: number; confirmed: number; wake: (() => void) | null }

export class Outbox {
  readonly bundles = new Map<number, OutBundle>();
  readonly notes = new Map<number, OutNote>();
  readonly #files = new Map<number, OutFile>();
  readonly #streams = new Map<number, Stream>();
  #version = -1;
  readonly #wire: Wire;
  readonly #changed: () => void;

  readonly #shelf: Shelf;

  constructor(wire: Wire, changed: () => void, shelf = new Shelf()) { this.#wire = wire; this.#changed = changed; this.#shelf = shelf; }

  get busy(): boolean { return this.#streams.size > 0; }
  /** Whether the other device is asking for any of these files right now. */
  wanted(bundle: OutBundle): boolean { return bundle.files.some((f) => this.#streams.has(f.info.id)); }

  add(name: string, folder: boolean, picked: Picked[]): ShelfBundle {
    const shelved = this.#shelf.bundle(name, folder, picked);
    this.put(shelved);
    return shelved;
  }
  /** Offers something from the shelf. */
  put({ info, files: shelved, at }: ShelfBundle): OutBundle {
    const files = shelved.map((f): OutFile => ({ info: f.info, source: f, print: f.print, confirmed: 0, saved: false, failed: false, get sha256() { return f.print.sha256; }, get preview() { return f.preview; } }));
    const bundle: OutBundle = { info, files, at };
    this.bundles.set(info.id, bundle);
    for (const f of files) this.#files.set(f.info.id, f);
    void this.#offer(bundle);
    this.#changed();
    return bundle;
  }
  say(text: string): void { this.tell(this.#shelf.note(text)); }
  tell(note: OutNote): void {
    this.notes.set(note.id, note);
    void this.#wire.send(said(note));
    this.#changed();
  }
  /** Said again after an interruption, or the other side would go on offering it. */
  readonly #withdrawn = new Set<number>();
  /** Asked for before they were here. */
  readonly #awaited = new Set<number>();
  withdraw(id: number): void {
    for (const f of this.bundles.get(id)?.files ?? []) { this.#files.delete(f.info.id); this.#stop(f.info.id); }
    this.bundles.delete(id);
    this.#withdrawn.add(id);
    void this.#wire.send({ t: 'withdraw', bundle: id });
    this.#changed();
  }

  /** The other device is a freshly opened page: it has nothing yet. */
  forget(): void {
    for (const id of this.#streams.keys()) this.#stop(id);
    this.#version = -1;
    this.#withdrawn.clear();
    this.#awaited.clear();
    for (const f of this.#files.values()) { f.confirmed = 0; f.saved = false; }
  }
  /** Says everything again after messages may have been lost. Repeats do no harm. */
  async resync(): Promise<void> {
    for (const bundle of this.#withdrawn) await this.#wire.send({ t: 'withdraw', bundle });
    for (const note of this.notes.values()) await this.#wire.send(said(note));
    for (const bundle of this.bundles.values()) await this.#offer(bundle);
  }
  /** Says again what a bundle is, after its `from` changed. */
  rename(id: number): void { const b = this.bundles.get(id); if (b) void this.#offer(b, false); }
  /** Sends a file's preview, once there is one. */
  async show(id: number): Promise<void> { const data = this.#files.get(id)?.preview; if (data) await this.#wire.send({ t: 'preview', id, data }); }
  async #offer({ info, files }: OutBundle, previews = true) {
    for (const batch of batches(files.map((f) => f.info))) if (!(await this.#wire.send({ t: 'offer', bundle: info, files: batch }))) return;
    if (previews) for (const f of files.slice(0, TRANSFER.previews)) await this.show(f.info.id);
  }

  hear(m: Message): void {
    if (m.t === 'want') {
      if (m.version <= this.#version) return;
      this.#version = m.version;
      const wanted = new Map(m.files.map((w) => [w.id, w]));
      for (const id of this.#streams.keys()) if (!wanted.has(id)) this.#stop(id);
      for (const w of wanted.values()) if (this.#streams.get(w.id)?.turn !== w.turn) this.#start(w);
    } else if (m.t === 'got') {
      const s = this.#streams.get(m.id);
      const f = this.#files.get(m.id);
      if (!f || !s || s.turn !== m.turn || m.at > s.at) return;
      s.confirmed = Math.max(s.confirmed, m.at);
      f.confirmed = s.confirmed;
      s.wake?.();
    } else if (m.t === 'have') {
      for (const id of m.ids) { const f = this.#files.get(id); if (f) { f.saved = true; f.confirmed = f.info.size; } }
    } else return;
    this.#changed();
  }

  #stop(id: number) { const s = this.#streams.get(id); this.#streams.delete(id); s?.wake?.(); }
  #start(want: Want) {
    this.#stop(want.id);
    const f = this.#files.get(want.id);
    if (!f) { void this.#wire.send({ t: 'gone', id: want.id }); return; }
    const { file } = f.source;
    if (!file) {
      void this.#wire.send({ t: 'later', id: want.id, turn: want.turn });
      if (this.#awaited.has(want.id)) return;
      this.#awaited.add(want.id);
      void f.source.later.then(() => { if (this.#awaited.delete(want.id) && this.#files.has(want.id)) void this.#wire.send({ t: 'here', id: want.id }); });
      return;
    }
    // Nobody can have more than was sent, and the hash has to see every byte in order.
    const from = Math.min(want.from, f.print.at);
    const stream: Stream = { ...want, at: from, confirmed: from, wake: null };
    this.#streams.set(want.id, stream);
    f.failed = false;
    void this.#pump(f, file, stream).catch(() => {
      if (this.#streams.get(want.id) !== stream) return;
      this.#stop(want.id);
      f.failed = true;
      void this.#wire.send({ t: 'gone', id: want.id });
      this.#changed();
    });
  }

  async #pump(f: OutFile, file: Blob, s: Stream) {
    const { id, size } = f.info;
    const live = () => this.#streams.get(id) === s;
    if (file.size !== size) throw new Error('changed');
    while (s.at < size) {
      if (!(await this.#wire.clear()) || !live()) return;
      // A read fails if the file was changed or deleted since it was picked.
      const block = new Uint8Array(await file.slice(s.at, Math.min(size, s.at + TRANSFER.chunk * TRANSFER.chunksPerRead)).arrayBuffer());
      if (!block.length) throw new Error('changed');
      if (!live()) return;
      f.print.add(s.at, block);
      for (let i = 0; i < block.length; i += TRANSFER.chunk) {
        const data = block.subarray(i, i + TRANSFER.chunk);
        while (live() && s.at - s.confirmed > this.#wire.window) await new Promise<void>((resolve) => { s.wake = resolve; });
        if (!(await this.#wire.clear()) || !live()) return;
        const chunk = encodeChunk({ id, turn: s.turn, at: s.at, data });
        s.at += data.length;
        // If this one is lost, the receiver notices the gap or a reset, and asks again.
        await this.#wire.sendChunk(chunk);
        if (!live()) return;
      }
    }
    if (f.sha256) await this.#wire.send({ t: 'done', id, turn: s.turn, sha256: f.sha256 });
  }
}
