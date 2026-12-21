// What this device has to give. In a group everybody's outbox takes from the same shelf, so each file
// gets one number and is hashed once, however many people want it.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { cleanName, cleanPath, unique } from './names.ts';
import type { BundleInfo, FileInfo } from './protocol.ts';

export interface Picked { path: string; file: File }
export interface ShelfFile { info: FileInfo; file: File; print: Print }
export interface ShelfBundle { info: BundleInfo; files: ShelfFile[]; at: number }
export interface ShelfNote { id: number; text: string; at: number }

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
      file, print: new Print(file.size),
    }));
    const info: BundleInfo = { id, name: cleanName(name), folder, count: files.length, size: files.reduce((n, f) => n + f.info.size, 0) };
    const bundle: ShelfBundle = { info, files, at: Date.now() };
    this.bundles.set(id, bundle);
    return bundle;
  }
  note(text: string): ShelfNote {
    const note: ShelfNote = { id: ++this.#ids, text, at: Date.now() };
    this.notes.set(note.id, note);
    return note;
  }
}
