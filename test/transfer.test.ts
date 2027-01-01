import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import type { Bytes } from '../src/crypto/bytes.ts';
import { TRANSFER } from '../src/shared/config.ts';
import { Inbox } from '../src/transfer/inbox.ts';
import type { InBundle } from '../src/transfer/inbox.ts';
import { cleanName, cleanPath, unique } from '../src/transfer/names.ts';
import { Outbox } from '../src/transfer/outbox.ts';
import type { Picked, Wire } from '../src/transfer/outbox.ts';
import { batches, decode, encode } from '../src/transfer/protocol.ts';
import { Shelf } from '../src/transfer/shelf.ts';
import { SharedGuesses } from '../src/net/group.ts';
import type { StoreReply } from '../src/transfer/store.ts';
import { isPreview } from '../src/ui/picture.ts';
import { openHeic } from '../src/ui/heic.ts';

const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const noise = (length: number, seed = 1): Bytes => {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) { x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0; out[i] = x >>> 16; }
  return out;
};
const pick = (path: string, data: Bytes): Picked => ({ path, file: new File([data], path.split('/').at(-1)!) });
const settle = () => new Promise((resolve) => { setTimeout(resolve, 1); });

/** Two devices joined by a wire that can lose messages, with a store in memory. */
function devices(o: { lose?: () => boolean; full?: boolean; slow?: boolean; bend?: (b: Bytes) => Bytes; shelf?: Shelf; own?: (uid: string) => boolean } = {}) {
  const lose = o.lose ?? (() => false);
  const done: InBundle[] = [];
  const parts = new Map<number, Bytes[]>();
  const reply = (m: StoreReply) => { void Promise.resolve().then(() => inbox.stored(m)); };
  const inbox: Inbox = new Inbox({
    ...(o.own && { own: o.own }),
    store: {
      write(id, at, data) {
        if (o.full) { reply({ t: 'failed', id, full: true }); return; }
        const list = parts.get(id) ?? [];
        parts.set(id, [...list, data]);
        reply({ t: 'written', id, at: at + data.length });
      },
      finish(id) {
        const all = Buffer.concat(parts.get(id) ?? []);
        reply({ t: 'finished', id, size: all.length, sha256: sha(all), file: new Blob([all]) });
      },
      discard: (id) => { parts.delete(id); },
    },
    send: (m) => { const b = encode(m); void Promise.resolve().then(() => { if (!lose()) outbox.hear(decode(b) as never); }); },
    changed: () => {},
    complete: (b) => done.push(b),
  });
  const deliver = async (b: Bytes) => { await Promise.resolve(); if (!lose()) inbox.hear(decode(o.bend ? o.bend(b) : b)); return true; };
  const wire: Wire = { send: (m) => deliver(encode(m)), sendChunk: deliver, clear: async () => { if (o.slow) await settle(); return true; }, window: TRANSFER.windowRelay };
  const outbox: Outbox = new Outbox(wire, () => {}, o.shelf);
  return { inbox, outbox, done, parts };
}
async function until(check: () => boolean, nudge = () => {}) {
  for (let i = 0; i < 3_000; i++) { if (check()) return; if (i % 20 === 19) nudge(); await settle(); }
  throw new Error('never happened');
}

