// Small previews of photos, so they can be told apart. The sender makes them and sends them along with the
// offer, because only it has the picture before anybody downloads it.
import { TRANSFER } from '../shared/config.ts';
import { Queue } from '../crypto/seal.ts';
import type { ShelfBundle } from '../transfer/shelf.ts';
import { h } from './dom.ts';

/** Only plain pictures: an SVG is a page that can do things. Only Apple's browsers open HEIC by themselves. */
const KINDS = /\.(jpe?g|png|webp|gif|avif|hei[cf])$/i;
/** Opening a picture takes far more memory than its file, so huge ones keep their icon. */
const LARGEST = 40e6;
const SIZE = 192;
/** A picture the browser never finishes opening mustn't hold up the others. */
const PATIENCE = 15_000;
/** One at a time, because each has to be opened in full. */
const line = new Queue();

/** A small JPEG of a photo, in base64, or null if this browser can't open it. */
export function makePreview(name: string, file: Blob | null): Promise<string | null> {
  if (!file || !KINDS.test(name) || file.size > LARGEST) return Promise.resolve(null);
  return line.run(async () => {
    const canvas = await small(file);
    for (const quality of [0.72, 0.5, 0.3]) {
      const data = canvas.toDataURL('image/jpeg', quality).split(',')[1] ?? '';
      if (data.length <= (TRANSFER.previewBytes / 3) * 4) return data;
    }
    return null;
  }).catch(() => null);
}
/** Makes the previews for something being sent, and says when each is ready. */
export async function preparePreviews(bundle: ShelfBundle, ready: (id: number) => void): Promise<void> {
  for (const f of bundle.files.slice(0, TRANSFER.previews)) {
    f.preview = await makePreview(f.info.path, f.file);
    if (f.preview) ready(f.info.id);
  }
}
/** Draws a preview into a tile. It never becomes part of the page itself, only its pixels do. */
export async function paint(tile: HTMLElement, data: string): Promise<void> {
  try {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    if (!isPreview(bytes)) return;
    tile.replaceChildren(await line.run(() => small(new Blob([bytes], { type: 'image/jpeg' }))));
  } catch { /* not a picture after all, so the icon stays */ }
}

/** Whatever somebody sent, it's opened as a JPEG of a preview's size or not at all: a tiny file can claim to be
 *  a picture that would fill a phone's memory. */
export function isPreview(b: Uint8Array): boolean {
  if (b[0] !== 0xff || b[1] !== 0xd8) return false;
  const word = (at: number) => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
  for (let at = 2; at + 9 < b.length && b[at] === 0xff; at += 2 + word(at + 2)) {
    const mark = b[at + 1] ?? 0;
    // The frame header: every C0 to CF but three.
    if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) return word(at + 5) === SIZE && word(at + 7) === SIZE;
    if (mark === 0xda || word(at + 2) < 2) return false;
  }
  return false;
}
const isHeic = async (file: Blob) => String.fromCharCode(...new Uint8Array(await file.slice(4, 8).arrayBuffer())) === 'ftyp';
async function small(file: Blob): Promise<HTMLCanvasElement> {
  let late = false;
  const opening = createImageBitmap(file).catch(async (error: unknown) => {
    if (!await isHeic(file)) throw error;
    const { openHeic } = await import('./heic.ts');
    return (await openHeic(file)).transferToImageBitmap();
  });
  void opening.then((image) => { if (late) image.close(); }, () => { /* handled below */ });
  const image = await Promise.race([opening, new Promise<never>((_, reject) => { setTimeout(() => { late = true; reject(new Error('too slow')); }, PATIENCE); })]);
  try { return shrink(image); } finally { image.close(); }
}
function shrink(image: ImageBitmap): HTMLCanvasElement {
  const canvas = h('canvas', { width: SIZE, height: SIZE });
  const scale = SIZE / Math.min(image.width, image.height);
  const [w, height] = [image.width * scale, image.height * scale];
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no canvas');
  // JPEG has no transparency, and black behind a logo would hide it.
  context.fillStyle = '#fff';
  context.fillRect(0, 0, SIZE, SIZE);
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, (SIZE - w) / 2, (SIZE - height) / 2, w, height);
  return canvas;
}
