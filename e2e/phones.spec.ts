// What people do on phones: pick photos, see them, and save them to the photo library.
import { devices, expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { linkOf } from './devices.ts';

type Shared = { name: string; type: string; size: number }[];
declare global { interface Window { shared: Shared[] } }

/** A phone, with the share menu that a real one has. */
async function phone(browser: Browser, path: string, model: 'iPhone 13' | 'Pixel 7' = 'iPhone 13', width?: number): Promise<Page> {
  const { defaultBrowserType: _, ...like } = devices[model];
  const page = await (await browser.newContext({ ...like, ...(width && { viewport: { width, height: 640 } }) })).newPage();
  page.on('pageerror', (error) => { throw error; });
  await page.addInitScript(() => {
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t: string) => { copied = t; }, readText: async () => copied } });
    window.shared = [];
    Object.assign(navigator, { canShare: () => true, share: async ({ files }: { files: File[] }) => {
      if (!navigator.userActivation.isActive) throw new DOMException('needs a tap', 'NotAllowedError');
      window.shared.push(files.map((f) => ({ name: f.name, type: f.type, size: f.size })));
    } });
  });
  await page.goto(path);
  return page;
}
/** Real pictures, made in the page. */
const photos = async (page: Page, names: string[], [width, height] = [640, 480]) => {
  const made = await page.evaluate(async ([list, w, h]) => Promise.all(list.map(async (_, i) => {
    const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ink = canvas.getContext('2d')!;
    ink.fillStyle = `hsl(${i * 40} 80% 50%)`;
    ink.fillRect(0, 0, w, h);
    return canvas.toDataURL('image/jpeg').split(',')[1]!;
  })), [names, width!, height!] as const);
  return names.map((name, i) => ({ name, mimeType: 'image/jpeg', buffer: Buffer.from(made[i]!, 'base64') }));
};
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `IMG_${i + 1}.jpg`);
async function group(browser: Browser, models: ('iPhone 13' | 'Pixel 7')[], width?: number) {
  const host = await phone(browser, '/group', 'iPhone 13', width);
  await host.getByRole('button', { name: 'Join one' }).click();
  await host.getByRole('button', { name: 'Open a room' }).click();
  const link = await linkOf(host);
  const guests = await Promise.all(models.map((m) => phone(browser, link, m, width)));
  await expect(host.getByRole('status')).toContainText(`${models.length} pe`, { timeout: 20_000 });
  return { host, guests };
}
const downloads = (page: Page) => { const names: string[] = []; page.on('download', (d) => names.push(d.suggestedFilename())); return names; };

test('picking photos always shows that it worked', async ({ browser }) => {
  const host = await phone(browser, '/group');
  const chooser = host.waitForEvent('filechooser');
  await host.getByRole('button', { name: 'Choose files' }).click();
  await expect(host.getByText(/Getting them from your phone/)).toBeVisible();
  await (await chooser).setFiles(await photos(host, numbered(3)));
  await expect(host.getByText(/Getting them from your phone/)).toBeHidden();
  await expect(host.getByText('3 photos ready to send')).toBeInViewport();
  const guest = await phone(browser, await linkOf(host));
  await expect(guest.getByRole('status')).toHaveText(/Connected/, { timeout: 20_000 });
  await guest.locator('#files').setInputFiles(await photos(guest, ['mine.jpg']));
  await expect(guest.locator('#sent .item').first()).toBeInViewport();
});

test('everyone sees everyone\'s photos before downloading them', async ({ browser }) => {
  const { host, guests: [a, b, c] } = await group(browser, ['iPhone 13', 'Pixel 7', 'iPhone 13']);
  await host.locator('#files').setInputFiles(await photos(host, ['host.jpg']));
  await a!.locator('#files').setInputFiles(await photos(a!, ['big.jpg'], [8064, 6048]));
  await b!.locator('#files').setInputFiles(await photos(b!, numbered(12)));
  for (const page of [a!, c!]) await expect(page.locator('#received .strip canvas')).toHaveCount(10);
  for (const page of [a!, c!]) await expect(page.locator('#received .strip')).toContainText('+2');
  for (const page of [b!, c!]) await expect(page.locator('#received .tile canvas')).toHaveCount(2);
  await expect(host.locator('#received .tile canvas')).toHaveCount(1);
});

test('an iPhone saves photos through one share menu, never as a zip', async ({ browser }) => {
  const { host, guests: [a, b] } = await group(browser, ['iPhone 13', 'iPhone 13']);
  const files = downloads(b!);
  await a!.locator('#files').setInputFiles(await photos(a!, numbered(7)));
  await b!.getByRole('button', { name: 'Download: 7 photos' }).click();
  await expect.poll(() => b!.evaluate(() => window.shared.map((s) => s.length))).toEqual([7]);
  expect(await b!.evaluate(() => window.shared[0]!.every((f) => f.type === 'image/jpeg' && f.size > 500))).toBe(true);
  // The host's phone has them already, so one tap is enough there too.
  await host.getByRole('button', { name: 'Save all 7 to Photos: 7 photos' }).click();
  await expect.poll(() => host.evaluate(() => window.shared.map((s) => s.length))).toEqual([7]);
  expect(files).toEqual([]);
  const zip = b!.waitForEvent('download');
  await b!.getByRole('button', { name: 'Zip: 7 photos' }).click();
  expect((await zip).suggestedFilename()).toBe('7 photos.zip');
});

