import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';

const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const file = (name: string, buffer: Buffer) => ({ name, mimeType: 'application/octet-stream', buffer });

async function device(browser: Browser, o: { relay?: boolean; path?: string } = {}): Promise<Page> {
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
const create = async (page: Page) => {
  await page.getByRole('button', { name: 'Receive' }).click();
  await page.getByRole('button', { name: 'Create a link' }).click();
};
const linkOf = async (host: Page) => {
  await host.getByRole('button', { name: 'Copy link' }).click();
  return host.evaluate(() => navigator.clipboard.readText());
};
const connected = (page: Page, how: RegExp | string = /Connected/) => expect(page.getByRole('status')).toHaveText(how, { timeout: 20_000 });
async function pair(browser: Browser, o: { relay?: boolean } = {}) {
  const host = await device(browser, o);
  await create(host);
  const link = await linkOf(host);
  const guest = await device(browser, { ...o, path: link });
  await Promise.all([connected(host), connected(guest)]);
  return { host, guest, link };
}
async function fetchFile(page: Page, name: string) {
  const saved = page.waitForEvent('download', { timeout: 35_000 });
  await page.getByRole('button', { name: `Download: ${name}` }).click();
  const d = await saved;
  return { name: d.suggestedFilename(), data: await readFile(await d.path()) };
}

test('a file goes over a direct connection and arrives byte for byte', async ({ browser }) => {
  const host = await device(browser);
  const data = randomBytes(20_000_000);
  await host.locator('#files').setInputFiles(file('Holiday film.mp4', data)); // adding a file makes the link
  const link = await linkOf(host);
  const guest = await device(browser, { path: link });
  await Promise.all([connected(host, 'Connected directly'), connected(guest, 'Connected directly')]);
  expect(guest.url()).not.toContain('#');
  const got = await fetchFile(guest, 'Holiday film.mp4');
  expect(got.name).toBe('Holiday film.mp4');
  expect(sha(got.data)).toBe(sha(data));
  await guest.getByText('Verified with SHA-256').click();
  await expect(guest.locator('.proof code')).toHaveText(sha(data));
  await expect(host.getByText(', arrived')).toBeVisible();
  await host.getByText('Verified with SHA-256').click();
  await expect(host.locator('.proof code')).toHaveText(sha(data));
});

test('without a direct connection it goes through the server, which only sees sealed data', async ({ browser }) => {
  const host = await device(browser, { relay: true });
  const seen: Buffer[] = [];
  host.on('websocket', (ws) => ws.on('framesent', ({ payload }) => { seen.push(Buffer.from(payload)); }));
  await create(host);
  const link = await linkOf(host);
  const guest = await device(browser, { relay: true, path: link });
  await connected(guest, 'Connected through our server');
  const data = Buffer.concat([Buffer.from('FINDME-CONTENT'), randomBytes(6_000_000)]);
  await host.locator('#files').setInputFiles(file('FINDME-NAME.bin', data));
  const got = await fetchFile(guest, 'FINDME-NAME.bin');
  expect(sha(got.data)).toBe(sha(data));
  await guest.getByRole('button', { name: 'End-to-end encrypted' }).click();
  await expect(guest.getByText(/has used [\d.]+ MB of the 2.1 GB/)).toBeVisible();
  const wire = Buffer.concat(seen);
  expect(wire.length).toBeGreaterThan(data.length);
  expect(wire.includes('FINDME')).toBe(false);
  expect(wire.includes(link.split('.').at(-1)!)).toBe(false);
});

test('a transfer survives losing its direct connection', async ({ browser }) => {
  const { host, guest } = await pair(browser);
  await connected(guest, 'Connected directly');
  const data = randomBytes(45_000_000);
  await host.locator('#files').setInputFiles(file('big.bin', data));
  const got = fetchFile(guest, 'big.bin');
  await expect.poll(() => guest.locator('progress').evaluate((p: HTMLProgressElement) => p.value), { intervals: [5] }).toBeGreaterThan(0.02);
  await host.evaluate(() => (globalThis as unknown as { cut: () => void }).cut());
  expect(sha((await got).data)).toBe(sha(data));
});

test('a folder arrives as a zip with everything in it', async ({ browser }, info) => {
  const { host, guest } = await pair(browser);
  const root = join(info.outputDir, 'Trip');
  await mkdir(join(root, 'day 1'), { recursive: true });
  await Promise.all([writeFile(join(root, 'day 1', 'a.txt'), 'first'), writeFile(join(root, 'b.txt'), 'second'), writeFile(join(root, 'empty'), '')]);
  await host.locator('#folder').setInputFiles(root);
  const got = await fetchFile(guest, 'Trip');
  expect(got.name).toBe('Trip.zip');
  for (const part of ['Trip/day 1/a.txt', 'first', 'Trip/b.txt', 'second', 'Trip/empty']) expect(got.data.includes(part)).toBe(true);
});

test('text goes both ways and is never treated as a page', async ({ browser }) => {
  const { host, guest } = await pair(browser);
  const nasty = '<img src=x onerror="document.title=1"> مرحبا 👋';
  for (const [from, to] of [[host, guest], [guest, host]] as const) {
    await from.getByRole('button', { name: 'Text', exact: true }).click();
    await from.getByLabel('Text to send').fill(nasty);
    await from.getByRole('button', { name: 'Send text' }).click();
    await expect(to.locator('#received').getByText(nasty)).toBeVisible();
    expect(await to.locator('#received img').count()).toBe(0);
  }
});

test('the short code works, and three wrong tries switch it off but not the link', async ({ browser }) => {
  const host = await device(browser);
  await create(host);
  const code = (await host.locator('.code').textContent())!;
  const link = await linkOf(host);
  const wrong = code.slice(0, -1) + (code.endsWith('B') ? 'C' : 'B');
  const type = async (typed: string) => {
    const page = await device(browser);
    await page.getByRole('button', { name: 'Receive' }).click();
    await page.getByLabel('Enter the code').fill(typed);
    return page;
  };
  for (let i = 0; i < 3; i++) await expect((await type(wrong)).getByText('That code isn\'t right')).toBeVisible();
  await expect((await type(code)).getByText('That code was switched off')).toBeVisible();
  await expect(host.getByText('The link still works')).toBeVisible();
  await connected(await device(browser, { path: link }));
  await connected(host);

  const other = await device(browser);
  await create(other);
  await connected(await type((await other.locator('.code').textContent())!.toLowerCase().replace('-', ' ')));
});

test('a third device is turned away, and reloading either page reconnects', async ({ browser }) => {
  const { host, guest, link } = await pair(browser);
  await expect((await device(browser, { path: link })).getByText('Two devices are already connected')).toBeVisible();
  for (const page of [guest, host]) {
    await page.reload();
    await Promise.all([connected(host), connected(guest)]);
  }
  await guest.locator('#files').setInputFiles(file('back.txt', Buffer.from('still works')));
  expect((await fetchFile(host, 'back.txt')).data.toString()).toBe('still works');
  await guest.close();
  await expect(host.getByRole('status')).toHaveText('They\'re offline');
  await host.getByRole('button', { name: 'Disconnect' }).click();
  await expect(host.getByText('Disconnected', { exact: true })).toBeVisible();
  await expect((await device(browser, { path: link })).getByText('That link has expired')).toBeVisible();
});

test('both devices show the same number, and either can disconnect', async ({ browser }) => {
  for (const who of ['host', 'guest'] as const) {
    const pages = await pair(browser);
    const numbers = await Promise.all([pages.host, pages.guest].map(async (page) => {
      await page.getByRole('button', { name: 'End-to-end encrypted' }).click();
      return page.locator('#digits').textContent();
    }));
    expect(numbers[0]).toMatch(/^\d{3} \d{3}$/);
    expect(numbers[1]).toBe(numbers[0]);
    await pages[who].getByRole('button', { name: 'Disconnect' }).click();
    for (const page of [pages.host, pages.guest]) await expect(page.getByText('Disconnected', { exact: true })).toBeVisible();
  }
});

test('somebody without the secret can\'t end a room or get extra guesses', async ({ browser }) => {
  const host = await device(browser);
  await create(host);
  const code = (await host.locator('.code').textContent())!;
  const stranger = await device(browser);
  const said = await stranger.evaluate((room) => new Promise<string[]>((resolve) => {
    const heard: string[] = [];
    const ws = new WebSocket(`${location.origin.replace('http', 'ws')}/api/rooms/${room}/ws`, ['drop.v1', 'x'.repeat(22), 'y'.repeat(22)]);
    // A real public share, sent four times: only the first may be answered.
    const hello = { t: 'hs', d: { s: 'hello', how: 'code', nonce: 'A'.repeat(22), y: '1rrEgPLDhsOU78fEetuZJdzSYwtk8kDFD40O7EgrkVc' } };
    ws.onmessage = ({ data }) => { heard.push(JSON.parse(data as string).t as string); };
    ws.onopen = () => { ws.send('{"t":"end"}'); };
    setTimeout(() => { for (let i = 0; i < 4; i++) ws.send(JSON.stringify(hello)); }, 300);
    setTimeout(() => { ws.close(); resolve(heard); }, 1500);
  }), code.slice(0, 4));
  expect(said.filter((t) => t === 'hs')).toHaveLength(1);
  await expect(host.locator('.code')).toHaveText(code);
  // Wrong tries still count after the host reloads the page.
  const wrong = code.slice(0, -1) + (code.endsWith('B') ? 'C' : 'B');
  for (let i = 0; i < 3; i++) {
    const page = await device(browser);
    await page.getByRole('button', { name: 'Receive' }).click();
    await page.getByLabel('Enter the code').fill(wrong);
    await expect(page.getByText(/isn't right|switched off/)).toBeVisible();
    if (i === 1) { await host.reload(); await expect(host.getByRole('status')).toHaveText('Waiting for the other device'); }
  }
  await expect(host.getByText('The link still works')).toBeVisible();
});

test('several files can be downloaded at once, and nothing is added after the end', async ({ browser }) => {
  const { host, guest } = await pair(browser);
  await host.locator('#files').setInputFiles([file('a.txt', Buffer.from('a')), file('b.txt', Buffer.from('b'))]);
  await guest.getByRole('button', { name: 'Download all' }).click();
  await expect(guest.locator('.proof:not([hidden])')).toHaveCount(2);
  await host.getByRole('button', { name: 'Disconnect' }).click();
  await expect(host.getByText('Disconnected', { exact: true })).toBeVisible();
  await host.locator('#files').setInputFiles(file('late.txt', Buffer.from('late')));
  await expect(host.getByText('late.txt')).toHaveCount(0);
});

test('download all stops where the free space ends', async ({ browser }) => {
  const { host, guest } = await pair(browser);
  await guest.evaluate(() => { navigator.storage.estimate = async () => ({ quota: 4_000_000, usage: 0 }); });
  await host.locator('#files').setInputFiles([file('one.bin', randomBytes(3_000_000)), file('two.bin', randomBytes(3_000_000))]);
  await guest.getByRole('button', { name: 'Download all' }).click();
  await expect(guest.getByText('There isn\'t enough free space on this device.')).toHaveCount(1);
  await expect(guest.locator('.proof:not([hidden])')).toHaveCount(1);
});

test('a guest can disconnect both while the server is out of reach', async ({ browser }) => {
  const { host, guest } = await pair(browser);
  await connected(guest, 'Connected directly');
  await guest.evaluate(() => (globalThis as unknown as { cutServer: () => void }).cutServer());
  await guest.waitForTimeout(500);
  await guest.getByRole('button', { name: 'Disconnect' }).click();
  await expect(host.getByText('Disconnected', { exact: true })).toBeVisible();
});

test('saving a folder twice at once makes one zip', async ({ browser }, info) => {
  const { host, guest } = await pair(browser);
  const root = join(info.outputDir, 'Twice');
  await mkdir(root, { recursive: true });
  await Promise.all([writeFile(join(root, 'a.bin'), randomBytes(5_000_000)), writeFile(join(root, 'b.txt'), 'b')]);
  await host.locator('#folder').setInputFiles(root);
  const saved: string[] = [];
  guest.on('download', (d) => saved.push(d.suggestedFilename()));
  await guest.getByRole('button', { name: 'Download: Twice' }).click();
  await guest.getByRole('button', { name: 'Save again: Twice' }).dblclick();
  await expect.poll(() => saved.length).toBe(3);
  // One file on disk for each of the two files, and one for the zip.
  const kept = await guest.evaluate(async () => {
    let n = 0;
    for await (const dir of (await navigator.storage.getDirectory()).values()) if (dir.kind === 'directory') for await (const _ of (dir as FileSystemDirectoryHandle).keys()) n++;
    return n;
  });
  expect(kept).toBe(3);
});

test('a download can be paused and goes on from there', async ({ browser }) => {
  const { host, guest } = await pair(browser);
  await connected(guest, 'Connected directly');
  const data = randomBytes(48_000_000);
  await host.locator('#files').setInputFiles(file('big.bin', data));
  const got = fetchFile(guest, 'big.bin');
  await guest.getByRole('button', { name: 'Pause: big.bin' }).click();
  await expect(guest.getByText(/ of 48 MB, paused/)).toBeVisible();
  const at = await guest.locator('progress').evaluate((p: HTMLProgressElement) => p.value);
  await guest.getByRole('button', { name: 'Resume: big.bin' }).click();
  expect(await guest.locator('progress').evaluate((p: HTMLProgressElement) => p.value)).toBeGreaterThanOrEqual(at);
  expect(sha((await got).data)).toBe(sha(data));
});

test('a folder can be looked through before downloading it', async ({ browser }, info) => {
  const { host, guest } = await pair(browser);
  const root = join(info.outputDir, 'Trip');
  await mkdir(join(root, 'day 1'), { recursive: true });
  await Promise.all([writeFile(join(root, 'day 1', 'a.txt'), 'first'), writeFile(join(root, 'b.txt'), 'second')]);
  await host.locator('#folder').setInputFiles(root);
  await guest.getByText('See what\'s inside').click();
  await expect(guest.locator('.inside li').filter({ hasText: 'day 1/a.txt' })).toContainText('5 bytes');
  await expect(guest.locator('.inside li')).toHaveCount(2);
});

test('a link that was sent can be opened, and nothing else can', async ({ browser }) => {
  const { host, guest } = await pair(browser);
  for (const text of ['https://example.com/a?b=c', 'javascript:alert(1)', 'data:text/html,hi', 'see https://example.com', 'file:///etc/passwd']) {
    // Pasting anywhere fills the text box and waits.
    await host.evaluate((t) => { const data = new DataTransfer(); data.setData('text/plain', t); document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); }, text);
    await expect(host.getByLabel('Text to send')).toHaveValue(text);
    await host.getByRole('button', { name: 'Send text' }).click();
    await expect(guest.locator('#received').getByText(text, { exact: true })).toBeVisible();
  }
  const open = guest.locator('#received a');
  await expect(open).toHaveCount(1);
  await expect(open).toHaveAttribute('href', 'https://example.com/a?b=c');
  await expect(open).toHaveAttribute('rel', 'noopener noreferrer');
  await host.getByRole('button', { name: 'Text', exact: true }).click();
  await host.keyboard.press('Escape');
  await expect(host.getByLabel('Text to send')).toBeHidden();
});

test('auto-download is off until it\'s switched on, and finished things can be cleared', async ({ browser }) => {
  const { host, guest } = await pair(browser);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await host.locator('#files').setInputFiles([file('photo.png', png), file('fake.png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))]);
  await expect(guest.getByRole('button', { name: 'Download: photo.png' })).toBeVisible();
  await expect(guest.locator('.proof:not([hidden])')).toHaveCount(0);
  const saved: string[] = [];
  guest.on('download', (d) => saved.push(d.suggestedFilename()));
  await guest.getByRole('switch', { name: 'Auto-download' }).check();
  await expect.poll(() => saved.toSorted()).toEqual(['fake.png', 'photo.png']);
  await host.locator('#files').setInputFiles(file('later.txt', Buffer.from('later')));
  await expect.poll(() => saved.length).toBe(3);
  // Only the real picture gets a preview.
  await expect(guest.locator('.tile canvas')).toHaveCount(1);
  for (const page of [host, guest]) {
    await page.getByRole('button', { name: 'Clear finished' }).click();
    await expect(page.locator('.item')).toHaveCount(0);
  }
  await guest.reload(); // a fresh page has nothing, so it's offered again
  await expect(guest.locator('.item')).toHaveCount(3);
  await expect(host.locator('.item')).toHaveCount(3);
});

test('the tab says when it\'s done, even while nobody is looking at it', async ({ browser }) => {
  const { host, guest } = await pair(browser);
  await guest.evaluate(() => {
    // What a background tab is like.
    Object.defineProperty(document, 'hidden', { get: () => true });
    globalThis.requestAnimationFrame = () => 0;
    // And one where sound isn't allowed at all.
    Object.assign(globalThis, { AudioContext: undefined });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await host.locator('#files').setInputFiles(file('a.bin', randomBytes(3_000_000)));
  await fetchFile(guest, 'a.bin');
  await expect(guest).toHaveTitle('Done - Drop');
});

test('the water keeps moving on a slow computer', async ({ page }) => {
  await page.addInitScript(() => {
    const proto = CanvasRenderingContext2D.prototype as unknown as { putImageData: (...a: unknown[]) => void };
    const put = proto.putImageData;
    const seen = { frames: 0 };
    Object.assign(globalThis, { seen });
    proto.putImageData = function (this: { canvas: HTMLCanvasElement }, ...a) { if (this.canvas.id === 'water') seen.frames++; put.apply(this, a); };
  });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/');
  const slow = await page.context().newCDPSession(page);
  await slow.send('Emulation.setCPUThrottlingRate', { rate: 6 });
  await page.waitForTimeout(1500);
  const frames = () => page.evaluate(() => (globalThis as unknown as { seen: { frames: number } }).seen.frames);
  const before = await frames();
  await page.waitForTimeout(2000);
  expect((await frames()) - before).toBeGreaterThan(16);
});

test('a hiccup on the server doesn\'t stop a link from being made', async ({ browser }) => {
  const page = await device(browser);
  let failures = 0;
  await page.route('**/api/rooms', (route) => (failures++ < 2 ? route.fulfill({ status: 500 }) : route.continue()));
  await create(page);
  await expect(page.locator('.code')).toBeVisible();
  expect(failures).toBe(3);
});

test('the page loads nothing from anywhere else', async ({ page }) => {
  const trouble: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') trouble.push(m.text()); });
  page.on('request', (r) => { if (new URL(r.url()).origin !== new URL(page.url()).origin && page.url() !== 'about:blank') trouble.push(r.url()); });
  await page.goto('/', { waitUntil: 'networkidle' });
  expect(trouble).toEqual([]);
});

test('the server refuses other sites and nonsense', async ({ request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const key = 'a'.repeat(22);
  expect((await request.post('/api/rooms', { data: { key } })).status()).toBe(403);
  expect((await request.post('/api/rooms', { data: { key }, headers: { Origin: 'https://evil.example' } })).status()).toBe(403);
  expect((await request.post('/api/rooms', { data: { key: 'short' }, headers: { Origin: origin } })).status()).toBe(400);
  expect((await request.post('/api/rooms', { data: 'x'.repeat(5000), headers: { Origin: origin } })).status()).toBe(413);
  expect((await request.get('/api/rooms/BCDF/ws', { headers: { Origin: origin } })).status()).toBe(426);
  expect((await request.get('/api/other', { headers: { Origin: origin } })).status()).toBe(404);
  const headers = (await request.get('/')).headers();
  expect(headers['content-security-policy']).toContain("default-src 'none'");
  expect(headers['referrer-policy']).toBe('no-referrer');
});

test('fits a small phone', async ({ browser }) => {
  const page = await (await browser.newContext({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true })).newPage();
  await page.goto('/');
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= 320);
  expect(await fits()).toBe(true);
  await create(page);
  await expect(page.locator('.code')).toBeVisible();
  expect(await fits()).toBe(true);
});
