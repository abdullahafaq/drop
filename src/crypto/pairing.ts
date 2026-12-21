// Turns the secret in a link or a short code into keys both devices share (docs/PROTOCOL.md).
//
//   guest                          host
//     hello  (nonce, share)  ──▶
//                            ◀──  answer  (share)
//     confirm (tag)          ──▶          the guest proves it knows the secret first
//                            ◀──  welcome (tag)
import type { Handshake, Role } from '../shared/signal.ts';
import { concat, fromBase64Url, random, same, toBase64Url, utf8 } from './bytes.ts';
import type { Bytes } from './bytes.ts';
import { generator, randomScalar, share, sharedKey } from './cpace.ts';
import { Opener, Sealer } from './seal.ts';

export type Route = 'direct' | 'relay';
export type Keys = Record<Route, { sealer: Sealer; opener: Opener }>;
type Hello = Extract<Handshake, { s: 'hello' }>;
type Answer = Extract<Handshake, { s: 'answer' }>;

const LABEL = 'drop.v1';
const HOST = utf8('host');
const GUEST = utf8('guest');

const about = (room: string, how: string) => utf8(`${LABEL} ${room} ${how}`);
const sessionOf = (nonce: string): Bytes => {
  const bytes = fromBase64Url(nonce);
  if (bytes.length !== 16) throw new Error('nonce');
  return bytes;
};
const shareOf = (y: string): Bytes => {
  const bytes = fromBase64Url(y);
  if (bytes.length !== 32) throw new Error('share');
  return bytes;
};

/** Everything that follows from the shared key. */
async function derive(shared: Bytes, me: Role) {
  const root = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits', 'deriveKey']);
  const from = (info: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8(`${LABEL} ${info}`) });
  const tag = async (who: Role) => new Uint8Array(await crypto.subtle.deriveBits(from(`confirm ${who}`), root, 256));
  const key = (route: Route, sender: Role) =>
    crypto.subtle.deriveKey(from(`${route} ${sender}`), root, { name: 'AES-GCM', length: 256 }, false, [sender === me ? 'encrypt' : 'decrypt']);
  const them: Role = me === 'host' ? 'guest' : 'host';
  const pair = async (route: Route) => ({ sealer: new Sealer(await key(route, me)), opener: new Opener(await key(route, them)) });
  // Six digits both people can read out, to see for themselves that nobody is in between.
  const digits = async () => String(new DataView(await crypto.subtle.deriveBits(from('compare'), root, 64)).getBigUint64(0) % 1_000_000n).padStart(6, '0');
  const [mine, theirs, direct, relay, compare] = await Promise.all([tag(me), tag(them), pair('direct'), pair('relay'), digits()]);
  return { compare, mine: toBase64Url(mine), agrees: (given: string) => same(fromBase64Url(given), theirs), keys: { direct, relay } satisfies Keys };
}
export type Derived = Awaited<ReturnType<typeof derive>>;

export function startAsGuest(room: string, secret: string, how: Hello['how']) {
  const nonce = random(16);
  const scalar = randomScalar();
  const mine = share(generator(utf8(secret), about(room, how), nonce), scalar);
  const hello: Hello = { s: 'hello', how, nonce: toBase64Url(nonce), y: toBase64Url(mine) };
  return {
    hello,
    finish(answer: Answer): Promise<Derived> {
      const theirs = shareOf(answer.y);
      return derive(sharedKey({ scalar, theirs, session: nonce, initiator: { share: mine, data: GUEST }, responder: { share: theirs, data: HOST } }), 'guest');
    },
  };
}

export async function answerAsHost(room: string, secret: string, hello: Hello): Promise<{ answer: Answer; derived: Derived }> {
  const nonce = sessionOf(hello.nonce);
  const theirs = shareOf(hello.y);
  const scalar = randomScalar();
  const mine = share(generator(utf8(secret), about(room, hello.how), nonce), scalar);
  const shared = sharedKey({ scalar, theirs, session: nonce, initiator: { share: theirs, data: GUEST }, responder: { share: mine, data: HOST } });
  return { answer: { s: 'answer', y: toBase64Url(mine) }, derived: await derive(concat(shared), 'host') };
}
