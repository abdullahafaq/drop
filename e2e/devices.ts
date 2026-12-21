// What the browser tests share: pages that behave like separate devices.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';

export const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
export const file = (name: string, buffer: Buffer) => ({ name, mimeType: 'application/octet-stream', buffer });

export async function device(browser: Browser, o: { relay?: boolean; path?: string } = {}): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', (error) => { throw error; });
  await page.addInitScript((relay) => {
    // The real clipboard is shared by everything on this computer, other tests included.
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t: string) => { copied = t; }, readText: async () => copied } });
    // Lets a test cut the connection to the server for good.
    const sockets: WebSocket[] = [];
    const Socket = WebSocket;
    let down = false;
    Object.assign(globalThis, {
      cutServer: () => { down = true; for (const ws of sockets) ws.close(); },
      WebSocket: class extends Socket { constructor(url: string | URL, protocols?: string[]) { super(down ? 'ws://localhost:1' : url, protocols); sockets.push(this); } },
    });
    if (relay) { Reflect.deleteProperty(globalThis, 'RTCPeerConnection'); return; }
    // Lets a test cut the direct connection.
    const all: RTCPeerConnection[] = [];
    const Real = RTCPeerConnection;
    Object.assign(globalThis, { cut: () => { for (const pc of all.splice(0)) pc.close(); }, RTCPeerConnection: class extends Real { constructor(c?: RTCConfiguration) { super(c); all.push(this); } } });
  }, o.relay ?? false);
  await page.goto(o.path ?? '/');
  return page;
}
export const create = async (page: Page) => {
  await page.getByRole('button', { name: 'Receive' }).click();
  await page.getByRole('button', { name: 'Create a link' }).click();
};
export const linkOf = async (host: Page) => {
  await host.getByRole('button', { name: 'Copy link' }).click();
  return host.evaluate(() => navigator.clipboard.readText());
};
export const connected = (page: Page, how: RegExp | string = /Connected/) => expect(page.getByRole('status')).toHaveText(how, { timeout: 20_000 });
export async function pair(browser: Browser, o: { relay?: boolean } = {}) {
  const host = await device(browser, o);
  await create(host);
  const link = await linkOf(host);
  const guest = await device(browser, { ...o, path: link });
  await Promise.all([connected(host), connected(guest)]);
  return { host, guest, link };
}
export async function fetchFile(page: Page, name: string) {
  const saved = page.waitForEvent('download', { timeout: 35_000 });
  await page.getByRole('button', { name: `Download: ${name}` }).click();
  const d = await saved;
  return { name: d.suggestedFilename(), data: await readFile(await d.path()) };
}