describe('files', () => {
  test('arrive byte for byte, whatever their size', async () => {
    const { inbox, outbox, done } = devices();
    const sizes = [0, 1, TRANSFER.chunk - 1, TRANSFER.chunk, TRANSFER.chunk + 1, 5_000_000];
    const data = sizes.map((n, i) => noise(n, i + 1));
    outbox.add('Trip', true, data.map((d, i) => pick(`Trip/${i}.bin`, d)));
    await until(() => inbox.bundles.size === 1);
    const [bundle] = [...inbox.bundles.values()];
    expect(outbox.busy).toBe(false); // nothing moves until it's asked for
    inbox.download(bundle!.info.id);
    await until(() => done.length === 1);
    for (const [i, f] of bundle!.files.entries()) {
      expect(f.sha256).toBe(sha(data[i]!));
      expect(new Uint8Array(await f.blob!.arrayBuffer())).toEqual(data[i]);
    }
    await until(() => [...outbox.bundles.values()][0]!.files.every((f) => f.saved));
    expect(outbox.busy).toBe(false);
  });

  test('survive a connection that keeps losing messages', async () => {
    let n = 0;
    const { inbox, outbox, done } = devices({ lose: () => ++n % 11 === 0 });
    const data = noise(3_000_000);
    outbox.add('big.bin', false, [pick('big.bin', data)]);
    const again = () => { void outbox.resync(); inbox.resync(); };
    await until(() => [...inbox.bundles.values()][0]?.files.length === 1, again);
    inbox.download([...inbox.bundles.keys()][0]!);
    await until(() => done.length === 1, again);
    expect(done[0]!.files[0]!.sha256).toBe(sha(data));
  });

  test('that arrive changed are never accepted', async () => {
    const { inbox, outbox, done } = devices({ bend: (b) => { if (b[0] === 1) { b = b.slice(); b[100]! ^= 1; } return b; } });
    outbox.add('a', false, [pick('a', noise(200_000))]);
    await until(() => inbox.bundles.size === 1);
    const bundle = [...inbox.bundles.values()][0]!;
    inbox.download(bundle.info.id);
    await until(() => bundle.problem !== null);
    expect(bundle.problem).toBe('mismatch');
    expect(bundle.files[0]!.blob).toBeNull();
    expect(done).toHaveLength(0);
  });

  test('say so when the disk is full or the original is gone', async () => {
    const full = devices({ full: true });
    full.outbox.add('a', false, [pick('a', noise(10))]);
    await until(() => full.inbox.bundles.size === 1);
    const bundle = [...full.inbox.bundles.values()][0]!;
    full.inbox.download(bundle.info.id);
    await until(() => bundle.problem === 'full');

    const gone = devices();
    const file = new File([noise(10)], 'a');
    file.slice = () => { throw new DOMException('gone', 'NotReadableError'); };
    gone.outbox.add('a', false, [{ path: 'a', file }]);
    await until(() => gone.inbox.bundles.size === 1);
    const lost = [...gone.inbox.bundles.values()][0]!;
    gone.inbox.download(lost.info.id);
    await until(() => lost.problem === 'gone');
  });

  test('can be cancelled and fetched again', async () => {
    const { inbox, outbox, done } = devices({ slow: true });
    const data = noise(4_000_000);
    outbox.add('a', false, [pick('a', data)]);
    await until(() => inbox.bundles.size === 1);
    const bundle = [...inbox.bundles.values()][0]!;
    inbox.download(bundle.info.id);
    await until(() => bundle.files[0]!.at > 0);
    inbox.cancel(bundle.info.id);
    await until(() => !outbox.busy);
    expect(bundle.files[0]!.state).toBe('offered');
    inbox.download(bundle.info.id);
    await until(() => done.length === 1);
    expect(bundle.files[0]!.sha256).toBe(sha(data));
  });

  test('can be paused halfway, and go on from there', async () => {
    const { inbox, outbox, done } = devices({ slow: true });
    const data = noise(TRANSFER.windowRelay * 3);
    outbox.add('Folder', true, ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => pick(n, data)));
    await until(() => inbox.bundles.size === 1);
    const bundle = [...inbox.bundles.values()][0]!;
    inbox.download(bundle.info.id);
    await until(() => bundle.files[0]!.written > 0);
    inbox.pause(bundle.info.id);
    await until(() => !outbox.busy && !inbox.busy);
    expect(inbox.paused).toBe(true);
    const at = bundle.files[0]!.at;
    expect(at).toBeGreaterThan(0);
    // Others can use the line meanwhile.
    outbox.add('other', false, [pick('other', noise(10))]);
    await until(() => inbox.bundles.size === 2);
    inbox.download([...inbox.bundles.keys()][1]!);
    await until(() => done.length === 1);
    inbox.resync();
    expect(bundle.files[0]!.at).toBe(at);
    inbox.resume(bundle.info.id);
    expect(bundle.files[0]!.at).toBe(at);
    await until(() => done.length === 2);
    expect(bundle.files.map((f) => f.sha256)).toEqual(bundle.files.map(() => sha(data)));
    expect(inbox.paused).toBe(false);
  });
  test('count as paused even if none of their files had started', async () => {
    const { inbox, outbox } = devices({ slow: true });
    const names = Array.from({ length: TRANSFER.filesAtOnce + 1 }, (_, i) => String(i));
    outbox.add('first', true, names.map((n) => pick(n, noise(TRANSFER.windowRelay * 2))));
    outbox.add('second', false, [pick('later', noise(10))]);
    await until(() => inbox.bundles.size === 2);
    const [first, second] = [...inbox.bundles.keys()] as [number, number];
    inbox.download(first);
    inbox.download(second);
    inbox.pause(second);
    expect(inbox.paused).toBe(true);
    inbox.resume(second);
    expect(inbox.paused).toBe(false);
  });
  test('paused ones can be cancelled and fetched again', async () => {
    const { inbox, outbox, done } = devices({ slow: true });
    const data = noise(TRANSFER.windowRelay * 3);
    outbox.add('a', false, [pick('a', data)]);
    await until(() => inbox.bundles.size === 1);
    const bundle = [...inbox.bundles.values()][0]!;
    inbox.download(bundle.info.id);
    await until(() => bundle.files[0]!.at > 0);
    inbox.pause(bundle.info.id);
    inbox.cancel(bundle.info.id);
    expect([bundle.files[0]!.state, bundle.files[0]!.at, inbox.paused]).toEqual(['offered', 0, false]);
    inbox.download(bundle.info.id);
    await until(() => done.length === 1);
    expect(bundle.files[0]!.sha256).toBe(sha(data));
  });

  test('received earlier stay when the other page is reloaded', async () => {
    const { inbox, outbox, done } = devices();
    outbox.add('a', false, [pick('a', noise(10))]);
    outbox.say('hello');
    await until(() => inbox.bundles.size === 1 && inbox.notes.size === 1);
    inbox.download([...inbox.bundles.keys()][0]!);
    await until(() => done.length === 1);
    outbox.add('b', false, [pick('b', noise(10))]);
    await until(() => inbox.bundles.size === 2);
    inbox.forget();
    expect([...inbox.bundles.values()].map((b) => b.info.name)).toEqual(['a']);
    outbox.forget();
    await outbox.resync();
    await until(() => inbox.bundles.size === 2);
    await settle();
    // The one that's here already is known again instead of being listed twice, and the sender hears that it arrived.
    expect([...inbox.bundles.values()].map((b) => b.files[0]!.state)).toEqual(['verified', 'offered']);
    expect(inbox.notes.size).toBe(1);
    await until(() => [...outbox.bundles.values()][0]!.files[0]!.saved);
  });

  test('are passed on to somebody else, even when they were asked for before they arrived', async () => {
    const data = noise(300_000, 7);
    const a = devices();
    a.outbox.add('IMG.jpg', false, [pick('IMG.jpg', data)]);
    await until(() => a.inbox.bundles.size === 1);
    const theirs = [...a.inbox.bundles.values()][0]!;
    const shelf = new Shelf();
    const b = devices({ shelf });
    const mine = shelf.carry(theirs, 'Sara');
    b.outbox.put(mine);
    await until(() => b.inbox.bundles.size === 1);
    const got = [...b.inbox.bundles.values()][0]!;
    expect(got.info).toMatchObject({ from: 'Sara', uid: theirs.info.uid });
    b.inbox.download(got.info.id);
    await until(() => got.files[0]!.state === 'queued');
    // Meanwhile it keeps nothing else waiting, not even when there are more of them than files at once.
    for (let i = 0; i < TRANSFER.filesAtOnce; i++) b.outbox.put(shelf.carry(theirs, 'Sara'));
    b.outbox.add('own', false, [pick('own', noise(50_000))]);
    await until(() => b.inbox.bundles.size === TRANSFER.filesAtOnce + 2);
    for (const id of b.inbox.bundles.keys()) b.inbox.download(id);
    await until(() => b.done.length === 1);
    expect(b.done[0]!.info.name).toBe('own');
    // "It's here" got lost: asking again helps.
    b.inbox.resync();
    await until(() => got.files[0]!.state === 'queued');
    a.inbox.download(theirs.info.id);
    await until(() => a.done.length === 1);
    shelf.arrived(mine.files[0]!, theirs.files[0]!.blob!, theirs.files[0]!.sha256!);
    await until(() => b.done.length === 2);
    expect(got.files[0]!.sha256).toBe(sha(data));
  });

  test('taken back while the connection was down are taken back afterwards', async () => {
    let down = false;
    const { inbox, outbox } = devices({ lose: () => down });
    outbox.add('a', false, [pick('a', noise(10))]);
    await until(() => inbox.bundles.size === 1);
    down = true;
    outbox.withdraw([...outbox.bundles.keys()][0]!);
    for (let i = 0; i < 5; i++) await settle();
    expect(inbox.bundles.size).toBe(1);
    down = false;
    await outbox.resync();
    await until(() => inbox.bundles.size === 0);
  });

  test('can\'t lie about their size, send endless previews, or leave files behind', async () => {
    const { inbox, outbox, parts } = devices();
    const files = Array.from({ length: TRANSFER.previews + 5 }, (_, i) => pick(`${i}.jpg`, noise(100)));
    const bundle = outbox.add('many', false, files);
    bundle.info.size = 0;
    await until(() => [...inbox.bundles.values()][0]?.files.length === files.length);
    const got = [...inbox.bundles.values()][0]!;
    expect(got.info.size).toBe(files.length * 100);
    for (const f of got.files) inbox.hear({ t: 'preview', id: f.info.id, data: 'AAAA' });
    expect(got.files.filter((f) => f.preview).length).toBe(TRANSFER.previews);
    inbox.download(got.info.id);
    await until(() => got.files.every((f) => f.state === 'verified'));
    expect(parts.size).toBe(files.length);
    inbox.drop(got.info.id);
    expect(parts.size).toBe(0);
  });

  test('that this device sent itself aren\'t taken back', async () => {
    const { inbox, outbox } = devices({ own: () => true });
    outbox.add('a', false, [pick('a', noise(10))]);
    outbox.say('hello');
    for (let i = 0; i < 20; i++) await settle();
    expect(inbox.bundles.size + inbox.notes.size).toBe(0);
  });

  test('come with a preview, before anybody downloads them', async () => {
    const { inbox, outbox } = devices();
    const bundle = outbox.add('a.jpg', false, [pick('a.jpg', noise(10))]);
    bundle.files[0]!.preview = '/9j/4AAQ';
    void outbox.show(bundle.files[0]!.info.id);
    await until(() => [...inbox.bundles.values()][0]?.files[0]?.preview === '/9j/4AAQ');
  });
});

