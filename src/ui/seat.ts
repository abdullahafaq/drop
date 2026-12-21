// This tab's place in a room, kept until the tab closes so a reload gets back into it.
import type { Seat } from '../net/link.ts';

const PAGES = { pair: { key: 'drop:seat', path: '/' }, group: { key: 'drop:group', path: '/group' } } as const;
type Page = keyof typeof PAGES;

export function keepSeat(page: Page, seat: Seat): void { try { sessionStorage.setItem(PAGES[page].key, JSON.stringify(seat)); } catch { /* a reload will need the link again */ } }
export function dropSeat(page: Page): void { try { sessionStorage.removeItem(PAGES[page].key); } catch { /* wasn't kept */ } }
export function readSeat(page: Page): Seat | null {
  try { return JSON.parse(sessionStorage.getItem(PAGES[page].key) ?? 'null') as Seat | null; } catch { return null; }
}
/** Takes somebody who typed a code on the wrong page to the right one. */
export function changePage(to: Page, seat: Seat): void {
  keepSeat(to, { ...seat, group: to === 'group' });
  location.assign(PAGES[to].path);
}
