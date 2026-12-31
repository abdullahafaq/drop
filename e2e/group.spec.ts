import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { connected, device, fetchFile, file, linkOf, sha } from './devices.ts';

async function open(browser: Browser, o: { relay?: boolean } = {}) {
  const host = await device(browser, { ...o, path: '/group' });
  await host.getByRole('button', { name: 'Join one' }).click();
  await host.getByRole('button', { name: 'Open a room' }).click();
  const code = (await host.locator('.code').textContent())!;
  return { host, link: await linkOf(host), code };
}
const join = async (browser: Browser, link: string, name: string, o: { relay?: boolean } = {}) => {
  const page = await device(browser, { ...o, path: link });
  await page.getByLabel('You\'re shown as').fill(name);
  await page.getByLabel('You\'re shown as').blur();
  await connected(page);
  return page;
};
const type = async (browser: Browser, code: string, path = '/group') => {
  const page = await device(browser, { path });
  await page.getByRole('button', { name: path === '/' ? 'Receive' : 'Join one' }).click();
  await page.getByLabel('Enter the code').fill(code);
  return page;
};
const person = (host: Page, name: string) => host.locator('#people .item').filter({ hasText: name });

for (const relay of [false, true]) test(`everyone gets the same file${relay ? ' through the server, sealed' : ''}, also whoever joins later`, async ({ browser }) => {
  const { host, link } = await open(browser, { relay });
  const seen: Buffer[] = [];
  host.on('websocket', (ws) => ws.on('framesent', ({ payload }) => { seen.push(Buffer.from(payload)); }));
  await host.reload(); // the room survives it, and the listener sees the new connection
  const guests = await Promise.all(['Sara', 'Omar', 'Lina'].map((name) => join(browser, link, name, { relay })));
  await expect(host.getByRole('status')).toHaveText('3 people connected');
  const data = Buffer.concat([Buffer.from('FINDME-CONTENT'), randomBytes(4_000_000)]);
  await host.locator('#files').setInputFiles(file('FINDME.bin', data));
  for (const got of await Promise.all(guests.map((g) => fetchFile(g, 'FINDME.bin')))) expect(sha(got.data)).toBe(sha(data));
  await expect(host.getByText('everyone has it')).toBeVisible();
  const late = await join(browser, link, 'Late', { relay });
  await expect(host.getByText('3 of 4 have it')).toBeVisible();
  await host.getByText('See who has it').click();
  await expect(host.locator('.who li').filter({ hasText: 'Late' })).toContainText('not yet');
  expect(sha((await fetchFile(late, 'FINDME.bin')).data)).toBe(sha(data));
  await expect(host.getByText('everyone has it')).toBeVisible();
  if (relay) {
    const wire = Buffer.concat(seen);
    expect(wire.length).toBeGreaterThan(data.length * 4);
    expect(wire.includes('FINDME')).toBe(false);
    expect(wire.includes('Sara')).toBe(false);
  }
});

test('a guest can leave without disturbing anyone, and only the host closes the room', async ({ browser }) => {
  const { host, link } = await open(browser);
  const [a, b] = await Promise.all([join(browser, link, 'Sara'), join(browser, link, 'Omar')]);
  await a.getByRole('button', { name: 'Leave' }).click();
  await expect(a.getByText('Disconnected', { exact: true })).toBeVisible();
  await expect(person(host, 'Sara')).toHaveCount(0);
  await expect(host.getByRole('status')).toHaveText('1 person connected');
  await host.getByRole('button', { name: 'Text', exact: true }).click();
  await host.getByLabel('Text to send').fill('still here');
  await host.getByRole('button', { name: 'Send text' }).click();
  await expect(b.locator('#received').getByText('still here')).toBeVisible();
  await expect(a.locator('#received').getByText('still here')).toHaveCount(0);
  host.on('dialog', (d) => void d.accept());
  await host.getByRole('button', { name: 'Close room' }).click();
  for (const page of [host, b]) await expect(page.getByText('Disconnected', { exact: true })).toBeVisible();
  await expect((await device(browser, { path: link })).getByText('That link has expired')).toBeVisible();
});