describe('names from the other device', () => {
  test('can\'t escape their folder or disguise themselves', () => {
    expect(cleanPath('../../etc/passwd')).toBe('etc/passwd');
    expect(cleanPath('/a//b/./c')).toBe('a/b/c');
    expect(cleanPath('..\\..\\win.ini')).toBe('win.ini');
    expect(cleanName('photo\u202Egpj.exe')).toBe('photogpj.exe');
    expect(cleanName('a/b:c')).toBe('a_b_c');
    expect(cleanName('..')).toBe('file');
    expect(cleanName('CON.txt')).toBe('_CON.txt');
    expect(cleanName('x'.repeat(400) + '.jpeg')).toMatch(/^x{250}\.jpeg$/);
    expect(cleanName('صورة 📷.png')).toBe('صورة 📷.png');
  });
  test('stay unique', () => {
    expect(unique(['a.jpg', 'A.jpg', 'a.jpg', '.env', 'd/a.jpg'])).toEqual(['a.jpg', 'A (2).jpg', 'a (3).jpg', '.env', 'd/a.jpg']);
  });
});

describe('messages', () => {
  const read = (value: unknown) => decode(new Uint8Array([0, ...new TextEncoder().encode(JSON.stringify(value))]));
  test('that don\'t fit are refused', () => {
    for (const bad of [null, [], {}, { t: 'x' }, { t: 'got', id: -1, turn: 0, at: 0 }, { t: 'got', id: 1.5, turn: 0, at: 0 },
      { t: 'done', id: 1, turn: 1, sha256: 'xyz' }, { t: 'note', id: 1, text: 'x'.repeat(TRANSFER.noteLength + 1) },
      { t: 'want', version: 1, files: Array.from({ length: TRANSFER.filesAtOnce + 1 }, () => ({ id: 1, turn: 1, from: 0 })) }]) expect(() => read(bad), JSON.stringify(bad)?.slice(0, 60)).toThrow();
    expect(() => decode(new Uint8Array([7, 1]))).toThrow();
  });
  test('stay under the size limit for huge folders', () => {
    const items = Array.from({ length: 2_000 }, (_, i) => ({ path: `${'é'.repeat(200)}${i}` }));
    const parts = [...batches(items)];
    expect(parts.flat()).toEqual(items);
    for (const p of parts) expect(new TextEncoder().encode(JSON.stringify(p)).length).toBeLessThan(41_000);
  });
});

