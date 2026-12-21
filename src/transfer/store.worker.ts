import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { Bytes } from '../crypto/bytes.ts';
import type { StoreJob, StoreReply } from './store.ts';

interface SyncHandle { write(data: Bytes, options: { at: number }): number; flush(): void; close(): void }
/** Received files have ids above 0. The rest, zips made here, need no hash: every file in them is checked already. */
interface Entry { at: number; hash: ReturnType<typeof sha256.create> | null; handle: SyncHandle | null; file: FileSystemFileHandle | null; parts: Bytes[] }

let folder: FileSystemDirectoryHandle | null = null;
const entries = new Map<number, Entry>();
const reply = (message: StoreReply) => self.postMessage(message);

async function open(id: number): Promise<Entry> {
  let entry = entries.get(id);
  if (entry) return entry;
  const file = (await folder?.getFileHandle(String(id), { create: true })) ?? null;
  const handle = file ? await (file as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle() : null;
  entry = { at: 0, hash: id > 0 ? sha256.create() : null, handle, file, parts: [] };
  entries.set(id, entry);
  return entry;
}
async function discard(id: number) {
  const entry = entries.get(id);
  entries.delete(id);
  entry?.handle?.close();
  await folder?.removeEntry(String(id)).catch(() => { /* wasn't there */ });
}

const jobs = {
  async open({ dir }: Extract<StoreJob, { t: 'open' }>) {
    try {
      folder = await (await navigator.storage.getDirectory()).getDirectoryHandle(dir, { create: true });
      // Some private windows have a folder but can't write to it, so try.
      await open(0);
      await discard(0);
    } catch { folder = null; entries.clear(); }
    reply({ t: 'ready', disk: folder !== null });
  },
  async write({ id, at, data }: Extract<StoreJob, { t: 'write' }>) {
    if (at === 0 && entries.has(id)) await discard(id);
    if (at > 0 && !entries.has(id)) return; // cancelled a moment ago
    const entry = await open(id);
    if (entry.at !== at) throw new Error('out of order');
    if (entry.handle) {
      if (entry.handle.write(data, { at }) !== data.length) throw new DOMException('disk full', 'QuotaExceededError');
    } else entry.parts.push(data);
    entry.hash?.update(data);
    entry.at += data.length;
    reply({ t: 'written', id, at: entry.at });
  },
  async finish({ id }: Extract<StoreJob, { t: 'finish' }>) {
    const entry = await open(id);
    entries.delete(id);
    entry.handle?.flush();
    entry.handle?.close();
    const file = entry.file ? await entry.file.getFile() : new Blob(entry.parts);
    reply({ t: 'finished', id, size: entry.at, sha256: entry.hash ? bytesToHex(entry.hash.digest()) : '', file });
  },
  async discard({ id }: Extract<StoreJob, { t: 'discard' }>) { await discard(id); },
};

let tail: Promise<unknown> = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<StoreJob>) => {
  tail = tail.then(() => (jobs[data.t] as (job: StoreJob) => Promise<void>)(data)).catch(async (error: unknown) => {
    if (data.t === 'open') return;
    await discard(data.id).catch(() => {});
    reply({ t: 'failed', id: data.id, full: error instanceof DOMException && error.name === 'QuotaExceededError' });
  });
};
