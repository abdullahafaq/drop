// The host's side of a group: one connection to the room server, and over it a separate secure link to
// each guest, with its own keys. A guest can't read what's meant for another.
import { RELAY, relayCost, ROOM } from '../shared/config.ts';
import type { FromServer, ToServer } from '../shared/signal.ts';
import { token } from '../crypto/bytes.ts';
import { Link } from './link.ts';
import type { Channel, Ending, Guesses, HostSeat, LinkEvents } from './link.ts';
import { Signal } from './signal.ts';
import type { SignalEvents } from './signal.ts';

export interface GroupEvents {
  /** Somebody knocked. They haven't shown that they know the secret until `paired`. */
  guest(id: number, start: (on: LinkEvents) => Link): void;
  /** They're gone for good. */
  left(id: number): void;
  changed(): void;
  seat(seat: HostSeat): void;
  ended(why: Ending): void;
}

/** Tries at the short code, for everybody together. Several people may type it at the same moment, so
 *  the ones that aren't settled yet are held against the limit too, and the rest wait their turn. */
export class SharedGuesses implements Guesses {
  #wrong: number;
  #open = 0;
  #waiting: (() => void)[] = [];
  readonly #limit: number;
  readonly #keep: (tries: number) => void;
  constructor(limit: number, wrong: number, keep: (tries: number) => void) { this.#limit = limit; this.#wrong = wrong; this.#keep = keep; }

  get works(): boolean { return this.#wrong < this.#limit; }
  async take(): Promise<boolean> {
    while (this.works && this.#wrong + this.#open >= this.#limit) await new Promise<void>((resolve) => { this.#waiting.push(resolve); });
    if (!this.works) return false;
    this.#open++;
    this.#keep(this.#wrong + this.#open);
    return true;
  }
  settle(right: boolean): void {
    this.#open--;
    if (!right) this.#wrong++;
    this.#keep(this.#wrong + this.#open);
    for (const go of this.#waiting.splice(0)) go();
  }
}

export class Group {
  /** Whether the server can be reached. */
  online = false;
  /** Bytes the whole room has sent through the server. */
  relayed = 0;
  readonly #seat: HostSeat;
  readonly #on: GroupEvents;
  readonly #signal: Signal;
  readonly #guesses: SharedGuesses;
  readonly #links = new Map<number, { link: Link; events: SignalEvents }>();
  /** Have shown that they know the secret, so they keep their place when a later try goes wrong. */
  readonly #proven = new Set<number>();
  #over = false;

  constructor(seat: HostSeat, on: GroupEvents) {
    this.#seat = seat;
    this.#on = on;
    this.#guesses = new SharedGuesses(ROOM.groupCodeTries, seat.tries ?? 0, (tries) => { seat.tries = tries; on.seat(seat); on.changed(); });
    this.#signal = new Signal(seat.room, seat.key, token(), {
      message: (m) => this.#hear(m),
      frame: (frame) => {
        if (frame.length <= RELAY.address) return;
        this.relayed += relayCost(frame.length - RELAY.address);
        this.#links.get(new DataView(frame.buffer, frame.byteOffset).getUint16(0))?.events.frame(frame.subarray(RELAY.address));
      },
      lost: () => { this.online = false; for (const { events } of this.#links.values()) events.lost(); on.changed(); },
      closed: (why) => this.#end(why),
    });
  }

  get codeWorks(): boolean { return this.#guesses.works; }
  /** Nobody new can join. Kept with the seat, like who was sent away, in case the server can't be told right now. */
  get locked(): boolean { return this.#seat.locked === true; }
  get #removed(): number[] { return this.#seat.removed ?? []; }

  lock(on: boolean): void { this.#seat.locked = on; this.#on.seat(this.#seat); this.#signal.send({ t: 'lock', on }); this.#on.changed(); }
  /** Sends somebody away. They still know the link, so the room is locked as well. */
  remove(id: number): void {
    this.#seat.removed = [...this.#removed, id];
    this.lock(true);
    this.#signal.send({ t: 'reject', to: id, why: 'removed' });
    this.#drop(id);
  }
  /** Ends the room for everybody. */
  end(): void { this.#signal.send({ t: 'end' }); this.#end('ended'); }
  /** The page is closing. */
  leave(): void {
    this.#over = true;
    for (const { link } of this.#links.values()) link.leave();
    this.#signal.stop();
  }
  #end(why: Ending) { if (!this.#over) { this.leave(); this.#on.ended(why); } }

  #hear(m: FromServer) {
    if (m.t === 'hi') {
      this.online = true;
      this.relayed = m.relayed;
      if (this.locked !== m.locked) this.#signal.send({ t: 'lock', on: this.locked });
      for (const to of this.#removed) this.#signal.send({ t: 'reject', to, why: 'removed' });
      const here = new Map((m.guests ?? []).filter((g) => !this.#removed.includes(g.id)).map((g) => [g.id, g.instance]));
      for (const id of here.keys()) this.#link(id);
      for (const [id, { events }] of this.#links) events.message({ t: 'hi', peer: here.get(id) ?? null, relayed: 0 });
      this.#on.changed();
    } else if (m.t === 'spent') for (const { events } of this.#links.values()) events.message(m);
    else if (m.from !== undefined && !this.#removed.includes(m.from)) (m.t === 'peer' ? this.#link(m.from) : this.#links.get(m.from))?.events.message(m);
  }

  #link(id: number) {
    const known = this.#links.get(id);
    if (known) return known;
    let events!: SignalEvents;
    this.#on.guest(id, (on) => {
      const link = new Link(this.#seat, on, { guesses: this.#guesses, connect: (e) => { events = e; return this.#channel(id); } });
      this.#links.set(id, { link, events });
      return link;
    });
    return this.#links.get(id);
  }
  /** One guest's share of the connection. */
  #channel(id: number): Channel {
    const signal = this.#signal;
    const send = (m: ToServer) => {
      if (m.t === 'hs') { if (m.d.s === 'welcome') this.#proven.add(id); signal.send({ ...m, to: id }); }
      else if (m.t === 'reject' || m.t === 'end') {
        signal.send(m.t === 'end' ? { t: 'reject', to: id, why: 'ended' } : { ...m, to: id, why: 'rejected' });
        if (m.t === 'reject' && this.#proven.has(id)) return; // it tries again by itself
        // Not in the middle of what the link is doing.
        queueMicrotask(() => this.#drop(id));
      }
    };
    return {
      get open() { return signal.open; },
      get buffered() { return signal.buffered; },
      send,
      sendFrame: (frame) => {
        const addressed = new Uint8Array(RELAY.address + frame.length);
        new DataView(addressed.buffer).setUint16(0, id);
        addressed.set(frame, RELAY.address);
        this.relayed += relayCost(frame.length);
        signal.sendFrame(addressed);
      },
      stop: () => { /* the others still need it */ },
    };
  }
  #drop(id: number) {
    const gone = this.#links.get(id);
    if (!gone) return;
    this.#links.delete(id);
    gone.link.leave();
    this.#on.left(id);
  }
}
