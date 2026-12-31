// What the two devices say to each other, always sealed (net/link.ts). Everything that arrives is checked
// here before the rest of the app sees it.
import { TRANSFER } from '../shared/config.ts';
import { concat, text, utf8 } from '../crypto/bytes.ts';
import type { Bytes } from '../crypto/bytes.ts';
import { cleanName, cleanPath } from './names.ts';

/** `uid` stays the same when somebody else passes it on, and `from` says whose it is. */
export interface BundleInfo { id: number; name: string; folder: boolean; count: number; size: number; uid: string; from?: string }
export interface FileInfo { id: number; bundle: number; path: string; size: number; modified: number }
/** `turn` goes up each time a file is asked for again, so leftovers of an earlier turn can be told apart. */
export interface Want { id: number; turn: number; from: number }

export type Message =
  | { t: 'offer'; bundle: BundleInfo; files: FileInfo[] }
  | { t: 'withdraw'; bundle: number }
  | { t: 'note'; id: number; text: string; uid: string; from?: string }
  /** A small picture of a file, as JPEG in base64. */
  | { t: 'preview'; id: number; data: string }
  /** Everything the receiver wants right now. Replaces the previous list. */
  | { t: 'want'; version: number; files: Want[] }
  | { t: 'got'; id: number; turn: number; at: number }
  | { t: 'done'; id: number; turn: number; sha256: string }
  | { t: 'gone'; id: number }
  /** It's still on its way to the sender itself, so ask for something else meanwhile. `here` says when it's there. */
  | { t: 'later'; id: number; turn: number }
  | { t: 'here'; id: number }
  | { t: 'have'; ids: number[] }
  /** What to call this device. Only in groups. */
  | { t: 'name'; name: string };

export interface Chunk { id: number; turn: number; at: number; data: Bytes }

const JSON_KIND = 0;
const DATA_KIND = 1;
const HEADER = 1 + 4 + 4 + 8;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export const encode = (message: Message): Bytes => concat(Uint8Array.of(JSON_KIND), utf8(JSON.stringify(message)));
export function encodeChunk({ id, turn, at, data }: Chunk): Bytes {
  const out = new Uint8Array(HEADER + data.length);
  const view = new DataView(out.buffer);
  out[0] = DATA_KIND;
  view.setUint32(1, id);
  view.setUint32(5, turn);
  view.setFloat64(9, at);
  out.set(data, HEADER);
  return out;
}

/** Throws if the message isn't exactly what it should be. */
export function decode(bytes: Bytes): Message | (Chunk & { t: 'chunk' }) {
  if (bytes[0] === DATA_KIND && bytes.length > HEADER) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    return { t: 'chunk', id: view.getUint32(1), turn: view.getUint32(5), at: size(view.getFloat64(9)), data: bytes.slice(HEADER) };
  }
  if (bytes[0] !== JSON_KIND) throw new Error('unknown kind');
  return check(JSON.parse(text(bytes.subarray(1))));
}

type Raw = Record<string, unknown>;
function raw(value: unknown): Raw {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not an object');
  return value as Raw;
}
function int(value: unknown, most: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > most) throw new Error('not a number');
  return value;
}
const id = (value: unknown) => int(value, 0xffff_ffff);
const size = (value: unknown) => int(value, TRANSFER.maxFileSize);
function string(value: unknown, most: number): string {
  if (typeof value !== 'string' || value.length > most) throw new Error('not text');
  return value;
}
/** Pages from before these existed don't send them. */
const uid = (value: unknown) => { const s = string(value ?? '', TRANSFER.uidLength); if (!/^[\w-]*$/.test(s)) throw new Error('not a name'); return s; };
const from = (value: unknown) => (value === undefined ? {} : { from: person(value) });
const person = (value: unknown) => cleanName(string(value, TRANSFER.pathLength), 'Someone').slice(0, TRANSFER.personLength);
function list<T>(value: unknown, most: number, read: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > most) throw new Error('not a list');
  return value.map(read);
}

function check(value: unknown): Message {
  const m = raw(value);
  switch (m['t']) {
    case 'offer': {
      const b = raw(m['bundle']);
      const bundle: BundleInfo = {
        id: id(b['id']), name: cleanName(string(b['name'], TRANSFER.pathLength)), folder: b['folder'] === true,
        count: int(b['count'], TRANSFER.filesPerBundle), size: int(b['size'], Number.MAX_SAFE_INTEGER), uid: uid(b['uid']), ...from(b['from']),
      };
      const files = list(m['files'], TRANSFER.filesPerBundle, (item): FileInfo => {
        const f = raw(item);
        return { id: id(f['id']), bundle: bundle.id, path: cleanPath(string(f['path'], TRANSFER.pathLength)), size: size(f['size']), modified: int(f['modified'], 8.64e15) };
      });
      return { t: 'offer', bundle, files };
    }
    case 'withdraw': return { t: 'withdraw', bundle: id(m['bundle']) };
    case 'note': return { t: 'note', id: id(m['id']), text: string(m['text'], TRANSFER.noteLength), uid: uid(m['uid']), ...from(m['from']) };
    case 'preview': {
      const data = string(m['data'], Math.ceil(TRANSFER.previewBytes / 3) * 4);
      if (!BASE64.test(data)) throw new Error('not a picture');
      return { t: 'preview', id: id(m['id']), data };
    }
    case 'want': return {
      t: 'want', version: id(m['version']),
      files: list(m['files'], TRANSFER.filesAtOnce, (item): Want => { const w = raw(item); return { id: id(w['id']), turn: id(w['turn']), from: size(w['from']) }; }),
    };
    case 'got': return { t: 'got', id: id(m['id']), turn: id(m['turn']), at: size(m['at']) };
    case 'done': {
      const sha256 = string(m['sha256'], 64);
      if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('not a hash');
      return { t: 'done', id: id(m['id']), turn: id(m['turn']), sha256 };
    }
    case 'gone': return { t: 'gone', id: id(m['id']) };
    case 'later': return { t: 'later', id: id(m['id']), turn: id(m['turn']) };
    case 'here': return { t: 'here', id: id(m['id']) };
    case 'have': return { t: 'have', ids: list(m['ids'], 2_000, id) };
    case 'name': return { t: 'name', name: person(m['name']) };
    default: throw new Error('unknown message');
  }
}

/** Splits a list so that each part fits in one message. */
export function* batches<T>(items: T[], most = 40_000): Generator<T[]> {
  let batch: T[] = [];
  let length = 0;
  for (const item of items) {
    const cost = utf8(JSON.stringify(item)).length + 1;
    if (batch.length && length + cost > most) { yield batch; batch = []; length = 0; }
    batch.push(item);
    length += cost;
  }
  if (batch.length) yield batch;
}
