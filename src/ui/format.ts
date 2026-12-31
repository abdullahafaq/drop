const UNITS = ['bytes', 'KB', 'MB', 'GB', 'TB'];
export function bytes(n: number): string {
  let unit = 0;
  while (n >= 999.5 && unit < UNITS.length - 1) { n /= 1000; unit++; }
  if (unit === 0) return n === 1 ? '1 byte' : `${n} bytes`;
  return `${n >= 100 ? Math.round(n) : Number(n.toFixed(1))} ${UNITS[unit]}`;
}
/** Several files in one row, a folder or not. */
export const many = (b: { info: { folder: boolean; count: number } }): boolean => b.info.folder || b.info.count > 1;
export const count = (n: number, one: string): string => `${n.toLocaleString('en')} ${one}${n === 1 ? '' : 's'}`;

export function timeLeft(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds > 86_400) return '';
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))} s left`;
  if (seconds < 3_600) return `${Math.round(seconds / 60)} min left`;
  return `${Math.floor(seconds / 3_600)} h ${Math.round((seconds % 3_600) / 60)} min left`;
}

/** Speed over the last few seconds. */
export class Speed {
  #marks: [time: number, at: number][] = [];
  add(at: number, now = performance.now()): number {
    if (at < (this.#marks.at(-1)?.[1] ?? 0)) this.#marks = [];
    if (now - (this.#marks.at(-1)?.[0] ?? -Infinity) > 200) this.#marks.push([now, at]);
    while (this.#marks.length > 2 && now - this.#marks[0]![0] > 4_000) this.#marks.shift();
    const [time, from] = this.#marks[0]!;
    return now - time < 400 ? 0 : ((at - from) / (now - time)) * 1000;
  }
}
