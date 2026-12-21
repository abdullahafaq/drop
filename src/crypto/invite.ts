// How the second device gets in: a link with a 128-bit secret after the #, or a short code to type.
// Browsers never send the part after the # to a server.
import { ROOM } from '../shared/config.ts';
import { isRoomName, isToken } from '../shared/signal.ts';

export interface Invite { room: string; secret: string; how: 'link' | 'code' }

export const linkFor = (origin: string, room: string, secret: string, path = '/'): string => `${origin}${path}#${room}.${secret}`;
export const codeFor = (room: string, secret: string): string => `${room}-${secret}`;

export function readLink(hash: string): Invite | null {
  const [room = '', secret = '', ...rest] = hash.replace(/^#/, '').split('.');
  return isRoomName(room) && isToken(secret) && !rest.length ? { room, secret, how: 'link' } : null;
}

/** Whatever somebody typed or pasted: a code with any spacing, or a whole link. */
export function readTyped(typed: string): Invite | null {
  const hash = typed.indexOf('#');
  if (hash >= 0) return readLink(typed.slice(hash).trim());
  const letters = typed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const fits = letters.length === ROOM.nameLength + ROOM.secretLength && [...letters].every((c) => ROOM.alphabet.includes(c));
  return fits ? { room: letters.slice(0, ROOM.nameLength), secret: letters.slice(ROOM.nameLength), how: 'code' } : null;
}
