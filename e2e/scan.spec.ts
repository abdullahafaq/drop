// Getting in with the camera. The camera is played by a canvas that shows the other screen at an angle.
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { connected, device } from './devices.ts';

declare global { interface Window { point: (picture: string) => Promise<void>; cameras: MediaStreamTrack[] } }

async function camera(browser: Browser, path: string, refuse = false): Promise<Page> {
  const page = await device(browser);
  await page.addInitScript((no) => {
    window.cameras = [];
    const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 });
    const ink = canvas.getContext('2d')!;
    let seen: ImageBitmap | null = null;
    window.point = async (picture) => { seen = await createImageBitmap(new Blob([Uint8Array.from(atob(picture), (c) => c.charCodeAt(0))], { type: 'image/png' })); };
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => {
      if (no) throw new DOMException('no', 'NotAllowedError');
      setInterval(() => {
        ink.setTransform(1, 0, 0, 1, 0, 0);
        ink.fillStyle = '#4a4038';
        ink.fillRect(0, 0, 1280, 720);
        if (!seen) return;
        // Held crooked, a little tilted, and not quite sharp.
        ink.setTransform(0.95, 0.16, -0.1, 0.9, 660, 350);
        ink.filter = 'blur(1px) brightness(0.85)';
        ink.drawImage(seen, -210, -210, 420, 420);
        ink.filter = 'none';
      }, 50);
      const stream = canvas.captureStream(20);
      window.cameras.push(...stream.getTracks());
      return stream;
    } } });
  }, refuse);
  await page.goto(path);
  await page.getByRole('button', { name: path === '/' ? 'Receive' : 'Join one' }).click();
  await page.getByRole('button', { name: 'Scan the QR code' }).click();
  return page;
}
async function host(browser: Browser, path: string) {
  const page = await device(browser, { path });
  await page.getByRole('button', { name: path === '/' ? 'Receive' : 'Join one' }).click();
  await page.getByRole('button', { name: path === '/' ? 'Create a link' : 'Open a room' }).click();
  const picture = (await page.locator('.qr').screenshot()).toString('base64');
  return { page, picture };
}


for (const [name, from, to] of [['two devices', '/', '/'], ['a group', '/group', '/group'], ['a group, from the page for two devices', '/group', '/']] as const) test(`scanning the code connects ${name}`, async ({ browser }) => {
  const { page, picture } = await host(browser, from);
  const guest = await camera(browser, to);
  await expect(guest.getByText('Point it at the code on the other screen')).toBeVisible();
  await guest.evaluate((p) => window.point(p), picture);
  await connected(guest);
  if (from === to) expect(await guest.evaluate(() => window.cameras.map((t) => t.readyState))).toEqual(['ended']);
  await expect(page.getByRole('status')).toHaveText(/onnected/);
});

test('going back turns the camera off, and a refusal is explained', async ({ browser }) => {
  const page = await camera(browser, '/');
  await expect(page.getByText('Point it at the code on the other screen')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByLabel('Enter the code')).toBeVisible();
  expect(await page.evaluate(() => window.cameras.map((t) => t.readyState))).toEqual(['ended']);
  const refused = await camera(browser, '/', true);
  await expect(refused.getByText(/isn't allowed to use the camera/)).toBeVisible();
  await refused.getByRole('button', { name: 'Cancel' }).click();
  await expect(refused.getByLabel('Enter the code')).toBeVisible();
});
