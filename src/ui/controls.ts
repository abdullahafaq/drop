// Adding things to send, and everything else both pages do the same way.
import { byId, setText } from './dom.ts';
import { icon } from './icons.ts';
import { count } from './format.ts';
import { fromDrop, fromFiles, nameFor } from './pick.ts';
import type { Pick } from './pick.ts';

const PICKING = 'drop:picking';

/** After adding something: on a phone the list is below the screen, so without this nothing seems to happen. */
export function showAdded(): void {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const row = byId('sent').firstElementChild;
    if (!row) return;
    const { top, bottom } = row.getBoundingClientRect();
    if (top < 0 || bottom > innerHeight) row.scrollIntoView({ block: 'center' });
  }));
}
/** What's ready to be sent, in a few words: "3 photos". */
export function readyWords(bundles: Iterable<{ files: { info: { path: string } }[] }>, notes: number): string {
  const files = [...bundles].flatMap((b) => b.files.map((f) => ({ path: f.info.path })));
  return [files.length ? nameFor(files) : '', notes ? count(notes, 'text') : ''].filter(Boolean).join(' and ');
}

export function controls(o: { add: (picks: Pick[]) => void; say: (text: string) => void; /** Nothing can be added any more. */ over: () => boolean }): void {
  const touch = matchMedia('(pointer: coarse)').matches;
  const [files, folder] = [byId<HTMLInputElement>('files'), byId<HTMLInputElement>('folder')];
  const folderButton = byId('pick-folder');
  const waiting = byId('picking');
  const wait = (on: boolean, words = '') => {
    waiting.hidden = !on;
    waiting.classList.toggle('is-busy', on && !words);
    setText(waiting, on ? words || 'Getting them from your phone. Big photos and videos can take a moment.' : '');
    try { if (on && !words) sessionStorage.setItem(PICKING, '1'); else sessionStorage.removeItem(PICKING); } catch { /* only for the message below */ }
  };
  try { if (sessionStorage.getItem(PICKING)) wait(true, 'Your phone reloaded this page while you were choosing. Please choose them again, a few at a time.'); } catch { /* never mind */ }
  // A phone copies and converts what was picked before the page hears about it, which can take a while.
  for (const [button, input] of [[byId('pick-files'), files], [folderButton, folder]] as const) button.addEventListener('click', () => { if (touch) wait(true); input.click(); });
  for (const input of [files, folder]) input.addEventListener('cancel', () => wait(false));
  // Phones that can't choose folders say so.
  folderButton.hidden = !('webkitdirectory' in folder) || matchMedia('(pointer: coarse)').matches;
  for (const input of [files, folder]) input.addEventListener('change', () => { wait(false); o.add(fromFiles(input.files ?? [])); input.value = ''; });

  const text = byId<HTMLTextAreaElement>('text');
  const write = byId<HTMLFormElement>('write');
  write.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!text.value.trim()) { text.focus(); return; }
    o.say(text.value);
    text.value = '';
    showWrite(false);
  });
  const openWrite = byId('open-write');
  const showWrite = (on: boolean) => { write.hidden = !on; openWrite.setAttribute('aria-expanded', String(on)); if (on) text.focus(); };
  openWrite.addEventListener('click', () => showWrite(write.hidden !== false));

  byId('me').append(icon(touch ? 'phone' : 'laptop'));
  // Nobody can drag files onto a phone's screen.
  if (touch) { setText(byId('give-title'), 'What do you want to send?'); setText(byId('give-hint'), 'Photos, videos, files or text'); }
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('[data-tab-choice]')];
  for (const tab of tabs) tab.addEventListener('click', () => {
    document.documentElement.dataset['tab'] = tab.dataset['tabChoice'];
    for (const t of tabs) t.setAttribute('aria-pressed', String(t === tab));
    if (tab.dataset['tabChoice'] === 'receive' && !matchMedia('(pointer: coarse)').matches) byId('code').focus();
  });
  addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    if (!write.hidden) { showWrite(false); openWrite.focus(); } else if (!byId('security').hidden) { secure.click(); secure.focus(); }
  });
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) write.requestSubmit(); });

  let over = 0;
  const holds = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
  const hover = (n: number) => { over = o.over() ? 0 : Math.max(0, n); document.documentElement.toggleAttribute('data-over', over > 0); };
  addEventListener('dragenter', (e) => { if (holds(e)) hover(over + 1); });
  addEventListener('dragleave', (e) => { if (holds(e)) hover(over - 1); });
  addEventListener('dragover', (e) => { if (holds(e)) e.preventDefault(); });
  addEventListener('drop', (e) => {
    hover(0);
    if (!holds(e) || !e.dataTransfer) return;
    e.preventDefault();
    void fromDrop(e.dataTransfer).then((picks) => o.add(picks));
  });
  addEventListener('paste', (e) => {
    if (e.clipboardData?.files.length) { e.preventDefault(); o.add(fromFiles(e.clipboardData.files)); return; }
    // Text goes into its box first, so nobody sends a password by accident.
    const pasted = e.clipboardData?.getData('text/plain');
    if (!pasted?.trim() || (e.target as Element).closest?.('input, textarea') || !byId('give').getClientRects().length) return;
    e.preventDefault();
    showWrite(true);
    text.setRangeText(pasted, text.selectionStart, text.selectionEnd, 'end');
  });

  const secure = byId('secure');
  secure.addEventListener('click', () => { const panel = byId('security'); panel.hidden = !panel.hidden; secure.setAttribute('aria-expanded', String(!panel.hidden)); });
}
