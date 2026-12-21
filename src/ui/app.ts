// Ties the page to the connection and the transfers.
import { RELAY, ROOM, TRANSFER } from '../shared/config.ts';
import { randomLetters } from '../shared/signal.ts';
import { token } from '../crypto/bytes.ts';
import { codeFor, linkFor, readLink, readTyped } from '../crypto/invite.ts';
import { Queue } from '../crypto/seal.ts';
import type { Invite } from '../crypto/invite.ts';
import { Link } from '../net/link.ts';
import type { Ending, Phase, Seat } from '../net/link.ts';
import type { Route } from '../crypto/pairing.ts';
import { openRoom } from '../net/signal.ts';
import { Inbox } from '../transfer/inbox.ts';
import type { InBundle, InNote } from '../transfer/inbox.ts';
import { Outbox } from '../transfer/outbox.ts';
import type { OutBundle, OutNote } from '../transfer/outbox.ts';
import type { Pond } from './pond.ts';
import { decode, encode } from '../transfer/protocol.ts';
import { DiskStore } from '../transfer/store.ts';
import { chime } from './chime.ts';
import { byId, h, setText } from './dom.ts';
import { bytes } from './format.ts';
import { fromDrop, fromFiles } from './pick.ts';
import type { Pick } from './pick.ts';
import { noteRow, receivedRow, Rows, sentRow } from './rows.ts';
import { save, shareable } from './save.ts';
import { icon } from './icons.ts';
import { ENDINGS, message, receive, waiting } from './stage.ts';

/** Kept for this tab only, so a reload gets back into the same room. */
const SEAT = 'drop:seat';
/** Without private disk space, files are held in memory, and a tab only has so much. */
const MEMORY_LIMIT = 1e9;
/** From this many finished things on, a list can be cleared. */
const CLEAR_FROM = 3;

type Item = InBundle | InNote | OutBundle | OutNote;
type View = 'idle' | 'opening' | 'ended' | Phase;

export class App {
  #view: View = 'idle';
  #link: Link | null = null;
  #seat: Seat | null = null;
  #route: Route | null = null;
  #ending: Ending = 'ended';
  #shown = '';
  #drawing = false;
  readonly #unsaved = new Set<InBundle>();
  /** Taken off the page with "Clear finished". */
  readonly #cleared = new WeakSet<object>();
  /** What auto-download has started once, so cancelling one doesn't start it again. */
  readonly #started = new WeakSet<InBundle>();
  readonly #outbox: Outbox;
  readonly #inbox: Inbox;
  readonly #store = new DiskStore((m) => this.#inbox.stored(m));
  readonly #sent: Rows<object>;
  readonly #received: Rows<object>;

  readonly #pond: Pond;