test('what guests send reaches everyone, even with the same names and numbers', async ({ browser }) => {
  const { host, link } = await open(browser);
  const [a, b, c] = await Promise.all([join(browser, link, 'Sara'), join(browser, link, 'Sara'), join(browser, link, 'Omar')]);
  const [one, two] = [randomBytes(3_000_000), randomBytes(3_000_000)];
  await a.locator('#files').setInputFiles(file('one.bin', one));
  await b.locator('#files').setInputFiles(file('two.bin', two));
  await c.getByRole('button', { name: 'Text', exact: true }).click();
  await c.getByLabel('Text to send').fill('hello all');
  await c.getByRole('button', { name: 'Send text' }).click();
  // Both at once, into the same store. Nothing is saved on the host's device before it asks.
  const saved = new Map<string, string>();
  host.on('download', (d) => { void d.path().then(async (path) => saved.set(d.suggestedFilename(), sha(await readFile(path)))); });
  await expect(a.getByText('everyone can get it')).toBeVisible();
  await expect(host.locator('#received .item')).toHaveCount(3);
  expect(saved.size).toBe(0);
  await host.getByRole('button', { name: 'Download all' }).click();
  await expect.poll(() => Object.fromEntries(saved), { timeout: 20_000 }).toEqual({ 'one.bin': sha(one), 'two.bin': sha(two) });
  for (const page of [host, c]) {
    await expect(page.getByText(/^From Sara, /)).toHaveCount(1);
    await expect(page.getByText(/^From Sara 2, /)).toHaveCount(1);
  }
  // Everybody has the others' things, and not their own.
  expect(sha((await fetchFile(b, 'one.bin')).data)).toBe(sha(one));
  expect(sha((await fetchFile(c, 'two.bin')).data)).toBe(sha(two));
  await expect(a.locator('#received .item')).toHaveCount(2);
  await expect(a.locator('#received').getByText('hello all')).toBeVisible();
  // What arrived stays when its sender goes, also for whoever comes later.
  await a.getByRole('button', { name: 'Leave' }).click();
  await expect(host.locator('#people .item')).toHaveCount(2);
  await expect(host.locator('#received .item')).toHaveCount(3);
  const late = await join(browser, link, 'Late');
  expect(sha((await fetchFile(late, 'one.bin')).data)).toBe(sha(one));
});

test('nothing is listed twice after the host reloads, and a guest can take things back', async ({ browser }) => {
  const { host, link } = await open(browser);
  const [a, b] = await Promise.all([join(browser, link, 'Sara'), join(browser, link, 'Omar')]);
  await a.locator('#files').setInputFiles([file('keep.txt', Buffer.from('keep')), file('back.txt', Buffer.from('back'))]);
  expect((await fetchFile(b, 'keep.txt')).data.toString()).toBe('keep');
  await host.reload();
  await expect(host.getByRole('status')).toHaveText('2 people connected', { timeout: 20_000 });
  await expect(host.locator('#received .item')).toHaveCount(2);
  await expect(b.getByRole('button', { name: 'Download: back.txt' })).toBeVisible();
  await expect(b.locator('#received .item')).toHaveCount(2);
  await expect(b.getByRole('button', { name: 'Save again: keep.txt' })).toBeVisible();
  await expect(a.locator('#received .item')).toHaveCount(0);
  await a.getByRole('button', { name: 'Remove: back.txt' }).click();
  for (const page of [host, b]) await expect(page.locator('#received .item')).toHaveCount(1);
});

test('a guest who leaves halfway takes the unfinished file along', async ({ browser }) => {
  const { host, link } = await open(browser, { relay: true });
  const [a, b] = await Promise.all([join(browser, link, 'Sara', { relay: true }), join(browser, link, 'Omar', { relay: true })]);
  await a.locator('#files').setInputFiles(file('big.bin', randomBytes(45_000_000)));
  await b.getByRole('button', { name: 'Download: big.bin' }).click();
  a.on('dialog', (d) => void d.accept());
  await a.getByRole('button', { name: 'Leave' }).click();
  for (const page of [host, b]) await expect(page.locator('#received .item')).toHaveCount(0);
});

