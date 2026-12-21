// CPace: two people who know the same short secret agree on a strong key. Somebody in the middle, our own
// server included, gets one guess per attempt and learns nothing they could try guesses on later.
//
// The initiator-responder setting of draft-irtf-cfrg-cpace with ristretto255 and SHA-512. The tests run
// the draft's official vectors. The curve and the hash come from the audited noble libraries.
import { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { concat, random, utf8 } from './bytes.ts';
import type { Bytes } from './bytes.ts';

const { Point } = ristretto255;
type Point = InstanceType<typeof Point>;

const DSI = utf8('CPaceRistretto255');
const DSI_ISK = utf8('CPaceRistretto255_ISK');
const HASH_BLOCK = 128;

/** A length in LEB128, then the data. */
function prefixed(data: Uint8Array): Bytes {
  const length: number[] = [];
  let n = data.length;
  do { length.push((n & 127) | (n > 127 ? 128 : 0)); n >>= 7; } while (n);
  return concat(Uint8Array.from(length), data);
}
const joined = (...parts: Uint8Array[]): Bytes => concat(...parts.map(prefixed));

/** The curve point both sides start from. Only somebody with the secret can work it out. */
export function generator(secret: Uint8Array, channel: Uint8Array, session: Uint8Array): Point {
  const pad = Math.max(0, HASH_BLOCK - 1 - prefixed(secret).length - prefixed(DSI).length);
  const input = joined(DSI, secret, new Uint8Array(pad), channel, session);
  return ristretto255_hasher.deriveToCurve!(sha512(input)) as Point;
}

export const randomScalar = (): bigint => {
  // 64 random bytes reduced to the group order leave no measurable bias.
  let n = 0n;
  for (const byte of random(64)) n = (n << 8n) | BigInt(byte);
  return (n % (Point.Fn.ORDER - 1n)) + 1n;
};
export const share = (g: Point, scalar: bigint): Bytes => new Uint8Array(g.multiply(scalar).toBytes());

/** The shared key, from both public shares. Throws on a share that isn't a proper point. */
export function sharedKey(o: {
  scalar: bigint; theirs: Uint8Array; session: Uint8Array;
  initiator: { share: Uint8Array; data: Uint8Array }; responder: { share: Uint8Array; data: Uint8Array };
}): Bytes {
  const point = Point.fromBytes(o.theirs);
  if (point.equals(Point.ZERO)) throw new Error('invalid share');
  const secret = point.multiply(o.scalar).toBytes();
  const transcript = concat(joined(o.initiator.share, o.initiator.data), joined(o.responder.share, o.responder.data));
  return new Uint8Array(sha512(concat(joined(DSI_ISK, o.session, secret), transcript)));
}
