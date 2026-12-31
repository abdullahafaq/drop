// Everything the other device offers, and the downloads. Nothing is fetched until somebody asks for it, and
// nothing counts as received until its SHA-256 matches the sender's.
import { TRANSFER } from '../shared/config.ts';
import type { Storage, StoreReply } from './store.ts';
import type { BundleInfo, Chunk, FileInfo, Message } from './protocol.ts';

export type InState = 'offered' | 'queued' | 'receiving' | 'paused' | 'checking' | 'verified' | 'failed';
export type Problem = 'mismatch' | 'gone' | 'full';
export interface InFile { info: FileInfo; state: InState; at: number; written: number; sha256: string | null; blob: Blob | null; preview: string | null; /** Its name in the store, once it's there for good. */ key?: number }
export interface InBundle { info: BundleInfo; files: InFile[]; at: number; problem: Problem | null; unsaved?: boolean }
export interface InNote { id: number; text: string; at: number; uid: string; from?: string }

/** `key` is the file's name in the store: a fresh one for every try, so leftovers of an earlier one can't mix in. */
interface Active { file: InFile; key: number; turn: number; confirmed: number; expected: string | null }

export class Inbox {
  readonly bundles = new Map<number, InBundle>();
  readonly notes = new Map<number, InNote>();
  readonly #files = new Map<number, InFile>();
  readonly #active = new Map<number, Active>();
  /** Paused halfway: what has arrived so far stays in the store. */
  readonly #held = new Map<number, Active>();
  readonly #keys = new Map<number, Active>();
  #lastKey = 0;
  readonly #freshKey: () => number;
  #queue: InFile[] = [];
  /** Wanted, but the sender doesn't have them itself yet. They don't keep others waiting. */
  readonly #later = new Set<InFile>();
  #unqueue(bundle: number) {
    this.#queue = this.#queue.filter((f) => f.info.bundle !== bundle);
    for (const f of this.#later) if (f.info.bundle === bundle) this.#later.delete(f);
  }
  #version = 0;
  #turns = 0;
  readonly #store: Storage;
  readonly #send: (message: Message) => unknown;
  readonly #changed: () => void;
  readonly #complete: (bundle: InBundle) => void;

  readonly #own: (uid: string) => boolean;

  /** Inboxes that share a store also share where `key`s come from. `own` knows what this device sent itself, which
   *  can come back in a group after the host reloaded. */
  constructor(o: { key?: () => number; own?: (uid: string) => boolean; store: Storage; send: (message: Message) => unknown; changed: () => void; complete: (bundle: InBundle) => void }) {
    this.#store = o.store; this.#send = o.send; this.#changed = o.changed; this.#complete = o.complete;
    this.#own = o.own ?? (() => false);
    this.#freshKey = o.key ?? (() => ++this.#lastKey);
  }

