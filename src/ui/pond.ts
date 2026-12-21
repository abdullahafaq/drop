// What the water on this page reacts to.
import { byId } from './dom.ts';
import { Water } from './water.ts';

export interface Pond { splash(): void }

export function fillPond(): Pond {
  // By itself it only rains at the sides, where nothing has to be read.
  const water = new Water(byId<HTMLCanvasElement>('water'), { where: () => [Math.random() < 0.5 ? Math.random() * 0.2 : 0.8 + Math.random() * 0.2, 0.08 + Math.random() * 0.75] });
  const route = new Water(byId<HTMLCanvasElement>('route-water'), { dot: 3, every: 1.8, speed: 44, where: () => [0.5, 0.5] });
  byId('route-water').parentElement?.addEventListener('pointermove', (e) => { if (Math.random() < 0.06) route.drop(e.clientX, e.clientY, 0.5); }, { passive: true });

  let [fromX, fromY] = [0, 0];
  addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse' || Math.hypot(e.clientX - fromX, e.clientY - fromY) < 90) return;
    [fromX, fromY] = [e.clientX, e.clientY];
    water.drop(e.clientX, e.clientY, 0.42);
  }, { passive: true });
  addEventListener('pointerdown', (e) => { if (!(e.target as Element).closest('.box, a, button')) water.drop(e.clientX, e.clientY, 1.1); }, { passive: true });

  const box = byId('box');
  const splash = (power = 1.5) => { const r = box.getBoundingClientRect(); water.drop(r.left + r.width / 2, r.top + r.height / 2, power); };
  // Files on their way keep the water moving.
  setInterval(() => { if (document.documentElement.hasAttribute('data-moving')) splash(1.2); }, 900);
  return { splash };
}
