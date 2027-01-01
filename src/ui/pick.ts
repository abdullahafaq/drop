// Turns whatever somebody chose, dropped or pasted into bundles: single files, and folders kept together.
import { TRANSFER } from '../shared/config.ts';
import { count } from './format.ts';
import { kindOf } from './icons.ts';
import type { Picked } from '../transfer/outbox.ts';

export interface Pick { name: string; folder: boolean; files: Picked[] }

/** More loose files than this travel as one bundle. */
const LOOSE = 5;

export function fromFiles(list: Iterable<File>): Pick[] {
  const folders = new Map<string, Picked[]>();
  const loose: Picked[] = [];
  for (const file of list) {
    const path = file.webkitRelativePath || file.name;
    const top = path.includes('/') ? path.slice(0, path.indexOf('/')) : '';
    if (!top) { loose.push({ path, file }); continue; }
    const files = folders.get(top);
    if (files) files.push({ path, file }); else folders.set(top, [{ path, file }]);
  }
  return group(folders, loose);
}

function group(folders: Map<string, Picked[]>, loose: Picked[]): Pick[] {
  const picks: Pick[] = [...folders].map(([name, files]) => ({ name, folder: true, files }));
  // Photos picked together stay together, so one button saves all of them.
  const photos = loose.filter((f) => ['image', 'film'].includes(kindOf(f.path)));
  const together = photos.length > 1 && loose.length <= LOOSE;
  if (together) picks.push({ name: nameFor(photos), folder: false, files: photos });
  if (loose.length > LOOSE) picks.push({ name: nameFor(loose), folder: false, files: loose });
  else for (const p of together ? loose.filter((f) => !photos.includes(f)) : loose) picks.push({ name: p.path, folder: false, files: [p] });
  // A huge folder is split, so one message never has to describe more than the other side accepts.
  return picks.flatMap((p) => {
    const parts = Math.ceil(p.files.length / TRANSFER.filesPerBundle);
    return Array.from({ length: parts }, (_, i) => ({
      ...p, name: parts > 1 ? `${p.name} (part ${i + 1})` : p.name,
      files: p.files.slice(i * TRANSFER.filesPerBundle, (i + 1) * TRANSFER.filesPerBundle),
    }));
  });
}

/** "8 photos" says more than "8 files". */
export function nameFor(files: { path: string }[]): string {
  const kinds = new Set(files.map((f) => kindOf(f.path)));
  const only = kinds.size === 1 ? [...kinds][0] : undefined;
  return count(files.length, only === 'image' ? 'photo' : only === 'film' ? 'video' : 'file');
}

/** Must be called straight from the event: the browser empties the list right after it. */
export async function fromDrop(data: DataTransfer): Promise<Pick[]> {
  const plain = [...data.files];
  const entries = [...data.items].map((item) => item.webkitGetAsEntry?.() ?? null).filter((e) => e !== null);
  if (!entries.some((e) => e.isDirectory)) return fromFiles(plain);
  const folders = new Map<string, Picked[]>();
  const loose: Picked[] = [];
  for (const entry of entries) {
    const files: Picked[] = [];
    await walk(entry, files);
    if (entry.isDirectory) { if (files.length) folders.set(entry.name, files); } else loose.push(...files);
  }
  return group(folders, loose);
}
async function walk(entry: FileSystemEntry, out: Picked[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => { (entry as FileSystemFileEntry).file(resolve, reject); });
    if (file.name !== '.DS_Store') out.push({ path: entry.fullPath.replace(/^\//, ''), file });
    return;
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  // Browsers hand out a folder in parts, and an empty part means it's finished.
  for (;;) {
    const part = await new Promise<FileSystemEntry[]>((resolve, reject) => { reader.readEntries(resolve, reject); });
    if (!part.length) return;
    for (const child of part) await walk(child, out);
  }
}
