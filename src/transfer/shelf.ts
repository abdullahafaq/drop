// What this device has to give. In a group everybody's outbox takes from the same shelf, so each file
// gets one number and is hashed once, however many people want it.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { cleanName, cleanPath, unique } from './names.ts';
import { token } from '../crypto/bytes.ts';
import type { InBundle } from './inbox.ts';
import type { BundleInfo, FileInfo } from './protocol.ts';

export interface Picked { path: string; file: File }
/** `file` is null while something from another person is still on its way here; `later` waits for it. */
export interface ShelfFile { info: FileInfo; file: Blob | null; later: Promise<Blob>; print: Print; preview: string | null }
export interface ShelfBundle { info: BundleInfo; files: ShelfFile[]; at: number }
export interface ShelfNote { id: number; text: string; at: number; uid: string; from?: string }

/** A file's SHA-256, worked out while it's being sent. */
export class Print {
  /** How far it has read. Nobody may start reading beyond this. */
  at = 0;
  sha256: string | null = null;
  #hash: ReturnType<typeof sha256.create> | null = sha256.create();
  readonly #size: number;
  constructor(size: number) { this.#size = size; this.#finish(); }

  /** Skips bytes it has seen already. */
  add(at: number, block: Uint8Array): void {
    if (!this.#hash || at + block.length <= this.at) return;
    this.#hash.update(block.subarray(this.at - at));
    this.at = at + block.length;
    this.#finish();
  }
  /** For a file that arrived here and was checked: its fingerprint is known already. */
  know(hash: string): void { this.#hash = null; this.at = this.#size; this.sha256 = hash; }
  #finish() {
    if (this.at !== this.#size || !this.#hash) return;
    this.sha256 = bytesToHex(this.#hash.digest());
    this.#hash = null;
  }
}

export class Shelf {
  readonly bundles = new Map<number, ShelfBundle>();
  readonly notes = new Map<number, ShelfNote>();
  #ids = 0;

  bundle(name: string, folder: boolean, picked: Picked[]): ShelfBundle {
    const paths = unique(picked.map((p) => cleanPath(p.path)));
    const id = ++this.#ids;
    const files = picked.map(({ file }, i): ShelfFile => ({
      info: { id: ++this.#ids, bundle: id, path: paths[i] ?? 'file', size: file.size, modified: Math.max(0, Math.floor(file.lastModified)) },
      file, later: Promise.resolve(file), print: new Print(file.size), preview: null,
    }));
    const info: BundleInfo = { id, name: cleanName(name), folder, count: files.length, size: files.reduce((n, f) => n + f.info.size, 0), uid: token() };
    const bundle: ShelfBundle = { info, files, at: Date.now() };
    this.bundles.set(id, bundle);
    return bundle;
  }
  /** Something another person sent here, to pass on to everybody else. It can be offered before it has arrived. */
  carry(theirs: InBundle, from: string): ShelfBundle {
    const id = ++this.#ids;
    const files = theirs.files.map(({ info }): ShelfFile => {
      let resolve!: (blob: Blob) => void;
      const promise = new Promise<Blob>((r) => { resolve = r; });
      const file: ShelfFile = { info: { ...info, id: ++this.#ids, bundle: id }, file: null, later: promise, print: new Print(info.size), preview: null };
      this.#arrivals.set(file, resolve);
      return file;
    });
    const bundle: ShelfBundle = { info: { ...theirs.info, id, from }, files, at: Date.now() };
    this.bundles.set(id, bundle);
    return bundle;
  }
  readonly #arrivals = new WeakMap<ShelfFile, (blob: Blob) => void>();
  /** It's here now, so whoever asked for it gets it. */
  arrived(file: ShelfFile, blob: Blob, sha256: string): void {
    file.print.know(sha256);
    file.file = blob;
    this.#arrivals.get(file)?.(blob);
  }
  note(text: string, theirs?: { uid: string; from: string }): ShelfNote {
    const note: ShelfNote = { id: ++this.#ids, text, at: Date.now(), uid: theirs?.uid || token(), ...(theirs && { from: theirs.from }) };
    this.notes.set(note.id, note);
    return note;
  }
}
