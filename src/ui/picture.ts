// Small previews of photos, so they can be told apart.
import { Queue } from '../crypto/seal.ts';
import { h } from './dom.ts';

/** Only plain pictures: an SVG is a page that can do things. */
const KINDS = /\.(jpe?g|png|webp|gif|avif)$/i;
/** Opening a picture takes far more memory than its file, so huge ones keep their icon. */
const LARGEST = 40e6;
const SIZE = 132;
/** One at a time, because each has to be opened in full. */
const line = new Queue();

/** Draws the picture into the tile. It never becomes part of the page itself, only its pixels do. */
export function picture(tile: HTMLElement, name: string, file: Blob | null | undefined): Promise<void> {
  if (!file || !KINDS.test(name) || file.size > LARGEST) return Promise.resolve();
  return line.run(async () => {
    const image = await createImageBitmap(file);
    try { tile.replaceChildren(shrink(image)); } finally { image.close(); }
  }).catch(() => { /* not a picture after all, so the icon stays */ });
}
function shrink(image: ImageBitmap): HTMLCanvasElement {
  const canvas = h('canvas', { width: SIZE, height: SIZE });
  const scale = SIZE / Math.min(image.width, image.height);
  const [w, height] = [image.width * scale, image.height * scale];
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no canvas');
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, (SIZE - w) / 2, (SIZE - height) / 2, w, height);
  return canvas;
}
