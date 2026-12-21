import { describe, expect, test } from 'vitest';
import { bytesToHex as hex, hexToBytes } from '@noble/hashes/utils.js';
import { concat, same, utf8 } from '../src/crypto/bytes.ts';
import { generator, share, sharedKey } from '../src/crypto/cpace.ts';
import { codeFor, linkFor, readLink, readTyped } from '../src/crypto/invite.ts';
import { answerAsHost, startAsGuest } from '../src/crypto/pairing.ts';
import { Opener, Sealer } from '../src/crypto/seal.ts';
import { randomLetters } from '../src/shared/signal.ts';

const bytes = (h: string) => new Uint8Array(hexToBytes(h));

/** Appendix B.3 of draft-irtf-cfrg-cpace-21: ristretto255 with SHA-512. */
describe('CPace gives the results of the official test vectors', () => {
  const session = bytes('7e4b4791d6a8ef019b936c79fb7f2c57');
  const channel = concat(utf8('\u000bA_initiator'), utf8('\u000bB_responder'));
  const little = (h: string) => BigInt(`0x${hex(bytes(h).toReversed())}`);
  const ya = little('da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08');
  const yb = little('d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d');
  const Ya = 'd6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b9157';
  const Yb = '3ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f7258';
  const ISK = 'b69effbf61b51d56401c0f65601abe428de8206feaaf0e32198896dcae7b35cd2b38950a39dfd5d4a79164614c2984f7daa460b588c1e80c3fa2068af7900447';

  test('generator', () => {
    expect(hex(generator(utf8('Password'), channel, session).toBytes())).toBe('222b6b195fe84b1652badb6f6a3ae3d24341e7306967f0b8115b40d5698c7e56');
  });
  test('public shares', () => {
    const g = generator(utf8('Password'), channel, session);
    expect(hex(share(g, ya))).toBe(Ya);
    expect(hex(share(g, yb))).toBe(Yb);
  });
  test('shared key, from both sides', () => {
    const sides = { session, initiator: { share: bytes(Ya), data: utf8('ADa') }, responder: { share: bytes(Yb), data: utf8('ADb') } };
    expect(hex(sharedKey({ scalar: ya, theirs: bytes(Yb), ...sides }))).toBe(ISK);
    expect(hex(sharedKey({ scalar: yb, theirs: bytes(Ya), ...sides }))).toBe(ISK);
  });
  test('refuses the neutral point and rubbish', () => {
    const sides = { session, initiator: { share: bytes(Ya), data: utf8('') }, responder: { share: bytes(Yb), data: utf8('') } };
    expect(() => sharedKey({ scalar: ya, theirs: new Uint8Array(32), ...sides })).toThrow('invalid share');
    expect(() => sharedKey({ scalar: ya, theirs: new Uint8Array(32).fill(255), ...sides })).toThrow();
  });
});

describe('pairing', () => {
  async function pair(guestSecret: string, hostSecret: string, change = (y: string) => y) {
    const guest = startAsGuest('BCDF', guestSecret, 'code');
    const { answer, derived: host } = await answerAsHost('BCDF', hostSecret, { ...guest.hello, y: change(guest.hello.y) });
    return { host, guest: await guest.finish(answer) };
  }
  test('the same secret gives keys that work both ways, on both routes', async () => {
    const { host, guest } = await pair('GHJK', 'GHJK');
    expect(host.agrees(guest.mine)).toBe(true);
    expect(guest.agrees(host.mine)).toBe(true);
    expect(host.compare).toMatch(/^\d{6}$/);
    expect(guest.compare).toBe(host.compare);
    for (const route of ['direct', 'relay'] as const) {
      expect(await guest.keys[route].opener.open(await host.keys[route].sealer.seal(utf8('to guest')))).toEqual(utf8('to guest'));
      expect(await host.keys[route].opener.open(await guest.keys[route].sealer.seal(utf8('to host')))).toEqual(utf8('to host'));
    }
    await expect(guest.keys.direct.opener.open(await host.keys.relay.sealer.seal(utf8('x')))).rejects.toThrow();
  });
  test('a wrong secret is noticed', async () => {
    const { host, guest } = await pair('GHJL', 'GHJK');
    expect(host.agrees(guest.mine)).toBe(false);
    expect(guest.agrees(host.mine)).toBe(false);
  });
  test('a share swapped on the way is noticed', async () => {
    const other = startAsGuest('BCDF', 'GHJK', 'code').hello.y;
    const { host, guest } = await pair('GHJK', 'GHJK', () => other);
    expect(host.agrees(guest.mine)).toBe(false);
  });
  test('one side can\'t pass off its own proof as the other\'s', async () => {
    const { host } = await pair('GHJK', 'GHJK');
    expect(host.agrees(host.mine)).toBe(false);
  });
});

describe('sealed messages', () => {
  const make = async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) as CryptoKey;
    return { sealer: new Sealer(key), opener: new Opener(key) };
  };
  test('changed, repeated and out-of-order messages are refused', async () => {
    const { sealer, opener } = await make();
    const [one, two, three] = [await sealer.seal(utf8('1')), await sealer.seal(utf8('2')), await sealer.seal(utf8('3'))];
    const bent = two.slice(); bent[bent.length - 1]! ^= 1;
    await expect(opener.open(bent)).rejects.toThrow();
    expect(await opener.open(two)).toEqual(utf8('2'));
    await expect(opener.open(two)).rejects.toThrow('replayed');
    await expect(opener.open(one)).rejects.toThrow('replayed');
    expect(await opener.open(three)).toEqual(utf8('3'));
    await expect(opener.open(utf8('short'))).rejects.toThrow('too short');
  });
  test('the same text never looks the same twice', async () => {
    const { sealer } = await make();
    expect(await sealer.seal(utf8('a'))).not.toEqual(await sealer.seal(utf8('a')));
  });
});

describe('invites', () => {
  const secret = 'abcdefghijklmnopqrst_-';
  test('links and codes read back, however they\'re typed', () => {
    const link = linkFor('https://drop.iabd.dev', 'BCDF', secret);
    expect(readLink(new URL(link).hash)).toEqual({ room: 'BCDF', secret, how: 'link' });
    expect(readTyped(` ${link} `)).toEqual({ room: 'BCDF', secret, how: 'link' });
    for (const typed of [codeFor('BCDF', 'GHJK'), 'bcdf ghjk', 'BCDFGHJK', ' b c d f - g h j k ']) expect(readTyped(typed)).toEqual({ room: 'BCDF', secret: 'GHJK', how: 'code' });
  });
  test('anything else is refused', () => {
    for (const typed of ['', 'BCDF', 'AEIO-UAEI', 'BCDF-GHJKL', 'https://drop.iabd.dev/#BCDF', '#BCDF.short', `#BCDF.${secret}.x`]) expect(readTyped(typed)).toBeNull();
  });
  test('random letters come from the alphabet, about equally often', () => {
    const all = randomLetters(20_000);
    expect(all).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{20000}$/);
    for (const letter of 'BCDFGHJKLMNPQRSTVWXZ') expect(all.split(letter).length - 1).toBeGreaterThan(800);
  });
  test('comparing', () => {
    expect(same(utf8('abc'), utf8('abc'))).toBe(true);
    expect(same(utf8('abc'), utf8('abd'))).toBe(false);
    expect(same(utf8('abc'), utf8('ab'))).toBe(false);
  });
});
