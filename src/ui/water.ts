// The pond behind the page: drops land on still water and their rings spread out, drawn with ordered
// dithering, so there are only ever a few colours and a grid of square pixels.

/** An 8×8 Bayer matrix: which pixels light up first as it gets brighter. */
const BAYER = (() => {
  let m = [[0]];
  while (m.length < 8) {
    const n = m.length;
    m = Array.from({ length: n * 2 }, (_, y) => Array.from({ length: n * 2 }, (_, x) => 4 * m[y % n]![x % n]! + [[0, 2], [3, 1]][Math.floor(y / n)]![Math.floor(x / n)]!));
  }
  return Float32Array.from(m.flat(), (v) => (v + 0.5) / 64);
})();

interface Ring { x: number; y: number; born: number; power: number }
export interface WaterOptions {
  /** CSS pixels per dot. */
  dot?: number;
  /** Seconds between drops that fall by themselves. */
  every?: number;
  /** Where those land, from 0 to 1. */
  where?: () => [x: number, y: number];
  /** How fast rings travel, in dots per second. */
  speed?: number;
}

const LIFE = 5.5;
const MOST = 14;
const WAVE = 15;
/** Thirty frames a second is plenty for pixels this size. */
const GAP = 30;
/** The water may take up to one part in this many of the page's time. Files matter more. */
const SHARE = 10;

export class Water {
  #rings: Ring[] = [];
  #time = 0;
  #last = 0;
  #next = 0;
  #frame = 0;
  /** How long drawing takes lately, in milliseconds. */
  #cost = 0;
  #seen = false;
  #w = 0;
  #h = 0;
  #image: ImageData | null = null;
  #height = new Float32Array();
  #colours: [number, number, number][] = [];
  readonly #still = matchMedia('(prefers-reduced-motion: reduce)');
  readonly #canvas: HTMLCanvasElement;
  readonly #context: CanvasRenderingContext2D | null;
  readonly #o: Required<WaterOptions>;

  constructor(canvas: HTMLCanvasElement, options: WaterOptions = {}) {
    this.#canvas = canvas;
    this.#context = canvas.getContext('2d');
    this.#o = { dot: 4, every: 2.4, speed: 40, where: () => [Math.random(), Math.random()], ...options };
    new ResizeObserver(() => this.#resize()).observe(canvas);
    new IntersectionObserver(([entry]) => { this.#seen = entry?.isIntersecting ?? false; this.#run(); }).observe(canvas);
    document.addEventListener('visibilitychange', () => this.#run());
    this.#still.addEventListener('change', () => this.#run());
    // The colours come from the style sheet and change with the theme.
    new MutationObserver(() => this.#recolour()).observe(document.documentElement, { attributeFilter: ['data-theme'] });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.#recolour());
    this.#recolour();
  }

  /** Lets a drop fall at a point of the window. */
  drop(x: number, y: number, power = 1): void {
    const box = this.#canvas.getBoundingClientRect();
    this.#add((x - box.left) / this.#o.dot, (y - box.top) / this.#o.dot, power);
  }
  #add(x: number, y: number, power: number) {
    this.#rings.push({ x, y, power, born: this.#time });
    if (this.#rings.length > MOST) this.#rings.shift();
  }

  #recolour() {
    const read = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    if (!read) return;
    const style = getComputedStyle(this.#canvas);
    // Drawing a colour is the one way to turn any CSS colour into numbers.
    this.#colours = [style.color, style.outlineColor].map((colour) => {
      read.fillStyle = colour;
      read.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0] = read.getImageData(0, 0, 1, 1).data;
      return [r, g, b];
    });
    this.#paint();
  }
  #resize() {
    const { dot } = this.#o;
    this.#w = Math.ceil(this.#canvas.clientWidth / dot);
    this.#h = Math.ceil(this.#canvas.clientHeight / dot);
    if (!this.#w || !this.#h || !this.#context) return;
    this.#canvas.width = this.#w;
    this.#canvas.height = this.#h;
    this.#image = this.#context.createImageData(this.#w, this.#h);
    this.#height = new Float32Array(this.#w * this.#h);
    this.#paint();
  }

  #run() {
    cancelAnimationFrame(this.#frame);
    if (this.#still.matches) { this.#pose(); return; }
    if (!this.#seen || document.hidden) return;
    this.#last = performance.now();
    const step = (now: number) => {
      this.#frame = requestAnimationFrame(step);
      if (now - this.#last < Math.max(GAP, this.#cost * SHARE)) return;
      this.#time += Math.min(0.25, (now - this.#last) / 1000);
      this.#last = now;
      if (this.#time >= this.#next) {
        this.#next = this.#time + this.#o.every * (0.75 + Math.random() * 0.5);
        const [x, y] = this.#o.where();
        this.#add(x * this.#w, y * this.#h, 0.75 + Math.random() * 0.35);
      }
      this.#rings = this.#rings.filter((r) => this.#time - r.born < LIFE);
      const before = performance.now();
      this.#paint();
      this.#cost += (performance.now() - before - this.#cost) * 0.2;
    };
    this.#frame = requestAnimationFrame(step);
  }
  /** One quiet frame for people who prefer no motion. */
  #pose() {
    this.#time = 10;
    this.#rings = [[0.12, 0.3, 2.2], [0.88, 0.62, 2.8], [0.7, 0.12, 1.3]].map(([x = 0, y = 0, age = 0]) => ({ x: x * this.#w, y: y * this.#h, power: 1, born: this.#time - age }));
    this.#paint();
  }

  #paint() {
    const [low, high] = this.#colours;
    if (!this.#image || !this.#context || !low || !high) return;
    const { data } = this.#image;
    const [w, h, t] = [this.#w, this.#h, this.#time];
    const height = this.#height;
    // A slow swell, so the water is never quite flat.
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) height[y * w + x] = 0.045 + 0.05 * Math.sin(x * 0.043 + t * 0.35 + Math.sin(y * 0.037 - t * 0.22) * 1.7) * Math.sin(y * 0.051 - t * 0.27);
    }
    for (const ring of this.#rings) {
      const age = t - ring.born;
      const reach = age * this.#o.speed;
      const fade = ring.power * (1 - age / LIFE) ** 1.3;
      const inner = Math.max(0, reach - WAVE * 4);
      const outer = reach + WAVE * 0.5;
      const [top, bottom] = [Math.max(0, Math.floor(ring.y - outer)), Math.min(h, Math.ceil(ring.y + outer))];
      for (let y = top; y < bottom; y++) {
        const dy = y - ring.y;
        const half = Math.sqrt(Math.max(0, outer * outer - dy * dy));
        for (let x = Math.max(0, Math.floor(ring.x - half)); x < Math.min(w, Math.ceil(ring.x + half)); x++) {
          const d = Math.hypot(x - ring.x, dy);
          if (d < inner || d > outer) continue;
          // Strongest at the front and weaker behind it, like real rings.
          const behind = (outer - d) / (outer - inner);
          height[y * w + x]! += fade * (1 - behind) ** 1.25 * Math.min(1, behind * 9) * Math.max(0, 0.18 + 0.82 * Math.cos(((d - reach) / WAVE) * Math.PI * 2));
        }
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const v = height[i]!;
        const on = v > BAYER[(y & 7) * 8 + (x & 7)]!;
        const colour = v > 0.62 ? high : low;
        data[i * 4] = colour[0]; data[i * 4 + 1] = colour[1]; data[i * 4 + 2] = colour[2];
        data[i * 4 + 3] = on ? 255 : 0;
      }
    }
    this.#context.putImageData(this.#image, 0, 0);
  }
}
