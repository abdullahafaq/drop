// Hands verified files to the person.
import type { Bytes } from '../crypto/bytes.ts';
import type { InBundle } from '../transfer/inbox.ts';

const TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', pdf: 'application/pdf', txt: 'text/plain',
};
/** Made once, however often and quickly somebody clicks "Save again". */
const zips = new WeakMap<InBundle, Promise<Blob>>();
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** One file as it is; several as a zip that keeps their folders and doesn't compress them. */
export async function save(bundle: InBundle, collect: (stream: ReadableStream<Bytes>) => Promise<Blob>): Promise<void> {
  const [only] = bundle.files;
  if (!bundle.info.folder && only?.blob) { download(only.blob, nameOf(only.info.path)); return; }
  const name = `${bundle.info.name}.zip`;
  let zip = zips.get(bundle);
  if (!zip) {
    zip = makeZip(bundle, collect);
    zips.set(bundle, zip);
    zip.catch(() => zips.delete(bundle)); // so the next click tries again
  }
  download(await zip, name);
}
async function makeZip(bundle: InBundle, collect: (stream: ReadableStream<Bytes>) => Promise<Blob>): Promise<Blob> {
  const { downloadZip } = await import('client-zip');
  const files = bundle.files.map((f) => ({ name: f.info.path, input: f.blob ?? new Blob(), lastModified: new Date(f.info.modified) }));
  const { body } = downloadZip(files);
  if (!body) throw new Error('no zip');
  return collect(body as ReadableStream<Bytes>);
}

function download(blob: Blob, name: string) {
  // Always as plain data: a web page somebody sent must never open as part of this site.
  const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60_000);
}

/** On phones the share menu can put photos straight into the photo library. */
export function shareable(bundle: InBundle): File[] | null {
  if (!matchMedia('(pointer: coarse)').matches || !('canShare' in navigator) || bundle.files.length > 50) return null;
  const files = bundle.files.map((f) => {
    const name = nameOf(f.info.path);
    return new File([f.blob ?? new Blob()], name, { type: TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()] ?? '', lastModified: f.info.modified });
  });
  return files.every((f) => f.type) && navigator.canShare({ files }) ? files : null;
}
