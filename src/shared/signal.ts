import { ROOM } from './config.ts';

/** What the page and the room server say to each other in plain text. Files and names never do: those
 *  travel as sealed binary messages that the server passes on without being able to read them. */
export type Role = 'host' | 'guest';

/** Steps of the key exchange (crypto/pairing.ts). */
export type Handshake =
  | { s: 'hello'; how: 'link' | 'code'; nonce: string; y: string }
  | { s: 'answer'; y: string }
  | { s: 'confirm'; tag: string }
  | { s: 'welcome'; tag: string }
  | { s: 'no'; why: 'wrong' | 'code-off' };

export type ToServer = { t: 'hs'; d: Handshake } | { t: 'reject' } | { t: 'end' };

export type FromServer =
  | { t: 'hi'; peer: string | null; relayed: number }
  | { t: 'peer'; instance: string }
  | { t: 'away' }
  | { t: 'hs'; d: Handshake }
  | { t: 'spent' };

/** Why the server closed the connection for good. */
export const FINAL = ['no-room', 'full', 'replaced', 'ended', 'rejected', 'busy'] as const;
export type Final = (typeof FINAL)[number];
export const isFinal = (why: string): why is Final => (FINAL as readonly string[]).includes(why);

export const PROTOCOL = 'drop.v1';

const letters = (length: number) => new RegExp(`^[${ROOM.alphabet}]{${length}}$`);
const NAME = letters(ROOM.nameLength);
export const isRoomName = (text: string): boolean => NAME.test(text);

/** Random letters without favouring any. */
export function randomLetters(length: number): string {
  const { alphabet } = ROOM;
  const fair = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (byte < fair && out.length < length) out += alphabet.charAt(byte % alphabet.length);
    }
  }
  return out;
}

/** Secrets a browser proves its place with: 128 bits as base64url. */
export const isToken = (text: string | null | undefined): text is string => !!text && /^[\w-]{22}$/.test(text);
