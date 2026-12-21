// File names come from the other device, so they're cleaned before they're shown or saved.
import { TRANSFER } from '../shared/config.ts';

// Control characters, and the invisible ones that can make "exe.jpg" look like "gpj.exe".
// oxlint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const FORBIDDEN = /[<>:"|?*\\/]/g;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

export function cleanName(name: string, fallback = 'file'): string {
  let clean = name.normalize('NFC').replace(HIDDEN, '').replace(FORBIDDEN, '_').trim().replace(/[. ]+$/, '');
  if (!clean || /^\.+$/.test(clean)) return fallback;
  if (RESERVED.test(clean)) clean = `_${clean}`;
  if (clean.length <= TRANSFER.nameLength) return clean;
  const dot = clean.lastIndexOf('.');
  const ending = dot > 0 && clean.length - dot <= 16 ? clean.slice(dot) : '';
  return clean.slice(0, TRANSFER.nameLength - ending.length) + ending;
}

/** A relative path with no way out of its folder. */
export const cleanPath = (path: string): string =>
  path.split(/[/\\]/).filter((part) => part && part !== '.' && part !== '..').map((part) => cleanName(part)).join('/') || 'file';

/** Makes repeated names unique the way a computer does: "photo (2).jpg". */
export function unique(paths: string[]): string[] {
  const taken = new Set<string>();
  return paths.map((path) => {
    const dot = path.lastIndexOf('.');
    const split = dot > path.lastIndexOf('/') + 1 ? dot : path.length;
    let name = path;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${path.slice(0, split)} (${n})${path.slice(split)}`;
    taken.add(name.toLowerCase());
    return name;
  });
}
