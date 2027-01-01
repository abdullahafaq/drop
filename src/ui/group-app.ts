// The group page: one person opens a room, and what anybody adds goes to everybody. Guests are connected to
// that person only, whose device passes their things on (`#passOn`). Built from the same parts as the page for two devices (app.ts), which knows nothing of this one.
import { RELAY, ROOM, TRANSFER } from '../shared/config.ts';
import { randomLetters } from '../shared/signal.ts';
import { token } from '../crypto/bytes.ts';
import { codeFor, linkFor, readLink, readTyped } from '../crypto/invite.ts';
import type { Invite } from '../crypto/invite.ts';
import type { Route } from '../crypto/pairing.ts';
import { Queue } from '../crypto/seal.ts';
import { Group } from '../net/group.ts';
import { Link } from '../net/link.ts';
import type { Ending, LinkEvents, Phase, Seat } from '../net/link.ts';
import { openRoom } from '../net/signal.ts';
import { Inbox } from '../transfer/inbox.ts';
import type { InBundle, InNote } from '../transfer/inbox.ts';
import { Outbox } from '../transfer/outbox.ts';
import { cleanName } from '../transfer/names.ts';
import { decode, encode } from '../transfer/protocol.ts';
import { Shelf } from '../transfer/shelf.ts';
import type { ShelfBundle } from '../transfer/shelf.ts';
import { DiskStore } from '../transfer/store.ts';
import { stayAwake } from './awake.ts';
import { chime } from './chime.ts';
import { controls, readyWords, showAdded } from './controls.ts';
import { byId, h, setText } from './dom.ts';
import { bytes, count } from './format.ts';
import { personRow, sharedRow } from './group-rows.ts';
import { icon } from './icons.ts';
import { Keeper } from './keeper.ts';
import type { Pick } from './pick.ts';
import { makePreview, preparePreviews } from './picture.ts';
import type { Pond } from './pond.ts';
import { noteRow, receivedRow, Rows, sentRow } from './rows.ts';
import { changePage, dropSeat, keepSeat, readSeat } from './seat.ts';
import { ENDINGS, message, receive, waiting } from './stage.ts';

const NAME = 'drop:name';
/** Without private disk space, files are held in memory, and a tab only has so much. */
const MEMORY_LIMIT = 1e9;
const CLEAR_FROM = 3;
const GRACE = ROOM.guestGraceSeconds * 1000;

type View = 'idle' | 'opening' | 'ended' | Phase;
/** Somebody at the other end: each guest for the host, or the host for a guest. */
interface Person {
  link: Link | null; route: Route | null; outbox: Outbox; inbox: Inbox;
  name: string;
  /** Has shown that they know the secret. Nobody is on the page before that. */
  proven: boolean;
  gone: boolean;
  awaySince: number;
}

export class GroupApp {
  #state: 'idle' | 'opening' | 'live' | 'ended' = 'idle';
  #seat: Seat | null = null;
  #group: Group | null = null;
  #ending: Ending = 'ended';
  #name = readName();
  #shown = '';
  #drawing = false;
  readonly #people = new Map<number, Person>();
  readonly #shelf = new Shelf();
  /** For the host: what guests sent, and as what it's passed on. */
  readonly #carried = new Map<InBundle, ShelfBundle>();
  readonly #retold = new WeakSet<InNote>();
  /** Taken back by whoever sent it, after this device had saved it. */
  readonly #takenBack = new WeakSet<InBundle>();
  /** What somebody at this device asked for. The host's fetches everything, so others can have it. */
  readonly #asked = new WeakSet<InBundle>();
  /** Taken off the page with "Clear finished". */
  readonly #cleared = new WeakSet<object>();
  /** What auto-download has started once, so cancelling one doesn't start it again. */
  readonly #started = new WeakSet<InBundle>();
  readonly #store = new DiskStore((m) => { for (const p of this.#people.values()) p.inbox.stored(m); });
  readonly #keeper = new Keeper((stream) => this.#store.collect(stream), () => this.#draw());
  #keys = 0;
  readonly #pond: Pond;
  readonly #here: Rows<Person>;
  readonly #sent: Rows<object>;
  readonly #received: Rows<object>;