describe('groups', () => {
  test('one shelf gives everybody the same file, hashed once, whatever their speed', async () => {
    const data = noise(3_000_000);
    const shelf = new Shelf();
    const bundle = shelf.bundle('a.bin', false, [pick('a.bin', data)]);
    const print = bundle.files[0]!.print;
    let fed = 0;
    const add = print.add.bind(print);
    print.add = (at, block) => { const before = print.at; add(at, block); fed += print.at - before; };
    const people = [devices({ shelf }), devices({ shelf, slow: true }), devices({ shelf })];
    for (const p of people) p.outbox.put(bundle);
    await settle();
    people[1]!.inbox.download(bundle.info.id);
    people[0]!.inbox.download(bundle.info.id);
    await until(() => people[0]!.done.length === 1);
    people[2]!.inbox.download(bundle.info.id); // after it was hashed
    await until(() => people.every((p) => p.done.length === 1));
    for (const p of people) expect(p.done[0]!.files[0]!.sha256).toBe(sha(data));
    expect(fed).toBe(data.length);
  });

  test('several people can type the code at once, and wrong tries still run out', async () => {
    const kept: number[] = [];
    const guesses = new SharedGuesses(2, 0, (n) => kept.push(n));
    const [a, b] = [guesses.take(), guesses.take()];
    expect(await Promise.all([a, b])).toEqual([true, true]);
    let third: boolean | null = null;
    void guesses.take().then((ok) => { third = ok; });
    await settle();
    expect(third).toBe(null); // both tries are still open
    guesses.settle(true);
    await settle();
    expect(third).toBe(true);
    guesses.settle(false);
    expect(guesses.works).toBe(true);
    const fourth = guesses.take();
    guesses.settle(false);
    expect(await fourth).toBe(false);
    expect(guesses.works).toBe(false);
    expect(kept.at(-1)).toBe(2); // a reload doesn't give new ones
  });

  test('names are cleaned and cut short', () => {
    const said = decode(encode({ t: 'name', name: `\u202e${'x'.repeat(100)}` }));
    expect(said).toEqual({ t: 'name', name: 'x'.repeat(TRANSFER.personLength) });
  });
});