test('somebody whose phone dies halfway doesn\'t keep the others waiting', async ({ browser }) => {
  const { host, link } = await open(browser, { relay: true });
  await host.clock.install();
  await host.reload();
  const [a, b] = await Promise.all([join(browser, link, 'Sara', { relay: true }), join(browser, link, 'Omar', { relay: true })]);
  await a.locator('#files').setInputFiles([1, 2, 3, 4].map((n) => file(`big${n}.bin`, randomBytes(12_000_000))));
  await expect(b.locator('#received .item')).toHaveCount(4);
  await b.getByRole('button', { name: 'Download all' }).click();
  await a.context().close();
  // Something else gets through meanwhile.
  await host.locator('#files').setInputFiles(file('small.txt', Buffer.from('small')));
  expect((await fetchFile(b, 'small.txt')).data.toString()).toBe('small');
  await host.clock.fastForward(95_000);
  await expect(b.locator('#received .item').filter({ hasNotText: /MB$|small/ })).toHaveCount(0);
  for (const row of await b.locator('#received .item').all()) await expect(row).not.toHaveAttribute('data-state', 'moving');
});

test('pausing or cancelling on the host\'s phone stops nothing for the others', async ({ browser }) => {
  const { host, link } = await open(browser, { relay: true });
  const [a, b] = await Promise.all([join(browser, link, 'Sara', { relay: true }), join(browser, link, 'Omar', { relay: true })]);
  const data = randomBytes(30_000_000);
  await a.locator('#files').setInputFiles(file('big.bin', data));
  await host.getByRole('button', { name: 'Download: big.bin' }).click();
  await expect(host.getByRole('button', { name: 'Pause: big.bin' })).toBeHidden();
  await host.getByRole('button', { name: 'Cancel: big.bin' }).click();
  expect(sha((await fetchFile(b, 'big.bin')).data)).toBe(sha(data));
  await expect(host.getByRole('button', { name: 'Download: big.bin' })).toBeVisible();
});

test('a locked group lets nobody new in, but members can come back', async ({ browser }) => {
  const { host, link } = await open(browser);
  const [a, b] = await Promise.all([join(browser, link, 'Sara'), join(browser, link, 'Omar')]);
  await host.getByRole('switch', { name: /Lock/ }).check();
  await expect((await device(browser, { path: link })).getByText('This group is locked')).toBeVisible();
  // Twice, the second time halfway through pairing.
  await a.reload({ waitUntil: 'commit' });
  await a.waitForTimeout(150);
  await a.reload();
  await connected(a);
  await host.reload();
  await expect(host.getByRole('status')).toHaveText('2 people connected', { timeout: 20_000 });
  await expect(host.getByRole('switch', { name: /Lock/ })).toBeChecked();
  await host.getByRole('switch', { name: /Lock/ }).uncheck();
  // Removing somebody locks it again.
  host.on('dialog', (d) => void d.accept());
  await host.getByRole('button', { name: 'Remove: Omar' }).click();
  await expect(b.getByText('You were removed from this group')).toBeVisible();
  await expect(person(host, 'Omar')).toHaveCount(0);
  await expect((await device(browser, { path: link })).getByText('This group is locked')).toBeVisible();
  await expect(host.getByRole('status')).toHaveText('1 person connected');
});

test('several people can type the code at the same moment, and wrong ones switch it off', async ({ browser }) => {
  test.slow(); // opens thirteen pages
  const { host, code } = await open(browser);
  const guests = await Promise.all(Array.from({ length: 6 }, () => type(browser, code)));
  for (const g of guests) await connected(g);
  await expect(host.getByRole('status')).toHaveText('6 people connected');
  await Promise.all(guests.slice(1).map((g) => g.close()));
  const wrong = code.slice(0, -1) + (code.endsWith('B') ? 'C' : 'B');
  await host.getByText('Invite more people').click();
  // Places are kept for a while, so there's room for one at a time.
  for (let i = 0; i < 5; i++) { const g = await type(browser, wrong); await expect(g.getByText('That code isn\'t right')).toBeVisible(); await g.close(); }
  await expect(host.getByText('switched off after 5 wrong tries')).toBeVisible();
  await expect((await type(browser, code)).getByText('That code was switched off')).toBeVisible();
  // Somebody who came in with the code still gets back in.
  await guests[0]!.reload();
  await connected(guests[0]!);
});

