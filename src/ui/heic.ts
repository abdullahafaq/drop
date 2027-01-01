// Opens HEIC photos for a preview in browsers that don't know the format. Inside it is a frame of H.265 video, or
// a grid of them, and most browsers can decode that. Everything here may come from a stranger: reads past the end
// throw, and sizes are checked before anything is made.
import type { Bytes } from '../crypto/bytes.ts';

interface Box { type: string; from: number; to: number }
interface Item { type: string; parts: [from: number, to: number][]; props: Box[] }
/** No phone makes pictures with more pieces than this. */
const MOST_TILES = 600;
/** The longest side of what comes out. It's for a small preview. */
const OUT = 512;

const fourth = (view: DataView, at: number) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
function* boxes(view: DataView, from: number, to: number): Generator<Box> {
  while (from + 8 <= to) {
    let [size, head] = [view.getUint32(from), 8];
    if (size === 1) { size = Number(view.getBigUint64(from + 8)); head = 16; } else if (size === 0) size = to - from;
    if (size < head || from + size > to) throw new Error('broken box');
    yield { type: fourth(view, from + 4), from: from + head, to: from + size };
    from += size;
  }
}
function find(view: DataView, from: number, to: number, type: string): Box {
  for (const b of boxes(view, from, to)) if (b.type === type) return b;
  throw new Error(`no ${type}`);
}

/** What's in the file: its pictures, which one is the photo, and what belongs to what. */
function read(view: DataView) {
  const meta = find(view, 0, view.byteLength, 'meta');
  const parts = new Map([...boxes(view, meta.from + 4, meta.to)].map((b) => [b.type, b]));
  const part = (type: string) => { const b = parts.get(type); if (!b) throw new Error(`no ${type}`); return { at: b.from + 4, to: b.to, version: view.getUint8(b.from), flags: view.getUint32(b.from) & 0xffffff }; };
  const number = (at: number, size: number) => (size === 0 ? 0 : size === 2 ? view.getUint16(at) : size === 4 ? view.getUint32(at) : size === 8 ? Number(view.getBigUint64(at)) : Number.NaN);
  const items = new Map<number, Item>();

  const info = part('iinf');
  for (const b of boxes(view, info.at + (info.version ? 4 : 2), info.to)) {
    const wide = view.getUint8(b.from) >= 3;
    items.set(wide ? view.getUint32(b.from + 4) : view.getUint16(b.from + 4), { type: fourth(view, b.from + (wide ? 10 : 8)), parts: [], props: [] });
  }

  const where = part('iloc');
  let { at } = where;
  const [a, c] = [view.getUint8(at), view.getUint8(at + 1)];
  const [offset, length, base, index] = [a >> 4, a & 15, c >> 4, where.version ? c & 15 : 0];
  const idSize = where.version < 2 ? 2 : 4;
  let left = number(at + 2, idSize);
  for (at += 2 + idSize; left > 0; left--) {
    const item = items.get(number(at, idSize));
    at += idSize;
    const inside = where.version ? view.getUint16(at) & 15 : 0;
    at += (where.version ? 2 : 0) + 2;
    const start = number(at, base) + (inside === 1 ? parts.get('idat')?.from ?? Number.NaN : 0);
    at += base;
    for (let n = view.getUint16(at), i = (at += 2, 0); i < n; i++) {
      at += index;
      const from = start + number(at, offset);
      const to = from + number(at + offset, length);
      at += offset + length;
      if (!(from >= 0 && to <= view.byteLength && inside < 2)) throw new Error('outside the file');
      item?.parts.push([from, to]);
    }
  }

  const props = parts.get('iprp');
  if (!props) throw new Error('no iprp');
  const all = find(view, props.from, props.to, 'ipco');
  const known = [...boxes(view, all.from, all.to)];
  const links = find(view, props.from, props.to, 'ipma');
  const [v, wide] = [view.getUint8(links.from), view.getUint8(links.from + 3) & 1];
  at = links.from + 8;
  for (let n = view.getUint32(links.from + 4); n > 0; n--) {
    const item = items.get(number(at, v ? 4 : 2));
    at += v ? 4 : 2;
    for (let k = view.getUint8(at++); k > 0; k--) {
      const prop = known[(wide ? view.getUint16(at) & 0x7fff : view.getUint8(at) & 0x7f) - 1];
      at += wide ? 2 : 1;
      if (prop) item?.props.push(prop);
    }
  }

  const refs: { type: string; from: number; to: number[] }[] = [];
  const related = parts.get('iref');
  if (related) for (const b of boxes(view, related.from + 4, related.to)) {
    const size = view.getUint8(related.from) ? 4 : 2;
    refs.push({ type: b.type, from: number(b.from, size), to: Array.from({ length: view.getUint16(b.from + size) }, (_, i) => number(b.from + size + 2 + i * size, size)) });
  }
  const first = part('pitm');
  return { items, refs, main: number(first.at, first.version ? 4 : 2) };
}

