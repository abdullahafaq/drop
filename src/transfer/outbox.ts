// Everything this device offers. The other side asks for files, from any point, and gets them in order.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { TRANSFER } from '../shared/config.ts';
import { batches, encodeChunk } from './protocol.ts';
import type { BundleInfo, FileInfo, Message, Want } from './protocol.ts';
import { cleanName, cleanPath, unique } from './names.ts';

/** The connection, as far as sending goes. */
export interface Wire {
  send(message: Message): Promise<boolean>;
  sendChunk(chunk: ReturnType<typeof encodeChunk>): Promise<boolean>;
  /** Waits until bulk data may be sent; false once the connection is over. */
  clear(): Promise<boolean>;
  readonly window: number;
}

export interface Picked { path: string; file: File }
export interface OutFile { info: FileInfo; file: File; confirmed: number; saved: boolean; sha256: string | null; failed: boolean }
export interface OutBundle { info: BundleInfo; files: OutFile[]; at: number }
export interface OutNote { id: number; text: string; at: number }

interface Stream extends Want { at: number; confirmed: number; wake: (() => void) | null }
interface Hashing { hash: ReturnType<typeof sha256.create>; at: number }

export class Outbox {
  readonly bundles = new Map<number, OutBundle>();
  readonly notes = new Map<number, OutNote>();
  readonly #files = new Map<number, OutFile>();
  readonly #hashing = new Map<number, Hashing>();
  readonly #streams = new Map<number, Stream>();
  #ids = 0;
  #version = -1;
  readonly #wire: Wire;
  readonly #changed: () => void;

  constructor(wire: Wire, changed: () => void) { this.#wire = wire; this.#changed = changed; }

  get busy(): boolean { return this.#streams.size > 0; }
  /** Whether the other device is asking for any of these files right now. */
  wanted(bundle: OutBundle): boolean { return bundle.files.some((f) => this.#streams.has(f.info.id)); }

  add(name: string, folder: boolean, picked: Picked[]): OutBundle {
    const paths = unique(picked.map((p) => cleanPath(p.path)));
    const id = ++this.#ids;
    const files = picked.map(({ file }, i): OutFile => ({
      info: { id: ++this.#ids, bundle: id, path: paths[i] ?? 'file', size: file.size, modified: Math.max(0, Math.floor(file.lastModified)) },
      file, confirmed: 0, saved: false, sha256: null, failed: false,
    }));
    const info: BundleInfo = { id, name: cleanName(name), folder, count: files.length, size: files.reduce((n, f) => n + f.info.size, 0) };
    const bundle: OutBundle = { info, files, at: Date.now() };
    this.bundles.set(id, bundle);
    for (const f of files) this.#files.set(f.info.id, f);
    void this.#offer(bundle);
    this.#changed();
    return bundle;
  }
  say(text: string): void {
    const note: OutNote = { id: ++this.#ids, text, at: Date.now() };
    this.notes.set(note.id, note);
    void this.#wire.send({ t: 'note', id: note.id, text });
    this.#changed();
  }
  withdraw(id: number): void {
    for (const f of this.bundles.get(id)?.files ?? []) { this.#files.delete(f.info.id); this.#hashing.delete(f.info.id); this.#stop(f.info.id); }
    this.bundles.delete(id);
    void this.#wire.send({ t: 'withdraw', bundle: id });
    this.#changed();
  }

  /** The other device is a freshly opened page: it has nothing yet. */
  forget(): void {
    for (const id of this.#streams.keys()) this.#stop(id);
    this.#version = -1;
    for (const f of this.#files.values()) { f.confirmed = 0; f.saved = false; }
  }
  /** Says everything again after messages may have been lost. Repeats do no harm. */
  async resync(): Promise<void> {
    for (const note of this.notes.values()) await this.#wire.send({ t: 'note', id: note.id, text: note.text });
    for (const bundle of this.bundles.values()) await this.#offer(bundle);
  }
  async #offer({ info, files }: OutBundle) {
    for (const batch of batches(files.map((f) => f.info))) if (!(await this.#wire.send({ t: 'offer', bundle: info, files: batch }))) return;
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
    // Nobody can have more than was sent, and the hash has to see every byte in order.
    const from = Math.min(want.from, f.sha256 ? f.info.size : this.#hashing.get(want.id)?.at ?? 0);
    const stream: Stream = { ...want, at: from, confirmed: from, wake: null };
    this.#streams.set(want.id, stream);
    f.failed = false;
    void this.#pump(f, stream).catch(() => {
      if (this.#streams.get(want.id) !== stream) return;
      this.#stop(want.id);
      f.failed = true;
      void this.#wire.send({ t: 'gone', id: want.id });
      this.#changed();
    });
  }

  async #pump(f: OutFile, s: Stream) {
    const { id, size } = f.info;
    const live = () => this.#streams.get(id) === s;
    if (f.file.size !== size) throw new Error('changed');
    while (s.at < size) {
      if (!(await this.#wire.clear()) || !live()) return;
      // A read fails if the file was changed or deleted since it was picked.
      const block = new Uint8Array(await f.file.slice(s.at, Math.min(size, s.at + TRANSFER.chunk * TRANSFER.chunksPerRead)).arrayBuffer());
      if (!block.length) throw new Error('changed');
      if (!live()) return;
      this.#hash(f, s.at, block);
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
    if (size === 0) this.#hash(f, 0, new Uint8Array());
    if (f.sha256) await this.#wire.send({ t: 'done', id, turn: s.turn, sha256: f.sha256 });
  }

  /** Adds bytes to the file's SHA-256, skipping any it has seen already. */
  #hash(f: OutFile, at: number, block: Uint8Array) {
    if (f.sha256) return;
    let h = this.#hashing.get(f.info.id);
    if (!h) this.#hashing.set(f.info.id, h = { hash: sha256.create(), at: 0 });
    if (at + block.length > h.at) { h.hash.update(block.subarray(h.at - at)); h.at = at + block.length; }
    if (h.at === f.info.size) { f.sha256 = bytesToHex(h.hash.digest()); this.#hashing.delete(f.info.id); }
  }
}