test('somebody removed while the server is out of reach stays out, also after a reload', async ({ browser }) => {
  const { host, link } = await open(browser);
  const guest = await join(browser, link, 'Sara');
  await host.evaluate(() => (globalThis as unknown as { cutServer: () => void }).cutServer());
  await host.waitForTimeout(500);
  host.on('dialog', (d) => void d.accept());
  await host.getByRole('button', { name: 'Remove: Sara' }).click();
  await host.reload();
  await expect(guest.getByText(/You were removed|This group is locked/)).toBeVisible();
  await expect(host.getByText('The group is locked')).toBeVisible();
  await expect(host.locator('#people .item')).toHaveCount(0);
});

test('a full group turns people away', async ({ browser }) => {
  const { host, link } = await open(browser);
  let relayed = 0;
  host.on('websocket', (ws) => ws.on('framereceived', ({ payload }) => { if (typeof payload !== 'string') relayed++; }));
  await host.reload();
  await expect(host.getByRole('status')).toHaveText('Waiting for people to join');
  const strangers = await device(browser);
  await strangers.evaluate((room) => Promise.all(Array.from({ length: 8 }, (_, i) => new Promise<void>((resolve) => {
    const ws = new WebSocket(`${location.origin.replace('http', 'ws')}/api/rooms/${room}/ws`, ['drop.v1', String(i).repeat(22), 'y'.repeat(22)]);
    ws.onmessage = () => resolve();
    // None of this is a guest's business.
    ws.onopen = () => { for (const m of [new Uint8Array(100), '{"t":"end"}', '{"t":"lock","on":true}', '{"t":"reject","to":1}']) ws.send(m); };
  }))), link.split('#')[1]!.slice(0, 4));
  await expect((await device(browser, { path: link })).getByText('This group is full')).toBeVisible();
  await strangers.close();
  expect(relayed).toBe(0); // nor can they use up what the group may send
  // Strangers never show up, and lose their places at once.
  await expect(host.locator('#people .item')).toHaveCount(0);
  await join(browser, link, 'Sara');
  await expect(host.getByRole('status')).toHaveText('1 person connected');
});

test('a code typed on the other page still works', async ({ browser }) => {
  const { host, code } = await open(browser);
  const guest = await type(browser, code, '/');
  await expect(guest).toHaveURL(/\/group$/);
  await connected(guest);
  await expect(host.getByRole('status')).toHaveText('1 person connected');
  const pair = await device(browser);
  await pair.getByRole('button', { name: 'Receive' }).click();
  await pair.getByRole('button', { name: 'Create a link' }).click();
  const other = await type(browser, (await pair.locator('.code').textContent())!);
  await expect(other).toHaveURL((url) => url.pathname === '/');
  await Promise.all([connected(pair), connected(other)]);
});

test('files added before anybody joins, and taken back, behave', async ({ browser }) => {
  const host = await device(browser, { path: '/group' });
  await host.locator('#files').setInputFiles([file('keep.txt', Buffer.from('keep')), file('drop.txt', Buffer.from('drop'))]); // opens the room
  const link = await linkOf(host);
  await expect(host.getByText('ready for whoever joins')).toHaveCount(2);
  await host.getByRole('button', { name: 'Remove: drop.txt' }).click();
  const guest = await join(browser, link, 'Sara');
  expect((await fetchFile(guest, 'keep.txt')).data.toString()).toBe('keep');
  await expect(guest.getByText('drop.txt')).toHaveCount(0);
  for (const page of [host, guest]) await page.getByRole('button', { name: 'End-to-end encrypted' }).click();
  expect(await guest.locator('#numbers output').textContent()).toBe(await host.locator('#numbers output').textContent());
});

test('the group page fits a small phone and loads nothing from anywhere else', async ({ browser }) => {
  const page = await (await browser.newContext({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true })).newPage();
  const trouble: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') trouble.push(m.text()); });
  page.on('request', (r) => { if (page.url() !== 'about:blank' && new URL(r.url()).origin !== new URL(page.url()).origin) trouble.push(r.url()); });
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= 320);
  await page.goto('/group', { waitUntil: 'networkidle' });
  expect(await fits()).toBe(true);
  await page.getByRole('button', { name: 'Join one' }).click();
  await page.getByRole('button', { name: 'Open a room' }).click();
  await expect(page.locator('.code')).toBeVisible();
  expect(await fits()).toBe(true);
  expect(trouble).toEqual([]);
});