test('photos that arrive by themselves wait for one button', async ({ browser }) => {
  const { host, guests: [a] } = await group(browser, ['iPhone 13']);
  const files = downloads(a!);
  await a!.locator('#files').setInputFiles(await photos(a!, ['mine.jpg']));
  // One by one: picked together they'd be one row.
  for (const photo of await photos(host, numbered(3))) await host.locator('#files').setInputFiles(photo);
  await expect(a!.locator('#received .item')).toHaveCount(3);
  await a!.getByRole('switch', { name: 'Auto-download' }).evaluate((e: HTMLInputElement) => { e.checked = true; e.dispatchEvent(new Event('change')); });
  const all = a!.getByRole('button', { name: 'Save all 3 to Photos' });
  await expect(all).toBeVisible();
  // No menu opened by itself, even though the page was just tapped.
  expect(await a!.evaluate(() => window.shared)).toEqual([]);
  await all.click();
  await expect.poll(() => a!.evaluate(() => window.shared.map((s) => s.map((f) => f.name).toSorted()))).toEqual([numbered(3)]);
  await expect(all).toBeHidden();
  expect(files).toEqual([]);
});

test('Android gets photos one by one, for its gallery', async ({ browser }) => {
  const host = await phone(browser, '/');
  await host.locator('#files').setInputFiles(await photos(host, numbered(6)));
  await expect(host.getByText('6 photos ready to send')).toBeVisible();
  const guest = await phone(browser, await linkOf(host), 'Pixel 7');
  const files = downloads(guest);
  await guest.getByRole('button', { name: 'Save all 6 to Photos: 6 photos' }).click({ timeout: 20_000 });
  await expect.poll(() => files.toSorted()).toEqual(numbered(6));
  expect(await guest.evaluate(() => window.shared)).toEqual([]);
});

test('a few photos picked together are saved with one button, and other files stay apart', async ({ browser }) => {
  const { host, guests: [a] } = await group(browser, ['Pixel 7']);
  await host.locator('#files').setInputFiles([...await photos(host, numbered(3)), { name: 'ticket.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF') }]);
  await expect(a!.locator('#received .item')).toHaveCount(2);
  await expect(a!.locator('#received .strip canvas')).toHaveCount(3);
  const files = downloads(a!);
  await a!.getByRole('button', { name: 'Save all 3 to Photos: 3 photos' }).click();
  await expect.poll(() => files.toSorted()).toEqual(numbered(3));
  await expect(a!.getByText('look in your gallery under Downloads')).toBeVisible();
  expect(await a!.evaluate(() => window.shared)).toEqual([]);
  // Several rows of photos have one button too.
  await host.locator('#files').setInputFiles(await photos(host, ['x.jpg', 'y.jpg']));
  await host.locator('#files').setInputFiles(await photos(host, ['z.jpg']));
  await a!.getByRole('button', { name: 'Download: ticket.pdf' }).click();
  await a!.getByRole('button', { name: 'Save all 3 to Photos', exact: true }).click();
  await expect.poll(() => files.toSorted()).toEqual([...numbered(3), 'ticket.pdf', 'x.jpg', 'y.jpg', 'z.jpg']);
});

test('nothing sticks out on a small phone, with everything opened', async ({ browser }) => {
  const { host, guests: [a] } = await group(browser, ['iPhone 13'], 320);
  await host.locator('#files').setInputFiles(await photos(host, ['a.jpg']));
  await host.locator('#files').setInputFiles(await photos(host, numbered(6)));
  const wide = (page: Page) => page.evaluate(() => {
    const edge = document.querySelector('#box')!.getBoundingClientRect().right;
    return [...(document.documentElement.scrollWidth > innerWidth ? ['the page'] : []), ...[...document.querySelectorAll('#box *')].filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > edge + 1).map((e) => e.className)];
  });
  await a!.getByText('SHA-256 is checked on arrival').first().tap();
  expect(await wide(a!)).toEqual([]);
  const item = a!.locator('#received .item').first();
  const reach = await item.evaluate((e) => { const tip = getComputedStyle(e.querySelector('.check')!, '::after'); return parseFloat(tip.width) + parseFloat(tip.left) - e.clientWidth; });
  expect(reach).toBeLessThanOrEqual(0);
  for (const name of ['Download: a.jpg', 'Download: 6 photos']) await a!.getByRole('button', { name }).click();
  await expect(a!.getByText('Verified with SHA-256')).toHaveCount(2);
  for (const page of [host, a!]) {
    await page.evaluate(() => { for (const d of document.querySelectorAll<HTMLDetailsElement>('#box details')) d.open = true; });
    expect(await wide(page)).toEqual([]);
  }
});