  constructor(pond: Pond) {
    this.#pond = pond;
    this.#here = new Rows<Person>(byId('people'), (p) => personRow({
      name: () => this.#label(p), here: () => p.link?.phase === 'paired',
      note: () => (p.link?.phase !== 'paired' ? 'Offline, their place is kept for a moment' : p.route === null ? 'Connected' : p.route === 'direct' ? 'Connected directly' : 'Connected through our server'),
      remove: () => this.#remove(p),
    }));
    this.#sent = new Rows(byId('sent'), (item) => {
      const bundle = [...this.#shelf.bundles.values()].find((b) => b === item);
      if (!bundle) return noteRow([...this.#shelf.notes.values()].find((n) => n === item)!);
      const withdraw = () => this.#withdraw(bundle);
      const host = this.#host;
      if (host) {
        const mine = host.outbox.bundles.get(bundle.info.id)!;
        return sentRow(mine, { passedOn: true, state: () => (this.#view === 'paired' ? 'connected' : this.#view === 'ended' ? 'ended' : 'waiting'), wanted: () => host.outbox.wanted(mine), withdraw });
      }
      return sharedRow(bundle, {
        withdraw, ended: () => this.#state === 'ended',
        people: () => this.#members.flatMap((p) => { const theirs = p.outbox.bundles.get(bundle.info.id); return theirs ? [{ name: this.#label(p), bundle: theirs, wanted: p.outbox.wanted(theirs) }] : []; }),
      });
    });
    this.#received = new Rows(byId('received'), (item) => {
      const p = [...this.#people.values()].find((x) => [...x.inbox.bundles.values(), ...x.inbox.notes.values()].some((i) => i === item))!;
      if (!('files' in item)) { const note = item as InNote; return noteRow(note, true, () => (this.#host && note.from) || this.#label(p)); }
      const b = item as InBundle;
      return receivedRow(b, {
        from: () => (this.#host && b.info.from) || this.#label(p), connected: () => p.link?.phase === 'paired' || b.files.every((f) => f.state === 'verified'), held: () => this.#held(b), shared: () => this.#carried.has(b),
        download: () => { this.#keeper.tapped.add(b); this.#get(p, b); }, pause: () => p.inbox.pause(b.info.id), resume: () => p.inbox.resume(b.info.id), save: () => void this.#keeper.save(b), zip: () => void this.#keeper.zip(b),
        // The others may still want it, so the host's device goes on fetching it.
        cancel: () => { if (this.#carried.has(b)) this.#asked.delete(b); else p.inbox.cancel(b.info.id); this.#draw(); },
      });
    });
  }

  start(): void {
    this.#controls();
    const invite = readLink(location.hash);
    // Keeps the secret out of the history and out of screenshots.
    if (invite) { history.replaceState(null, '', location.pathname); this.#join(invite); } else {
      const seat = readSeat('group');
      if (seat) this.#connect(seat);
    }
    this.#draw();
  }

  // ---------------------------------------------------------------- who's here

  /** For a guest, the person who opened the room. */
  get #host(): Person | undefined { return this.#seat?.role === 'guest' ? this.#people.get(0) : undefined; }
  /** Everybody to show: connected, or gone so briefly that they may be back. */
  get #members(): Person[] { return [...this.#people.values()].filter((p) => p.proven && !p.gone && (p.link?.phase === 'paired' || Date.now() - p.awaySince < GRACE)); }
  get #view(): View {
    if (this.#state !== 'live') return this.#state;
    if (this.#host) return this.#host.link?.phase ?? 'connecting';
    if (this.#members.some((p) => p.link?.phase === 'paired')) return 'paired';
    return this.#group?.online ? 'waiting' : 'connecting';
  }
  /** Two people with the same name get a number. */
  #label(p: Person): string {
    const same = [...this.#people.values()].filter((x) => x.proven && x.name === p.name);
    const at = same.indexOf(p);
    return at > 0 ? `${p.name} ${at + 1}` : p.name;
  }

  #person(id: number): Person {
    const draw = () => this.#draw();
    const link = () => person.link;
    const person: Person = {
      link: null, route: null, name: 'Someone', proven: false, gone: false, awaySince: 0,
      outbox: new Outbox({
        send: async (m) => (await link()?.send(encode(m))) ?? false,
        sendChunk: async (chunk) => (await link()?.send(chunk)) ?? false,
        clear: async () => (await link()?.clear()) ?? false,
        get window() { return link()?.route === 'direct' ? TRANSFER.windowDirect : TRANSFER.windowRelay; },
      }, draw, this.#shelf),
      inbox: new Inbox({
        key: () => ++this.#keys, store: this.#store, send: (m) => link()?.send(encode(m)), changed: () => { draw(); this.#passOnSoon(); },
        own: (uid) => this.#mine.some((b) => b.info.uid === uid) || this.#said.some((n) => n.uid === uid),
        complete: (b) => { if (this.#held(b)) return; this.#pond.splash(); this.#keeper.arrived(b, !person.inbox.busy); },
      }),
    };
    // Whoever joins later still gets everything.
    for (const b of this.#shelf.bundles.values()) person.outbox.put(b);
    for (const n of this.#shelf.notes.values()) person.outbox.tell(n);
    this.#people.set(id, person);
    return person;
  }
  #events(p: Person): LinkEvents {
    return {
      phase: (phase) => {
        if (phase === 'paired') { this.#pond.splash(); this.#showNews(); } else if (!p.awaySince) { p.awaySince = Date.now(); setTimeout(() => this.#missing(p), GRACE + 100); }
        if (phase === 'paired') { p.awaySince = 0; this.#passOnSoon(); }
        this.#draw();
      },
      paired: () => { p.proven = true; p.outbox.forget(); p.inbox.forget(); },
      reset: () => { this.#introduce(p); void p.outbox.resync(); p.inbox.resync(); this.#draw(); },
      route: (route) => { p.route = route; this.#draw(); },
      message: (plain) => {
        const m = decode(plain);
        if (m.t === 'name') { p.name = m.name; this.#renamed(p); this.#draw(); } else if (m.t === 'withdraw' && this.#takeBack(p, m.bundle)) this.#draw(); else if (m.t === 'want' || m.t === 'got' || m.t === 'have') p.outbox.hear(m); else p.inbox.hear(m);
      },
      seat: (seat) => keepSeat('group', seat),
      // A guest's connection is the only one it has. The host hears about its guests from the group.
      ended: (why) => { if (this.#host === p) this.#end(why); },
    };
  }
  /** Gone for longer than their place is kept. If they do come back, they ask for the rest again. */
  #missing(p: Person) {
    if (p !== this.#host && p.awaySince && Date.now() - p.awaySince >= GRACE) { p.outbox.forget(); this.#passOnSoon(); }
    this.#draw();
  }
  #introduce(p: Person) { void p.link?.send(encode({ t: 'name', name: this.#name })); }
  #leave(p: Person) {
    p.gone = true;
    p.inbox.forget(); // finished files stay
    p.outbox.forget();
    this.#draw();
  }
  #remove(p: Person) {
    const id = [...this.#people].find(([, x]) => x === p)?.[0];
    if (id === undefined || !confirm(`Remove ${this.#label(p)}? The group is locked as well, because they still have the link.`)) return;
    for (const [bundle, b] of p.inbox.bundles) if (this.#carried.has(b)) this.#takeBack(p, bundle);
    this.#group?.remove(id);
  }

  // ---------------------------------------------------------------- connecting

  async #open() {
    if (this.#state !== 'idle') return;
    this.#state = 'opening';
    this.#draw();
    const key = token();
    try {
      const room = await openRoom(key, true);
      this.#connect({ role: 'host', group: true, room, key, link: token(), code: randomLetters(ROOM.secretLength) });
    } catch (error) { this.#end(error instanceof TypeError ? 'offline' : 'busy'); }
  }
  #join({ room, secret, how }: Invite) { this.#connect({ role: 'guest', group: true, room, key: token(), secret, how }); }
  #connect(seat: Seat) {
    this.#seat = seat;
    this.#state = 'live';
    keepSeat('group', seat);
    if (seat.role === 'guest') {
      const host = this.#person(0);
      host.link = new Link(seat, this.#events(host));
    } else {
      this.#group = new Group(seat, {
        guest: (id, start) => { const p = this.#person(id); p.link = start(this.#events(p)); },
        left: (id) => { const p = this.#people.get(id); if (p?.proven) this.#leave(p); else this.#people.delete(id); },
        changed: () => this.#draw(),
        seat: (changed) => keepSeat('group', changed),
        ended: (why) => this.#end(why),
      });
    }
    this.#draw();
  }
  #end(why: Ending) {
    dropSeat('group');
    if (why === 'elsewhere' && this.#seat) { changePage('pair', this.#seat); return; }
    this.#ending = why;
    this.#state = 'ended';
    this.#draw();
  }
  #close() {
    const moving = this.#busy || this.#paused;
    if (this.#host) { if (!moving || confirm('Files are still on their way. Leave anyway?')) this.#host.link?.end(); return; }
    if (!this.#members.length || confirm(moving ? 'Files are still on their way. Close the room for everyone?' : 'Close the room for everyone?')) this.#group?.end();
  }
  /** Brings the box into view on small screens, where the headline may still fill the top. */
  #showNews() { if (matchMedia('(max-width: 640px)').matches && this.#members.length < 2) requestAnimationFrame(() => { if (scrollY > 0) scrollTo({ top: 0 }); }); }

  // ---------------------------------------------------------------- sending and saving

  #add(picks: Pick[]) {
    if (this.#state === 'ended') return;
    for (const p of picks) if (p.files.length) {
      const bundle = this.#shelf.bundle(p.name, p.folder, p.files);
      for (const x of this.#people.values()) if (!x.gone) x.outbox.put(bundle);
      void preparePreviews(bundle, (id) => { for (const x of this.#people.values()) if (!x.gone) void x.outbox.show(id); this.#draw(); });
    }
    if (!picks.length) return;
    this.#pond.splash();
    void this.#open();
    this.#added();
  }
  #say(text: string) {
    if (this.#state === 'ended') return;
    if (text.length > TRANSFER.noteLength) { this.#add([{ name: 'Text.txt', folder: false, files: [{ path: 'Text.txt', file: new File([text], 'Text.txt') }] }]); return; }
    const note = this.#shelf.note(text);
    for (const x of this.#people.values()) if (!x.gone) x.outbox.tell(note);
    void this.#open();
    this.#added();
  }
  #added() { this.#draw(); if (this.#view === 'paired' || this.#view === 'away') showAdded(); }
  #withdraw(bundle: ShelfBundle) {
    this.#shelf.bundles.delete(bundle.info.id);
    for (const p of this.#people.values()) p.outbox.withdraw(bundle.info.id);
    this.#draw();
  }

  // ---------------------------------------------------------------- passing on what guests send

  /** Here for the others only, until somebody at this device wants it too. */
  #held(b: InBundle): boolean { return this.#carried.has(b) && !this.#asked.has(b); }
  #soon = false;
  /** Not on every block that arrives. */
  #passOnSoon() {
    if (this.#soon || this.#seat?.role !== 'host') return;
    this.#soon = true;
    setTimeout(() => { this.#soon = false; this.#passOn(); }, 40);
  }
  /** Offers everybody else what a guest sent, fetches it, and hands it out as it arrives. Each step is sealed with
   *  the keys of the person it's for, and the fingerprint is the one the sender gave. */
  #passOn() {
    const others = (p: Person) => [...this.#people.values()].filter((x) => x !== p && !x.gone);
    const here = new Set<InBundle>();
    for (const p of this.#people.values()) {
      if (!p.proven) continue;
      // Gone for good, as far as anybody can tell. What's only half here would keep the others waiting.
      const lost = p.awaySince > 0 && Date.now() - p.awaySince >= GRACE;
      for (const note of [...p.inbox.notes.values()].slice(0, TRANSFER.carried)) if (!this.#retold.has(note)) {
        this.#retold.add(note);
        const mine = this.#shelf.note(note.text, { uid: note.uid, from: this.#label(p) });
        for (const x of others(p)) x.outbox.tell(mine);
      }
      for (const b of p.inbox.bundles.values()) {
        here.add(b);
        if (this.#takenBack.has(b)) continue;
        let mine = this.#carried.get(b);
        // Too big for this device, or it couldn't be read. "Try again" starts over.
        if (b.problem) { if (mine) this.#recall(b); continue; }
        if (lost && !b.files.every((f) => f.state === 'verified')) { if (mine) this.#recall(b); continue; }
        if (!mine) {
          if (b.files.length < b.info.count || [...p.inbox.bundles.values()].filter((x) => this.#carried.has(x)).length >= TRANSFER.carried) continue;
          this.#carried.set(b, mine = this.#shelf.carry(b, this.#label(p)));
          for (const x of others(p)) x.outbox.put(mine);
          void this.#download(p, b);
        }
        for (const [i, f] of b.files.entries()) {
          const out = mine.files[i];
          if (!out) continue;
          if (f.preview && !out.preview) { out.preview = f.preview; for (const x of others(p)) void x.outbox.show(out.info.id); }
          if (f.state === 'verified' && f.blob && f.sha256 && !out.file) {
            this.#shelf.arrived(out, f.blob, f.sha256);
            // An iPhone can open photos that the sender's browser couldn't.
            if (!f.preview && i < TRANSFER.previews) void makePreview(f.info.path, f.blob).then((made) => { if (made) { f.preview = made; this.#passOnSoon(); } });
          }
        }
      }
    }
    // Its sender took it back, or left before all of it was here.
    for (const b of this.#carried.keys()) if (!here.has(b)) this.#recall(b);
    this.#draw();
  }
  #recall(b: InBundle) {
    const mine = this.#carried.get(b);
    this.#carried.delete(b);
    if (mine) this.#withdraw(mine);
  }
  /** A guest stops offering something. Whoever has it keeps it. */
  #takeBack(p: Person, id: number): boolean {
    const b = p.inbox.bundles.get(id);
    if (!b) return false;
    if (!this.#held(b)) { this.#takenBack.add(b); this.#recall(b); return false; }
    this.#recall(b);
    p.inbox.drop(id);
    return true;
  }
  /** What they sent carries their new name everywhere. */
  #renamed(p: Person) {
    for (const [b, mine] of this.#carried) if ([...p.inbox.bundles.values()].includes(b)) {
      mine.info.from = this.#label(p);
      for (const x of this.#people.values()) if (x !== p && !x.gone) x.outbox.rename(mine.info.id);
    }
  }
  /** Somebody at this device wants it. */
  #get(p: Person, b: InBundle) {
    this.#asked.add(b);
    if (b.files.every((f) => f.state === 'verified')) { this.#pond.splash(); this.#keeper.arrived(b, true); this.#draw(); } else void this.#download(p, b);
  }

  readonly #asking = new Queue();
  /** One after another, so each sees the space the ones before it have claimed. */
  #download(p: Person, bundle: InBundle) { return this.#asking.run(() => this.#claim(p, bundle)); }
  async #claim(p: Person, bundle: InBundle) {
    const onDisk = await this.#store.ready;
    // What's on its way already has its space.
    const more = bundle.files.reduce((n, f) => n + (f.state === 'offered' || f.state === 'failed' ? f.info.size : 0), 0);
    if (!bundle.files.some((f) => f.state === 'offered' || f.state === 'failed')) return;
    const spaces = [...this.#people.values()].map((x) => x.inbox.space);
    const sum = (of: 'held' | 'owed') => spaces.reduce((n, s) => n + s[of], 0);
    const room = onDisk ? (await DiskStore.room()) - sum('owed') : MEMORY_LIMIT - sum('held');
    if (more > room) { bundle.problem = 'full'; this.#passOnSoon(); this.#draw(); return; }
    p.inbox.download(bundle.info.id);
  }

  #controls() {
    controls({ add: (picks) => this.#add(picks), say: (text) => this.#say(text), over: () => this.#state === 'ended' });
    const lock = byId<HTMLInputElement>('lock');
    lock.addEventListener('change', () => this.#group?.lock(lock.checked));
    const name = byId<HTMLInputElement>('name');
    name.value = this.#name;
    name.addEventListener('change', () => {
      this.#name = cleanName(name.value, deviceName()).slice(0, TRANSFER.personLength);
      name.value = this.#name;
      try { localStorage.setItem(NAME, this.#name); } catch { /* lasts until the page closes */ }
      for (const p of this.#people.values()) this.#introduce(p);
    });
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); });
    byId('auto').addEventListener('change', () => this.#draw());
    byId('clear-received').addEventListener('click', () => { for (const i of this.#gotten) if (this.#finished(i)) this.#cleared.add(i); this.#draw(); });
    byId('all').addEventListener('click', () => { this.#getAll(); });
    byId('end').addEventListener('click', () => this.#close());
    document.addEventListener('visibilitychange', () => { this.#drawing = false; this.#draw(); });
    addEventListener('beforeunload', (e) => { if (this.#busy || this.#paused || this.#keeper.unsaved.size) e.preventDefault(); });
    addEventListener('pagehide', () => { this.#group?.leave(); this.#host?.link?.leave(); });
    addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
    // A link opened in this same tab starts afresh.
    addEventListener('hashchange', () => { if (readLink(location.hash)) location.reload(); });
  }
  #getAll() {
    const offered = this.#offered;
    // Photos that are here already go into one share menu, because a tap only opens one.
    const here = offered.filter(([, b]) => b.files.every((f) => f.state === 'verified'));
    for (const [p, b] of offered) if (!here.some(([, x]) => x === b)) { this.#keeper.tapped.add(b); this.#get(p, b); }
    for (const [, b] of here) this.#asked.add(b);
    this.#keeper.all(here.map(([, b]) => b));
    this.#draw();
  }
  /** Whose transfers count. Somebody who closed their page halfway doesn't keep this one busy. */
  get #active(): Person[] { return this.#host ? [this.#host] : this.#members; }
  get #busy() { return this.#active.some((p) => p.outbox.busy || p.inbox.busy); }
  get #paused() { return this.#active.some((p) => p.inbox.paused); }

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
    const view = this.#view;
    const members = this.#members;
    const hosting = this.#seat?.role === 'host' && this.#state === 'live';
    root.dataset['phase'] = view;
    root.toggleAttribute('data-moving', this.#busy);
    setText(byId('status'), this.#status(view));
    const paired = view === 'paired';
    byId('secure').hidden = !paired;
    if (!paired) { byId('security').hidden = true; byId('secure').setAttribute('aria-expanded', 'false'); }
    this.#drawSecurity(members);
    if (byId<HTMLInputElement>('auto').checked) for (const [p, b] of this.#offered) if (!this.#started.has(b)) { this.#started.add(b); this.#get(p, b); }
    byId('all').hidden = this.#offered.length < 2;
    setText(byId('end-label'), hosting ? 'Close room' : 'Leave');
    byId('end').hidden = !['waiting', 'pairing', 'paired', 'away'].includes(view);
    byId('as').hidden = this.#state !== 'live';
    byId('people-section').hidden = !hosting || !members.length;
    setText(byId('people-title'), `In the group, ${members.length} of ${ROOM.groupGuests}`);
    byId<HTMLInputElement>('lock').checked = this.#group?.locked ?? false;
    this.#here.show(members);
    this.#drawStage(view, members);
    this.#keeper.draw(this.#offered.map(([, b]) => b));
    this.#nameTab();
    this.#sent.show([...this.#mine, ...this.#said].toSorted((a, b) => a.at - b.at));
    const gotten = this.#gotten;
    this.#received.show(gotten);
    byId('clear-received').hidden = gotten.filter((i) => this.#finished(i)).length < CLEAR_FROM;
    stayAwake(this.#busy);
  }
  /** On the shelf from this device, not passed on for others. */
  get #mine() { return [...this.#shelf.bundles.values()].filter((b) => b.info.from === undefined); }
  get #said() { return [...this.#shelf.notes.values()].filter((n) => n.from === undefined); }
  /** Oldest first. Something cleared comes back if it has to be sent again. */
  get #gotten(): (InBundle | InNote)[] {
    const all: (InBundle | InNote)[] = [];
    for (const { inbox } of this.#people.values()) all.push(...inbox.bundles.values(), ...inbox.notes.values());
    return all.filter((i) => !this.#cleared.has(i) || !this.#finished(i)).toSorted((a, b) => a.at - b.at);
  }
  #finished(item: InBundle | InNote): boolean {
    return !('files' in item) || (!this.#held(item) && item.files.length === item.info.count && item.files.every((f) => f.state === 'verified') && !this.#keeper.unsaved.has(item));
  }
  /** What's offered to this device and hasn't been downloaded yet. */
  get #offered(): [Person, InBundle][] {
    return [...this.#people.values()]
      .flatMap((p) => [...p.inbox.bundles.values()].filter((b) => b.files.length === b.info.count && (this.#held(b) || (p.link?.phase === 'paired' && !p.gone && b.files.every((f) => f.state === 'offered')))).map((b): [Person, InBundle] => [p, b]));
  }

  #status(view: View): string {
    const host = this.#host;
    switch (view) {
      case 'idle': return '';
      case 'opening': return 'Opening your room';
      case 'connecting': return 'Connecting';
      case 'waiting': return host ? 'Waiting for the host' : 'Waiting for people to join';
      case 'pairing': return 'Checking keys';
      case 'away': return `${host?.name ?? 'The host'} is offline`;
      case 'ended': return 'Not connected';
      case 'paired': {
        if (host) return `Connected to ${host.name}`;
        const here = this.#members.filter((p) => p.link?.phase === 'paired').length;
        return here === 1 ? '1 person connected' : `${here} people connected`;
      }
    }
  }
  #numbers = '';
  #drawSecurity(members: Person[]) {
    const host = this.#host;
    setText(byId('key-title'), host ? `Only you and ${host.name} have the key` : 'Each person has their own key');
    setText(byId('key-text'), host ? `Everything is sealed with AES-256 before it leaves this device. ${host.name}'s device passes it on to the others, sealed again for each of them. To be sure nobody is in between, check that you both see the same number:` : 'Everything is sealed with AES-256 before it leaves this device. To be sure nobody is in between, check that each person sees the number next to their name:');
    const list = members.filter((p) => p.link?.phase === 'paired').map((p) => [this.#label(p), (p.link?.compare ?? '').replace(/(...)(...)/, '$1 $2')] as const);
    if (this.#numbers !== JSON.stringify(list)) {
      this.#numbers = JSON.stringify(list);
      byId('numbers').replaceChildren(...list.map(([name, digits]) => h('li', {}, h('bdi', {}, name), h('output', { class: 'digits' }, digits))));
    }
    const relayed = members.filter((p) => p.route === 'relay').length;
    const looking = members.some((p) => p.route === null);
    setText(byId('route-title'), relayed ? (host ? 'Files pass through our server, sealed' : `Files for ${count(relayed, 'person').replace('persons', 'people')} pass through our server, sealed`) : looking ? 'Looking for a direct route' : 'Files go straight between the devices');
    setText(byId('route-text'), relayed ? `Those networks don't allow a direct connection. Our server can't read what it passes on, and keeps none of it. ${host ? `The whole room can send ${bytes(RELAY.maxBytes)} this way.` : `This room has used ${bytes(Math.min(this.#group?.relayed ?? 0, RELAY.maxBytes))} of the ${bytes(RELAY.maxBytes)} it can send this way.`}` : looking ? 'If there is none, sealed data passes through our server.' : 'They don\'t pass through our server at all.');
  }

  #drawStage(view: View, members: Person[]) {
    const seat = this.#seat;
    const host = this.#host;
    const spent = members.some((p) => p.link?.spent && p.route === 'relay');
    const code = this.#group?.codeWorks ?? true;
    const locked = this.#group?.locked ?? false;
    const empty = !this.#gotten.length && !this.#mine.length && !this.#said.length;
    const full = members.length >= ROOM.groupGuests;
    const ready = view === 'waiting' ? readyWords(this.#mine, this.#said.length) : '';
    const key = JSON.stringify([ready, view, this.#ending, spent, code, locked, empty, full, host?.name]);
    if (key === this.#shown) return;
    this.#shown = key;
    const invite = () => (seat?.role === 'host' ? waiting({
      link: linkFor(location.origin, seat.room, seat.link, '/group'), code: code ? codeFor(seat.room, seat.code) : null, tries: String(ROOM.groupCodeTries),
      ready, title: 'Share this with everyone', hint: 'People can scan it with their camera, or open the link.', share: 'Join my group on Drop',
    }) : null);
    const make = (): (HTMLElement | null)[] => {
      switch (view) {
        case 'idle': return [receive({ create: () => void this.#open(), scanned: (invite) => this.#join(invite), join: (typed) => { const found = readTyped(typed); if (found) this.#join(found); return !!found; }, or: 'or open a room of your own', open: 'Open a room' })];
        case 'opening': case 'connecting': case 'pairing': return [h('div', { class: 'stage__in' }, h('span', { class: 'orb' }), h('p', { class: 'stage__title' }, view === 'opening' ? 'Opening your room' : 'Connecting'))];
        case 'waiting':
          if (host) return [message('clock', 'Waiting for the host', 'Their page isn\'t open right now. This connects by itself when it\'s back.')];
          return [locked ? message('lock', 'The group is locked', 'Nobody new can join.', { label: 'Unlock', act: () => this.#group?.lock(false), icon: 'unlocked' }) : invite()];
        case 'away': return [message('offline', `${host?.name ?? 'The host'} went offline`, 'Transfers carry on by themselves when they\'re back.')];
        case 'ended': return [message(this.#ending === 'ended' ? 'unplug' : 'warning', ENDINGS[this.#ending][0], this.#ending === 'wrong' ? 'Check it with the person who gave it to you, and try again.' : ENDINGS[this.#ending][1], { label: 'Start again', act: () => location.assign('/group') })];
        case 'paired': return [
          spent ? message('warning', 'Some networks are blocking a direct connection', `Our server only passes on ${bytes(RELAY.maxBytes)} for each room. Use the same Wi-Fi, or try another network.`) : null,
          host ? (empty && !spent ? message('check', 'You\'re in', `What anybody adds shows up here, and everyone gets what you add.`) : null)
            : locked || full ? null : h('details', { class: 'more' }, h('summary', {}, icon('people'), 'Invite more people', icon('chevron')), invite()),
        ];
      }
    };
    // Somebody joining shouldn't close what's open.
    const stage = byId('stage');
    const wasOpen = stage.querySelector<HTMLDetailsElement>('.more')?.open ?? false;
    stage.replaceChildren(...make().filter((e) => e !== null));
    const more = stage.querySelector<HTMLDetailsElement>('.more');
    if (more) more.open = wasOpen;
  }

  readonly #title = document.title;
  #moved = false;
  #told = false;
  /** Shows progress in the tab, for people who are doing something else meanwhile. */
  #nameTab() {
    let [size, at, unfinished] = [0, 0, this.#paused];
    for (const p of this.#active) {
      for (const b of p.inbox.bundles.values()) {
        if (b.problem) unfinished = true;
        if (b.files.some((f) => f.state === 'receiving' || f.state === 'checking')) { size += b.info.size; at += b.files.reduce((n, f) => n + (f.state === 'verified' ? f.info.size : f.written), 0); }
      }
      for (const b of p.outbox.bundles.values()) if (b.files.some((f) => f.confirmed > 0) && !b.files.every((f) => f.saved)) {
        if (p.link?.phase === 'paired') unfinished = true;
        if (p.outbox.busy) { size += b.info.size; at += b.files.reduce((n, f) => n + f.confirmed, 0); }
      }
    }
    const busy = this.#busy;
    const done = !busy && !unfinished;
    if (busy) { this.#moved = true; this.#told = false; } else if (!document.hidden) this.#moved = false;
    if (this.#moved && done && !this.#told) { this.#told = true; chime(); }
    document.title = busy && size ? `${Math.floor((at / size) * 100)}% - Group drop` : this.#moved && done ? 'Done - Group drop' : this.#title;
  }
}

/** What to call this device until somebody types a name. */
function deviceName(): string {
  const { userAgent: ua, maxTouchPoints } = navigator;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return 'Android phone';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/CrOS/.test(ua)) return 'Chromebook';
  return 'Computer';
}
function readName(): string {
  try { return cleanName(localStorage.getItem(NAME) ?? '', deviceName()).slice(0, TRANSFER.personLength); } catch { return deviceName(); }
}
