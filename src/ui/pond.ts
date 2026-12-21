// What the water on this page reacts to.
import { byId } from './dom.ts';
import { Water } from './water.ts';

export interface Pond { splash(): void }

/** The mouse has to travel this far, in CSS pixels, and this long has to pass before it makes another ring. */
const STEP = 120;
const PAUSE = 500;
/** Rings from the box while files are on their way, in milliseconds. */
const PULSE = 2_400;

/** Clear behind the top bar, and fading out towards the bottom. */
const fade = (y: number, height: number) => Math.min(1, Math.max(0, (y - 24) / 120), (height - y) / (height * 0.45));

export function fillPond(): Pond {
  // By itself it only rains at the sides, where nothing has to be read.
  const water = new Water(byId<HTMLCanvasElement>('water'), { fade, where: () => [Math.random() < 0.5 ? Math.random() * 0.2 : 0.8 + Math.random() * 0.2, 0.08 + Math.random() * 0.75] });
  const route = new Water(byId<HTMLCanvasElement>('route-water'), { dot: 3, every: 1.8, speed: 44, where: () => [0.5, 0.5] });

  let [fromX, fromY, last] = [0, 0, 0];
  addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse' || e.timeStamp - last < PAUSE || Math.hypot(e.clientX - fromX, e.clientY - fromY) < STEP) return;
    const over = e.target as Element;
    // The box is where people work, so the water leaves it alone.
    if (over.closest('.box')) return;
    [fromX, fromY, last] = [e.clientX, e.clientY, e.timeStamp];
    (over.closest('.art--route') ? route : water).drop(e.clientX, e.clientY, 0.42);
  }, { passive: true });
  addEventListener('pointerdown', (e) => { if (!(e.target as Element).closest('.box, a, button')) water.drop(e.clientX, e.clientY, 1.1); }, { passive: true });

  const box = byId('box');
  const splash = (power = 1.5) => { const r = box.getBoundingClientRect(); water.drop(r.left + r.width / 2, r.top + r.height / 2, power); };
  // Files on their way keep the water moving.
  setInterval(() => { if (document.documentElement.hasAttribute('data-moving')) splash(1.2); }, PULSE);
  return { splash };
}
