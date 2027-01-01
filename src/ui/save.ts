// Hands verified files to the person: photos into the phone's photo library, everything else as downloads.
import type { Bytes } from '../crypto/bytes.ts';
import type { InBundle, InFile } from '../transfer/inbox.ts';
import { many } from './format.ts';

const PHOTOS: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', avif: 'image/avif',
  mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', webm: 'video/webm',
};
const TYPES: Record<string, string> = { ...PHOTOS, mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', pdf: 'application/pdf', txt: 'text/plain' };
/** More loose files than this become a zip after all: no browser saves hundreds one by one. */
const ONE_BY_ONE = 50;
/** What one share menu is given. More than this at once is a lot of memory for a phone. */
const SHARED = { files: 50, bytes: 500e6 };
/** Browsers skip downloads that start in the same instant. */
const PAUSE = 250;

const touch = matchMedia('(pointer: coarse)').matches;
/** iPads say they're Macs, but no Mac has a touch screen. */
const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const endingOf = (path: string) => path.slice(path.lastIndexOf('.') + 1).toLowerCase();

type Way = 'photos' | 'gallery' | 'share' | 'download';
/** Where something goes. On an iPhone only the share menu reaches Photos, and it needs a tap of its own. Android's
 *  gallery finds downloaded photos by itself, and its share menu can't save. */
export function wayOf(bundle: InBundle): Way {
  if (!touch || bundle.info.folder || !bundle.files.length) return 'download';
  const photos = bundle.files.every((f) => Object.hasOwn(PHOTOS, endingOf(f.info.path)));
  if (!apple) return photos && bundle.files.length <= ONE_BY_ONE ? 'gallery' : 'download';
  const [first] = bundle.files;
  if (!first || !('canShare' in navigator) || !bundle.files.every((f) => Object.hasOwn(TYPES, endingOf(f.info.path)))) return 'download';
  return navigator.canShare({ files: [asFile(first)] }) ? (photos ? 'photos' : 'share') : 'download';
}
/** What a button that saves it says: where it goes, and that it's all of them. */
export const saveWords = (bundle: InBundle): string => (bundle.info.count > 1 ? `Save all ${bundle.info.count} to Photos` : 'Save to Photos');
/** Whether saving needs the share menu, so it can't happen by itself. */
export const needsTap = (bundle: InBundle): boolean => ['photos', 'share'].includes(wayOf(bundle));

const asFile = (f: InFile) => new File([f.blob ?? new Blob()], nameOf(f.info.path), { type: TYPES[endingOf(f.info.path)] ?? '', lastModified: f.info.modified });

const shared = new WeakSet<InFile>();
/** How many files the share menu still has to be given. */
export const unshared = (bundles: InBundle[]): number => bundles.reduce((n, b) => n + b.files.filter((f) => !shared.has(f)).length, 0);
/** Opens the share menu with as much as fits. Must be called straight from a tap. False if it was closed again. */
export async function share(bundles: InBundle[]): Promise<boolean> {
  const all = bundles.flatMap((b) => b.files);
  let rest = all.filter((f) => !shared.has(f));
  if (!rest.length) { for (const f of all) shared.delete(f); rest = all; } // once more
  let size = 0;
  const now = rest.slice(0, SHARED.files).filter((f, i) => { size += f.info.size; return i === 0 || size <= SHARED.bytes; });
  try { await navigator.share({ files: now.map(asFile) }); } catch (error) {
    if (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'NotAllowedError')) return false;
    throw error;
  }
  for (const f of now) shared.add(f);
  return true;
}

/** Made once, however often and quickly somebody clicks "Save again". */
const zips = new WeakMap<InBundle, Promise<Blob>>();
/** Files as they are; a folder as a zip that keeps what's in it and doesn't compress it. */
export async function save(bundle: InBundle, collect: (stream: ReadableStream<Bytes>) => Promise<Blob>, zipped = false): Promise<void> {
  if (!bundle.info.folder && !zipped && bundle.files.length <= ONE_BY_ONE) {
    for (const [i, f] of bundle.files.entries()) {
      if (i) await new Promise((resolve) => { setTimeout(resolve, PAUSE); });
      if (f.blob) download(f.blob, nameOf(f.info.path), wayOf(bundle) === 'gallery' ? TYPES[endingOf(f.info.path)] : undefined);
    }
    return;
  }
  let zip = zips.get(bundle);
  if (!zip) {
    zip = makeZip(bundle, collect);
    zips.set(bundle, zip);
    zip.catch(() => zips.delete(bundle)); // so the next click tries again
  }
  download(await zip, `${bundle.info.name}.zip`);
}
/** Whether it can also be had as one zip. */
export const zippable = (bundle: InBundle): boolean => !bundle.info.folder && many(bundle) && bundle.info.count <= ONE_BY_ONE;
async function makeZip(bundle: InBundle, collect: (stream: ReadableStream<Bytes>) => Promise<Blob>): Promise<Blob> {
  const { downloadZip } = await import('client-zip');
  const files = bundle.files.map((f) => ({ name: f.info.path, input: f.blob ?? new Blob(), lastModified: new Date(f.info.modified) }));
  const { body } = downloadZip(files);
  if (!body) throw new Error('no zip');
  return collect(body as ReadableStream<Bytes>);
}

/** As plain data, unless it's a photo for the gallery: a web page somebody sent must never open as part of this site. */
function download(blob: Blob, name: string, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([blob], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60_000);
}