  get busy(): boolean { return this.#active.size > 0 || this.#queue.length > 0 || this.#later.size > 0; }
  /** Includes files that were still queued, which hold nothing yet. */
  get paused(): boolean { return [...this.#files.values()].some((f) => f.state === 'paused'); }

  /** Bytes of everything that's here or on its way, and how much of that still has to arrive. */
  get space(): { held: number; owed: number } {
    let [held, owed] = [0, 0];
    for (const { files } of this.bundles.values()) {
      for (const f of files) if (f.state !== 'offered' && f.state !== 'failed') { held += f.info.size; if (f.state !== 'verified') owed += f.info.size - f.written; }
    }
    return { held, owed };
  }

  download(id: number): void {
    const bundle = this.bundles.get(id);
    if (!bundle || bundle.files.length < bundle.info.count) return;
    bundle.problem = null;
    for (const file of bundle.files) {
      if (file.state !== 'offered' && file.state !== 'failed') continue;
      Object.assign(file, { state: 'queued', at: 0, written: 0 });
      this.#queue.push(file);
    }
    this.#next();
    if (bundle.files.every((f) => f.state === 'verified')) this.#complete(bundle);
  }
  /** Stops asking for more. Files that are only being checked carry on. */
  pause(id: number): void {
    const bundle = this.bundles.get(id);
    if (!bundle) return;
    this.#unqueue(id);
    for (const file of bundle.files) {
      if (file.state !== 'queued' && file.state !== 'receiving') continue;
      file.state = 'paused';
      const a = this.#active.get(file.info.id);
      if (a) { this.#active.delete(file.info.id); this.#held.set(file.info.id, a); }
    }
    this.#next(true);
  }
  resume(id: number): void {
    for (const file of this.bundles.get(id)?.files ?? []) if (file.state === 'paused') { file.state = 'queued'; this.#queue.push(file); }
    this.#next();
  }
  cancel(id: number): void {
    const bundle = this.bundles.get(id);
    if (!bundle) return;
    this.#unqueue(id);
    for (const file of bundle.files) if (file.state !== 'verified' && file.state !== 'failed') this.#reset(file, 'offered');
    this.#next(true);
  }

  /** The other device is a freshly opened page. What was received stays; the rest can't be finished. */
  forget(): void {
    this.#queue = [];
    this.#later.clear();
    for (const [id, bundle] of this.bundles) {
      if (bundle.files.length === bundle.info.count && bundle.files.every((f) => f.state === 'verified')) continue;
      for (const file of bundle.files) { this.#reset(file, 'failed'); this.#files.delete(file.info.id); }
      this.bundles.delete(id);
    }
    // Its numbering starts again, so finished files make room for the new numbers.
    for (const [id, bundle] of this.bundles) if (id >= 0) this.#archive(this.bundles, id, bundle);
    for (const [id, note] of this.notes) if (id >= 0) this.#archive(this.notes, id, note);
    this.#files.clear();
    this.#changed();
  }
  #archived = 0;
  #archive<T extends InBundle | InNote>(map: Map<number, T>, id: number, item: T) {
    map.delete(id);
    const old = --this.#archived;
    if ('info' in item) {
      item.info = { ...item.info, id: old };
      for (const f of item.files) f.info = { ...f.info, bundle: old };
    } else item.id = old;
    map.set(old, item);
  }

  /** Asks again after messages may have been lost. */
  resync(): void {
    const have = [...this.#files.values()].filter((f) => f.state === 'verified').map((f) => f.info.id);
    for (let i = 0; i < have.length; i += 2_000) this.#send({ t: 'have', ids: have.slice(i, i + 2_000) });
    for (const a of this.#active.values()) if (a.expected === null) a.turn = ++this.#turns;
    // "It's here" may have been lost, so ask for these again too.
    this.#queue.unshift(...this.#later);
    this.#later.clear();
    this.#next(true);
  }

  hear(m: Message | (Chunk & { t: 'chunk' })): void {
    switch (m.t) {
      case 'chunk': this.#chunk(m); return;
      case 'offer': this.#offer(m.bundle, m.files); break;
      case 'withdraw': this.#withdraw(m.bundle); break;
      case 'note': this.#note(m); break;
      case 'preview': {
        const f = this.#files.get(m.id);
        if (f && (this.bundles.get(f.info.bundle)?.files.indexOf(f) ?? Infinity) < TRANSFER.previews) f.preview ??= m.data;
        break;
      }
      case 'later': {
        const a = this.#active.get(m.id);
        if (!a || a.turn !== m.turn || a.expected !== null) return;
        this.#active.delete(m.id);
        this.#keys.delete(a.key);
        Object.assign(a.file, { state: 'queued', at: 0, written: 0 });
        this.#later.add(a.file);
        this.#next(true);
        break;
      }
      case 'here': { const f = this.#files.get(m.id); if (f && this.#later.delete(f)) { this.#queue.unshift(f); this.#next(); } break; }
      case 'gone': { const a = this.#active.get(m.id); if (a) this.#fail(a.file, 'gone'); break; }
      case 'done': {
        const a = this.#active.get(m.id);
        if (!a || a.turn !== m.turn) return;
        if (a.file.at !== a.file.info.size) { this.#again(a); return; }
        a.expected = m.sha256;
        a.file.state = 'checking';
        this.#store.finish(a.key);
        break;
      }
      default: return;
    }
    this.#changed();
  }

  /** News from the store. */
  stored(m: StoreReply): void {
    if (m.t === 'ready') return;
    const a = this.#keys.get(m.id);
    if (!a) return;
    const { file } = a;
    const { id } = file.info;
    if (m.t === 'written') {
      file.written = m.at;
      if (m.at - a.confirmed >= TRANSFER.confirmEvery || m.at === file.info.size) {
        a.confirmed = m.at;
        this.#send({ t: 'got', id, turn: a.turn, at: m.at });
      }
    } else if (m.t === 'failed') this.#fail(file, m.full ? 'full' : 'mismatch');
    else if (m.size !== file.info.size || m.sha256 !== a.expected) this.#fail(file, 'mismatch');
    else {
      this.#active.delete(id);
      this.#keys.delete(a.key);
      Object.assign(file, { state: 'verified', sha256: m.sha256, blob: m.file, key: a.key });
      this.#send({ t: 'have', ids: [id] });
      const bundle = this.bundles.get(file.info.bundle);
      this.#next(true);
      if (bundle?.files.every((f) => f.state === 'verified')) this.#complete(bundle);
    }
    this.#changed();
  }

  #note({ id, text, uid, from }: Extract<Message, { t: 'note' }>) {
    if (this.notes.has(id) || (uid && this.#own(uid))) return;
    const known = uid ? [...this.notes.values()].find((n) => n.id < 0 && n.uid === uid && n.text === text) : undefined;
    if (known) { this.notes.delete(known.id); known.id = id; this.notes.set(id, known); return; }
    if (this.notes.size < TRANSFER.bundles) this.notes.set(id, { id, text, at: Date.now(), uid, ...(from !== undefined && { from }) });
  }
  /** Something received before that is offered again, because whoever passes it on had to start over. */
  #known({ uid, count, size }: BundleInfo, files: FileInfo[]): InBundle | undefined {
    return uid ? [...this.bundles.values()].find((b) => b.info.id < 0 && b.info.uid === uid && b.info.count === count && b.info.size === size
      && files.every((f) => b.files.some((x) => x.info.path === f.path && x.info.size === f.size))) : undefined;
  }
  #offer(info: BundleInfo, files: FileInfo[]) {
    if (info.uid && this.#own(info.uid)) return;
    let bundle = this.bundles.get(info.id);
    if (bundle) { if (bundle.info.from !== info.from) bundle.info = info; } else if ((bundle = this.#known(info, files))) {
      this.bundles.delete(bundle.info.id);
      bundle.info = info;
      this.bundles.set(info.id, bundle);
    }
    const have: number[] = [];
    if (!bundle) {
      if (this.bundles.size >= TRANSFER.bundles) return;
      this.bundles.set(info.id, bundle = { info, files: [], at: Date.now(), problem: null });
    }
    for (const f of files) {
      if (this.#files.has(f.id)) continue;
      const old = bundle.files.find((x) => x.info.bundle < 0 && x.info.path === f.path && x.info.size === f.size);
      if (old) { old.info = f; this.#files.set(f.id, old); have.push(f.id); continue; }
      if (bundle.files.length >= bundle.info.count) continue;
      const file: InFile = { info: f, state: 'offered', at: 0, written: 0, sha256: null, blob: null, preview: null };
      this.#files.set(f.id, file);
      bundle.files.push(file);
    }
    if (have.length) this.#send({ t: 'have', ids: have });
    // The space check goes by this, so it has to be true.
    const size = bundle.files.reduce((n, f) => n + f.info.size, 0);
    if (bundle.files.length === bundle.info.count && size !== bundle.info.size) bundle.info = { ...bundle.info, size };
  }
  /** Takes something off the list, whether it has arrived or not. */
  drop(id: number): void { this.#withdraw(id, true); this.#changed(); }
  #withdraw(id: number, always = false) {
    const bundle = this.bundles.get(id);
    if (!bundle || (!always && bundle.files.every((f) => f.state === 'verified'))) return;
    this.#unqueue(id);
    for (const file of bundle.files) { this.#reset(file, 'failed'); this.#files.delete(file.info.id); }
    this.bundles.delete(id);
    this.#next(true);
  }

  #chunk({ id, turn, at, data }: Chunk) {
    const a = this.#active.get(id);
    if (!a || a.turn !== turn || a.expected !== null) return;
    const { file } = a;
    // One went missing, so ask again from there.
    if (at !== file.at) { this.#again(a); return; }
    if (at + data.length > file.info.size) { this.#fail(file, 'mismatch'); return; }
    file.at += data.length;
    this.#store.write(a.key, at, data);
    this.#changed();
  }
  #again(a: Active) { a.turn = ++this.#turns; this.#want(); }
  #reset(file: InFile, state: InState) {
    const a = this.#active.get(file.info.id) ?? this.#held.get(file.info.id);
    if (a?.file === file) { this.#active.delete(file.info.id); this.#held.delete(file.info.id); this.#keys.delete(a.key); this.#store.discard(a.key); }
    if (file.key !== undefined) { this.#store.discard(file.key); delete file.key; }
    Object.assign(file, { state, at: 0, written: 0, blob: null, sha256: null });
  }
  /** One file failing stops its whole bundle, so nobody ends up with half a folder. */
  #fail(file: InFile, problem: Problem) {
    const bundle = this.bundles.get(file.info.bundle);
    if (!bundle) return;
    bundle.problem = problem;
    this.#unqueue(bundle.info.id);
    for (const f of bundle.files) if (f.state !== 'verified') this.#reset(f, 'failed');
    this.#next(true);
  }
  #next(changed = false) {
    while (this.#active.size < TRANSFER.filesAtOnce) {
      const file = this.#queue.shift();
      if (!file) break;
      file.state = 'receiving';
      // One that was paused goes on from where it stopped.
      const active: Active = { ...(this.#held.get(file.info.id) ?? { file, key: this.#freshKey(), confirmed: 0, expected: null }), turn: ++this.#turns };
      this.#held.delete(file.info.id);
      this.#active.set(file.info.id, active);
      this.#keys.set(active.key, active);
      changed = true;
    }
    if (changed) this.#want();
    this.#changed();
  }
  #want() {
    const files = [...this.#active.values()].filter((a) => a.expected === null).map((a) => ({ id: a.file.info.id, turn: a.turn, from: a.file.at }));
    this.#send({ t: 'want', version: ++this.#version, files });
  }
}