  constructor(pond: Pond) {
    this.#pond = pond;
    const draw = () => this.#draw();
    const link = () => this.#link;
    this.#outbox = new Outbox({
      send: async (m) => (await link()?.send(encode(m))) ?? false,
      sendChunk: async (chunk) => (await link()?.send(chunk)) ?? false,
      clear: async () => (await link()?.clear()) ?? false,
      get window() { return link()?.route === 'direct' ? TRANSFER.windowDirect : TRANSFER.windowRelay; },
    }, draw);
    this.#inbox = new Inbox({ store: this.#store, send: (m) => link()?.send(encode(m)), changed: draw, complete: (b) => { this.#pond.splash(); this.#unsaved.add(b); void this.#save(b); } });

    const connected = () => this.#view === 'paired';
    this.#sent = new Rows(byId('sent'), (item) => {
      const bundle = [...this.#outbox.bundles.values()].find((b) => b === item);
      return bundle ? sentRow(bundle, { state: () => (this.#view === 'paired' ? 'connected' : this.#view === 'ended' ? 'ended' : 'waiting'), wanted: () => this.#outbox.wanted(bundle), withdraw: () => this.#outbox.withdraw(bundle.info.id) }) : noteRow([...this.#outbox.notes.values()].find((n) => n === item)!);
    });
    this.#received = new Rows(byId('received'), (item) => {
      const b = [...this.#inbox.bundles.values()].find((x) => x === item);
      if (!b) return noteRow([...this.#inbox.notes.values()].find((n) => n === item)!, true);
      return receivedRow(b, {
        connected, download: () => void this.#download(b), pause: () => this.#inbox.pause(b.info.id), resume: () => this.#inbox.resume(b.info.id), cancel: () => this.#inbox.cancel(b.info.id), save: () => void this.#save(b),
        share: 'canShare' in navigator && matchMedia('(pointer: coarse)').matches ? () => void this.#share(b) : null,
      });
    });
  }

  start(): void {
    this.#controls();
    const invite = readLink(location.hash);
    if (invite) { this.#clearAddress(); this.#join(invite); } else {
      const seat = readSeat();
      if (seat) this.#connect(seat);
    }
    this.#draw();
  }

  // ---------------------------------------------------------------- connecting

  /** Opens a room, unless there's a connection already. */
  async #open() {
    if (this.#view !== 'idle') return;
    this.#show('opening');
    const key = token();
    try {
      const room = await openRoom(key);
      this.#connect({ role: 'host', room, key, link: token(), code: randomLetters(ROOM.secretLength) });
    } catch (error) { this.#end(error instanceof TypeError ? 'offline' : 'busy'); }
  }
  #join({ room, secret, how }: Invite) { this.#connect({ role: 'guest', room, key: token(), secret, how }); }
  #connect(seat: Seat) {
    this.#seat = seat;
    this.#keep(seat);
    this.#show('connecting');
    this.#link = new Link(seat, {
      phase: (phase) => { this.#show(phase); if (phase === 'paired') this.#pond.splash(); this.#showNews(phase); },
      paired: () => { this.#outbox.forget(); this.#inbox.forget(); },
      reset: () => { void this.#outbox.resync(); this.#inbox.resync(); this.#draw(); },
      route: (route) => { this.#route = route; this.#draw(); },
      message: (plain) => {
        const m = decode(plain);
        if (m.t === 'want' || m.t === 'got' || m.t === 'have') this.#outbox.hear(m); else this.#inbox.hear(m);
      },
      ended: (why) => this.#end(why),
      seat: (seat) => this.#keep(seat),
    });
  }
  #keep(seat: Seat) { try { sessionStorage.setItem(SEAT, JSON.stringify(seat)); } catch { /* a reload will need the link again */ } }
  #end(why: Ending) {
    try { sessionStorage.removeItem(SEAT); } catch { /* wasn't kept */ }
    this.#ending = why;
    this.#show('ended');
  }
  #show(view: View) { this.#view = view; this.#draw(); }
  /** Keeps the secret out of the history and out of screenshots. */
  #clearAddress() { history.replaceState(null, '', location.pathname); }
  /** Brings the box into view on small screens, where the headline may still fill the top. */
  #showNews(phase: Phase) {
    if (!matchMedia('(max-width: 640px)').matches || (phase !== 'waiting' && phase !== 'paired')) return;
    requestAnimationFrame(() => { if (scrollY > 0) scrollTo({ top: 0 }); });
  }

  // ---------------------------------------------------------------- sending and saving

  #add(picks: Pick[]) {
    if (this.#view === 'ended') return; // there's nobody left to send to
    for (const p of picks) if (p.files.length) this.#outbox.add(p.name, p.folder, p.files);
    if (picks.length) { this.#pond.splash(); void this.#open(); }
  }
  #say(text: string) {
    if (this.#view === 'ended') return;
    if (text.length > TRANSFER.noteLength) this.#add([{ name: 'Text.txt', folder: false, files: [{ path: 'Text.txt', file: new File([text], 'Text.txt') }] }]);
    else { this.#outbox.say(text); void this.#open(); }
  }
  readonly #asking = new Queue();
  /** One after another, so each sees the space the ones before it have claimed. */
  #download(bundle: InBundle) { return this.#asking.run(() => this.#claim(bundle)); }
  async #claim(bundle: InBundle) {
    const onDisk = await this.#store.ready;
    const { held, owed } = this.#inbox.space;
    // Everything already here or on its way counts too, not just this one.
    const room = onDisk ? (await DiskStore.room()) - owed : MEMORY_LIMIT - held;
    if (bundle.info.size > room) { bundle.problem = 'full'; this.#draw(); return; }
    this.#inbox.download(bundle.info.id);
  }
  async #save(bundle: InBundle) {
    try {
      await save(bundle, (stream) => this.#store.collect(stream));
      this.#unsaved.delete(bundle);
      bundle.unsaved = false;
    } catch (error) { bundle.unsaved = true; console.error('Couldn\'t save.', error); }
    this.#draw();
  }
  async #share(bundle: InBundle) {
    const files = shareable(bundle);
    if (!files) { void this.#save(bundle); return; }
    await navigator.share({ files }).then(() => this.#unsaved.delete(bundle), () => { /* closed */ });
  }

  #controls() {
    const [files, folder] = [byId<HTMLInputElement>('files'), byId<HTMLInputElement>('folder')];
    const folderButton = byId('pick-folder');
    byId('pick-files').addEventListener('click', () => files.click());
    folderButton.addEventListener('click', () => folder.click());
    // Phones that can't choose folders say so.
    folderButton.hidden = !('webkitdirectory' in folder) || matchMedia('(pointer: coarse)').matches;
    for (const input of [files, folder]) input.addEventListener('change', () => { this.#add(fromFiles(input.files ?? [])); input.value = ''; });

    const text = byId<HTMLTextAreaElement>('text');
    const write = byId<HTMLFormElement>('write');
    write.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!text.value.trim()) { text.focus(); return; }
      this.#say(text.value);
      text.value = '';
      showWrite(false);
    });
    const openWrite = byId('open-write');
    const showWrite = (on: boolean) => { write.hidden = !on; openWrite.setAttribute('aria-expanded', String(on)); if (on) text.focus(); };
    openWrite.addEventListener('click', () => showWrite(write.hidden !== false));

    const touch = matchMedia('(pointer: coarse)').matches;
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
    const hover = (n: number) => { over = this.#view === 'ended' ? 0 : Math.max(0, n); document.documentElement.toggleAttribute('data-over', over > 0); };
    addEventListener('dragenter', (e) => { if (holds(e)) hover(over + 1); });
    addEventListener('dragleave', (e) => { if (holds(e)) hover(over - 1); });
    addEventListener('dragover', (e) => { if (holds(e)) e.preventDefault(); });
    addEventListener('drop', (e) => {
      hover(0);
      if (!holds(e) || !e.dataTransfer) return;
      e.preventDefault();
      void fromDrop(e.dataTransfer).then((picks) => this.#add(picks));
    });
    addEventListener('paste', (e) => {
      if (e.clipboardData?.files.length) { e.preventDefault(); this.#add(fromFiles(e.clipboardData.files)); return; }
      // Text goes into its box first, so nobody sends a password by accident.
      const pasted = e.clipboardData?.getData('text/plain');
      if (!pasted?.trim() || (e.target as Element).closest?.('input, textarea') || !byId('give').getClientRects().length) return;
      e.preventDefault();
      showWrite(true);
      text.setRangeText(pasted, text.selectionStart, text.selectionEnd, 'end');
    });

    const secure = byId('secure');
    secure.addEventListener('click', () => { const panel = byId('security'); panel.hidden = !panel.hidden; secure.setAttribute('aria-expanded', String(!panel.hidden)); });
    byId('auto').addEventListener('change', () => this.#draw());
    byId('clear-received').addEventListener('click', () => this.#clear(this.#gotten));
    byId('clear-sent').addEventListener('click', () => this.#clear(this.#given));
    byId('all').addEventListener('click', () => { for (const b of this.#waitingBundles) void this.#download(b); });
    document.addEventListener('visibilitychange', () => { this.#drawing = false; this.#draw(); });
    byId('end').addEventListener('click', () => { if (!(this.#busy || this.#inbox.paused) || confirm('Files are still on their way. Disconnect anyway?')) this.#link?.end(); });
    addEventListener('beforeunload', (e) => { if (this.#busy || this.#inbox.paused || this.#unsaved.size) e.preventDefault(); });
    addEventListener('pagehide', () => this.#link?.leave());
    addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
    // A link opened in this same tab starts afresh.
    addEventListener('hashchange', () => { if (readLink(location.hash)) location.reload(); });
  }
  get #busy() { return this.#outbox.busy || this.#inbox.busy; }

  // ---------------------------------------------------------------- the page

  #draw() {
    if (this.#drawing) return;
    this.#drawing = true;
    const now = () => { this.#drawing = false; this.#render(); };
    // Browsers don't draw tabs nobody is looking at, but the tab's title and automatic downloads still matter.
    if (document.hidden) setTimeout(now, 200); else requestAnimationFrame(now);
  }
  #render() {
    const root = document.documentElement;
    root.dataset['phase'] = this.#view;
    root.toggleAttribute('data-moving', this.#busy);
    setText(byId('status'), this.#status());
    const paired = this.#view === 'paired';
    byId('secure').hidden = !paired;
    if (!paired) { byId('security').hidden = true; byId('secure').setAttribute('aria-expanded', 'false'); }
    setText(byId('digits'), (this.#link?.compare ?? '').replace(/(...)(...)/, '$1 $2'));
    const relayed = this.#route === 'relay';
    setText(byId('route-title'), relayed ? 'Files pass through our server, sealed' : this.#route === null ? 'Looking for a direct route' : 'Files go straight between the devices');
    setText(byId('route-text'), relayed ? `These networks don't allow a direct connection. Our server can't read what it passes on, and keeps none of it. This link has used ${bytes(Math.min(this.#link?.relayed ?? 0, RELAY.maxBytes))} of the ${bytes(RELAY.maxBytes)} it can send this way.` : this.#route === null ? 'If there is none, sealed data passes through our server.' : 'They don\'t pass through our server at all.');
    const auto = byId<HTMLInputElement>('auto');
    if (auto.checked && paired) for (const b of this.#waitingBundles) if (!this.#started.has(b)) { this.#started.add(b); void this.#download(b); }
    byId('all').hidden = !paired || this.#waitingBundles.length < 2;
    setText(byId('end-label'), this.#view === 'waiting' ? 'Cancel' : 'Disconnect');
    this.#nameTab();
    byId('end').hidden = !['waiting', 'pairing', 'paired', 'away'].includes(this.#view);
    this.#drawStage();
    for (const [id, items, rows] of [['clear-sent', this.#given, this.#sent], ['clear-received', this.#gotten, this.#received]] as const) {
      rows.show(items);
      byId(id).hidden = items.filter((i) => this.#finished(i)).length < CLEAR_FROM;
    }
    this.#stayAwake(this.#busy);
  }
  /** What the lists show, oldest first. Something cleared comes back if it has to be sent again. */
  get #given() { return this.#listed([...this.#outbox.bundles.values(), ...this.#outbox.notes.values()]); }
  get #gotten() { return this.#listed([...this.#inbox.bundles.values(), ...this.#inbox.notes.values()]); }
  #listed(items: Item[]) { return items.filter((i) => !this.#cleared.has(i) || !this.#finished(i)).toSorted((a, b) => a.at - b.at); }
  #finished(item: Item): boolean {
    if (!('files' in item)) return true;
    return item.files.length === item.info.count && item.files.every((f) => ('saved' in f ? f.saved : f.state === 'verified')) && !this.#unsaved.has(item as InBundle);
  }
  #clear(items: Item[]) {
    for (const i of items) if (this.#finished(i)) this.#cleared.add(i);
    this.#draw();
  }

  /** What the other side offers and nobody has downloaded yet. */
  get #waitingBundles(): InBundle[] { return [...this.#inbox.bundles.values()].filter((b) => b.files.length === b.info.count && b.files.every((f) => f.state === 'offered')); }

  readonly #title = document.title;
  #moved = false;
  #told = false;
  /** Shows progress in the tab, for people who are doing something else meanwhile. */
  #nameTab() {
    let [size, at] = [0, 0];
    for (const b of this.#inbox.bundles.values()) if (b.files.some((f) => f.state === 'receiving' || f.state === 'checking')) { size += b.info.size; at += b.files.reduce((n, f) => n + (f.state === 'verified' ? f.info.size : f.written), 0); }
    if (this.#outbox.busy) for (const b of this.#outbox.bundles.values()) if (b.files.some((f) => f.confirmed > 0) && !b.files.every((f) => f.saved)) { size += b.info.size; at += b.files.reduce((n, f) => n + f.confirmed, 0); }
    // Paused or given up isn't done.
    const done = !this.#busy && !this.#inbox.paused && ![...this.#inbox.bundles.values()].some((b) => b.problem) && ![...this.#outbox.bundles.values()].some((b) => b.files.some((f) => f.confirmed > 0) && !b.files.every((f) => f.saved));
    if (this.#busy) { this.#moved = true; this.#told = false; } else if (!document.hidden) this.#moved = false;
    if (this.#moved && done && !this.#told) { this.#told = true; chime(); }
    document.title = this.#busy && size ? `${Math.floor((at / size) * 100)}% - Drop` : this.#moved && done ? 'Done - Drop' : this.#title;
  }

  #status(): string {
    switch (this.#view) {
      case 'idle': return '';
      case 'opening': return 'Making your link';
      case 'connecting': return 'Connecting';
      case 'waiting': return 'Waiting for the other device';
      case 'pairing': return 'Checking keys';
      case 'away': return 'They\'re offline';
      case 'ended': return 'Not connected';
      case 'paired': return this.#route === null ? 'Connected' : this.#route === 'direct' ? 'Connected directly' : 'Connected through our server';
    }
  }
  #drawStage() {
    const seat = this.#seat;
    const empty = this.#gotten.length + this.#given.length === 0;
    const spent = this.#link?.spent && this.#route === 'relay';
    const code = this.#link?.codeWorks ?? true;
    const key = [this.#view, this.#ending, empty, spent, code].join();
    if (key === this.#shown) return;
    this.#shown = key;
    const stage = byId('stage');
    const make = (): HTMLElement | null => {
      switch (this.#view) {
        case 'idle': return receive({ create: () => void this.#open(), join: (typed) => { const invite = readTyped(typed); if (invite) this.#join(invite); return !!invite; } });
        case 'opening': case 'connecting': case 'pairing': return h('div', { class: 'stage__in' }, h('span', { class: 'orb' }), h('p', { class: 'stage__title' }, this.#view === 'opening' ? 'Making your link' : 'Connecting'));
        case 'waiting':
          if (seat?.role === 'host') return waiting({ link: linkFor(location.origin, seat.room, seat.link), code: code ? codeFor(seat.room, seat.code) : null });
          return message('clock', 'Waiting for the sender', 'Their page isn\'t open right now. This connects by itself when it\'s back.');
        case 'away': return message('offline', 'The other device went offline', 'Transfers carry on by themselves when it\'s back. Ask them to reopen the page if it was closed.');
        case 'ended': return message(this.#ending === 'ended' ? 'unplug' : 'warning', ...ENDINGS[this.#ending], { label: 'Start again', act: () => location.assign('/') });
        case 'paired':
          if (spent) return message('warning', 'This network is blocking a direct connection', `Our server only passes on ${bytes(RELAY.maxBytes)} for each link. Put both devices on the same Wi-Fi, or try another network.`);
          return empty ? message('check', 'You\'re connected', 'Add something to send, or wait for theirs to show up here.') : null;
      }
    };
    stage.replaceChildren(...[make()].filter((e) => e !== null));
  }

  #lock: Promise<WakeLockSentinel | null> | null = null;
  /** Keeps the screen on during a transfer, because a sleeping phone drops its connection. */
  #stayAwake(on: boolean) {
    if (on && !this.#lock && navigator.wakeLock && document.visibilityState === 'visible') {
      this.#lock = navigator.wakeLock.request('screen').catch(() => null);
      void this.#lock.then((lock) => lock?.addEventListener('release', () => { this.#lock = null; }));
    } else if (!on && this.#lock) {
      void this.#lock.then((lock) => lock?.release());
      this.#lock = null;
    }
  }
}

function readSeat(): Seat | null {
  try { return JSON.parse(sessionStorage.getItem(SEAT) ?? 'null') as Seat | null; } catch { return null; }
}
