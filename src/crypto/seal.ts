// Sealed messages: AES-256-GCM with a counter. Each direction on each route has its own key, so a counter
// is never reused, and a message that was copied, changed, reordered or replayed is refused.
import { concat } from './bytes.ts';
import type { Bytes } from './bytes.ts';

const COUNTER = 8;
const nonceOf = (counter: Uint8Array): Bytes => concat(new Uint8Array(12 - COUNTER), counter);

/** Runs jobs one after another, in the order they came in. */
export class Queue {
  #tail: Promise<unknown> = Promise.resolve();
  run<T>(job: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(job);
    this.#tail = result.catch(() => {});
    return result;
  }
}

export class Sealer {
  #sent = 0;
  readonly #key: CryptoKey;
  constructor(key: CryptoKey) { this.#key = key; }
  async seal(plain: Bytes): Promise<Bytes> {
    const counter = new Uint8Array(COUNTER);
    new DataView(counter.buffer).setBigUint64(0, BigInt(++this.#sent));
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonceOf(counter) }, this.#key, plain);
    return concat(counter, new Uint8Array(sealed));
  }
}

export class Opener {
  #seen = 0n;
  readonly #key: CryptoKey;
  constructor(key: CryptoKey) { this.#key = key; }
  /** Throws if the message isn't genuine or isn't newer than the last one. */
  async open(frame: Bytes): Promise<Bytes> {
    if (frame.length < COUNTER + 16) throw new Error('too short');
    const counter = frame.subarray(0, COUNTER);
    const n = new DataView(frame.buffer, frame.byteOffset, COUNTER).getBigUint64(0);
    if (n <= this.#seen) throw new Error('replayed');
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonceOf(counter) }, this.#key, frame.subarray(COUNTER));
    this.#seen = n;
    return new Uint8Array(plain);
  }
}
