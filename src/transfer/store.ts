// Where received files wait until they're saved: the browser's private disk space where there is any,
// memory otherwise. A worker writes and hashes, so the page stays smooth.
import type { Bytes } from '../crypto/bytes.ts';

export type StoreJob =
  | { t: 'open'; dir: string }
  | { t: 'write'; id: number; at: number; data: Bytes }
  | { t: 'finish'; id: number }
  | { t: 'discard'; id: number };
export type StoreReply =
  | { t: 'ready'; disk: boolean }
  | { t: 'written'; id: number; at: number }
  | { t: 'finished'; id: number; size: number; sha256: string; file: Blob }
  | { t: 'failed'; id: number; full: boolean };

export interface Storage {
  write(id: number, at: number, data: Bytes): void;
  finish(id: number): void;
  discard(id: number): void;
}

const PREFIX = 'drop-';

export class DiskStore implements Storage {
  readonly #worker = new Worker(new URL('./store.worker.ts', import.meta.url), { type: 'module' });
  /** Resolves to false if files have to be kept in memory. */
  readonly ready: Promise<boolean>;
  readonly #dir = `${PREFIX}${crypto.randomUUID()}`;

  constructor(reply: (message: StoreReply) => void) {
    this.ready = new Promise((resolve) => {
      this.#worker.onmessage = ({ data }: MessageEvent<StoreReply>) => { 
        if (data.t === 'ready') { resolve(data.disk); return; }
        const waiting = this.#collecting.get(data.id);
        if (waiting) waiting(data); else if (data.id > 0) reply(data);
      };
    });
    // While this tab holds the lock, other tabs leave its files alone.
    void navigator.locks?.request(this.#dir, () => new Promise(() => {}));
    void clearLeftovers(this.#dir);
    this.#post({ t: 'open', dir: this.#dir });
  }
  #post(job: StoreJob, move: Transferable[] = []) { this.#worker.postMessage(job, move); }
  write(id: number, at: number, data: Bytes) { this.#post({ t: 'write', id, at, data }, [data.buffer]); }
  finish(id: number) { this.#post({ t: 'finish', id }); }
  discard(id: number) { this.#post({ t: 'discard', id }); }

  #collected = 0;
  readonly #collecting = new Map<number, (m: StoreReply) => void>();
  /** Writes a stream to private disk space and gives it back as a file, so it never has to fit in memory. */
  async collect(stream: ReadableStream<Bytes>): Promise<Blob> {
    if (!(await this.ready)) return new Response(stream).blob();
    const id = --this.#collected;
    const answer = () => new Promise<StoreReply>((resolve) => { this.#collecting.set(id, resolve); });
    let at = 0;
    try {
      for await (const part of read(stream)) {
        // One write at a time, so a slow disk slows the reading down.
        const { length } = part; // handing it over empties it
        const written = answer();
        this.write(id, at, part);
        if ((await written).t !== 'written') throw new Error('no space');
        at += length;
      }
      const finished = answer();
      this.finish(id);
      const reply = await finished;
      if (reply.t !== 'finished') throw new Error('no space');
      return reply.file;
    } catch (error) { this.discard(id); throw error; } finally { this.#collecting.delete(id); }
  }

  /** Free space in bytes, as far as the browser will say. */
  static async room(): Promise<number> {
    const { quota, usage } = (await navigator.storage?.estimate?.().catch(() => null)) ?? {};
    return quota === undefined ? Infinity : quota - (usage ?? 0);
  }
}

/** The parts of a stream, each in memory of its own so it can be handed to the worker. */
async function* read(stream: ReadableStream<Bytes>): AsyncGenerator<Bytes> {
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    if (value.length) yield value.slice();
  }
}

/** Deletes what tabs that are gone left behind. */
async function clearLeftovers(mine: string) {
  try {
    const root = await navigator.storage.getDirectory();
    const names: string[] = [];
    for await (const name of root.keys()) if (name.startsWith(PREFIX) && name !== mine) names.push(name);
    await Promise.all(names.map((name) => navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
      if (lock) await root.removeEntry(name, { recursive: true });
    })));
  } catch { /* no private disk space here */ }
}