/** What a video decoder wants to know, from the picture's own settings (ISO/IEC 14496-15, annex E). */
function codecOf(view: DataView, { from }: Box): string {
  const general = view.getUint8(from + 1);
  let compatible = 0;
  for (let i = 0, bits = view.getUint32(from + 2); i < 32; i++) compatible = (compatible * 2) + ((bits >>> i) & 1);
  const rest = Array.from({ length: 6 }, (_, i) => view.getUint8(from + 6 + i));
  while (rest.at(-1) === 0) rest.pop();
  return ['hvc1', ['', 'A', 'B', 'C'][general >> 6] + String(general & 31), compatible.toString(16), (general & 32 ? 'H' : 'L') + view.getUint8(from + 12), ...rest.map((b) => b.toString(16))].join('.');
}

/** A small picture of a HEIC photo, the right way up. Throws if this browser can't. */
export async function openHeic(file: Blob): Promise<OffscreenCanvas> {
  const data = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(data.buffer);
  const { items, refs, main } = read(view);
  // iPhones put a small version in the file, which is all a preview needs.
  const thumb = refs.find((r) => r.type === 'thmb' && r.to.includes(main) && items.get(r.from)?.type === 'hvc1');
  const id = thumb?.from ?? main;
  const item = items.get(id);
  if (!item) throw new Error('no picture');
  const sizeOf = (i: Item) => { const b = i.props.find((p) => p.type === 'ispe'); if (!b) throw new Error('no size'); return [view.getUint32(b.from + 4), view.getUint32(b.from + 8)] as const; };
  const bytesOf = (i: Item): Bytes => { const all = i.parts.map(([from, to]) => data.subarray(from, to)); const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of all) { out.set(p, at); at += p.length; } return out; };

  const grid = item.type === 'grid';
  const tiles = (grid ? refs.find((r) => r.type === 'dimg' && r.from === id)?.to ?? [] : [id]).map((n) => items.get(n));
  const columns = grid ? (bytesOf(item)[3] ?? 0) + 1 : 1;
  const [tile] = tiles;
  const settings = tile?.props.find((p) => p.type === 'hvcC');
  if (!tile || !settings || tiles.length > MOST_TILES || tiles.some((t) => t?.type !== 'hvc1')) throw new Error('not made of H.265');
  const [[width, height], [tileWidth, tileHeight]] = [sizeOf(item), sizeOf(tile)];
  if (!width || !height || !tileWidth || !tileHeight) throw new Error('no size');

  const scale = Math.min(1, OUT / Math.max(width, height));
  const turns = item.props.filter((p) => p.type === 'irot').reduce((n, p) => n + (view.getUint8(p.from) & 3), 0) % 4;
  const [w, h] = [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
  const canvas = turns % 2 ? new OffscreenCanvas(h, w) : new OffscreenCanvas(w, h);
  const ink = canvas.getContext('2d');
  if (!ink) throw new Error('no canvas');
  ink.imageSmoothingQuality = 'high';
  // Turned around its middle, a quarter to the left for each.
  ink.translate(canvas.width / 2, canvas.height / 2);
  ink.rotate(-turns * Math.PI / 2);
  ink.scale(scale, scale);
  ink.translate(-width / 2, -height / 2);

  const config: VideoDecoderConfig = { codec: codecOf(view, settings), description: data.slice(settings.from, settings.to), codedWidth: tileWidth, codedHeight: tileHeight };
  if (!globalThis.VideoDecoder || !(await VideoDecoder.isConfigSupported(config)).supported) throw new Error('no decoder');
  let drawn = 0;
  await new Promise<void>((resolve, reject) => {
    const decoder = new VideoDecoder({
      // A hair of overlap, or scaling leaves lines between the tiles.
      output: (frame) => { const n = frame.timestamp; ink.drawImage(frame, (n % columns) * tileWidth, Math.floor(n / columns) * tileHeight, tileWidth + 1 / scale, tileHeight + 1 / scale); frame.close(); drawn++; },
      error: reject,
    });
    decoder.configure(config);
    for (const [timestamp, t] of tiles.entries()) decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp, data: bytesOf(t!) }));
    decoder.flush().then(() => { decoder.close(); resolve(); }, reject);
  });
  if (drawn !== tiles.length) throw new Error('incomplete');
  return canvas;
}