test('a preview that claims to be huge isn\'t opened', () => {
  const jpeg = (width: number, height: number) => Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 0, 0);
  expect(isPreview(jpeg(192, 192))).toBe(true);
  expect(isPreview(jpeg(65_535, 65_535))).toBe(false);
  expect(isPreview(jpeg(192, 65_535))).toBe(false);
  expect(isPreview(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0, 0))).toBe(false);
  expect(isPreview(new Uint8Array(40))).toBe(false);
});

test('a broken HEIC is refused, not read past its end', async () => {
  const box = (type: string, ...parts: Uint8Array[]) => { const body = Buffer.concat(parts); const head = Buffer.alloc(8); head.writeUInt32BE(8 + body.length); head.write(type, 4, 'latin1'); return Buffer.concat([head, body]); };
  const four = Buffer.alloc(4);
  const long = Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from('meta')]);
  const cases = [new Uint8Array(0), noise(5_000), long, box('ftyp', Buffer.from('heic')), box('meta', four),
    // Says it has sixty thousand pieces, and has none.
    box('meta', four, box('pitm', four, Buffer.from([0, 1])), box('iinf', four, Buffer.from([0, 0])), box('iloc', four, Buffer.from([0x44, 0x40, 0xff, 0xff])))];
  for (const bytes of cases) await expect(openHeic(new Blob([new Uint8Array(bytes)]))).rejects.toThrow();
});
