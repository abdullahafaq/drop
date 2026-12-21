// The secure connection to the other device. It pairs over the room server, then sends sealed messages
// directly where the network allows and through the server where it doesn't.
import { RELAY, relayCost, ROOM, TRANSFER } from '../shared/config.ts';
import type { Final, FromServer, Handshake, Role } from '../shared/signal.ts';
import { text, token, utf8 } from '../crypto/bytes.ts';
import type { Bytes } from '../crypto/bytes.ts';
import { answerAsHost, startAsGuest } from '../crypto/pairing.ts';
import type { Derived, Keys, Route } from '../crypto/pairing.ts';
import { Queue } from '../crypto/seal.ts';
import { Direct } from './direct.ts';
import type { DirectMessage } from './direct.ts';
import { Signal } from './signal.ts';

/** What this tab needs to get back into its room after a reload. */
export type Seat =
  | { role: 'host'; room: string; key: string; link: string; code: string; tries?: number }
  | { role: 'guest'; room: string; key: string; secret: string; how: 'link' | 'code' };

export type Phase = 'connecting' | 'waiting' | 'pairing' | 'paired' | 'away';
export type Ending = Final | 'offline' | 'wrong' | 'code-off';

export interface LinkEvents {
  phase(phase: Phase): void;
  /** A new pairing, so nothing from an earlier one still counts. */
  paired(): void;
  /** Messages on their way may have been lost. */
  reset(): void;
  /** Which way messages go. `null` while a direct connection may still work out. */
  route(route: Route | null): void;
  message(plain: Bytes): void;
  /** The seat changed and has to be kept again. */
  seat(seat: Seat): void;
  ended(why: Ending): void;
}

/** First byte of every sealed message. */
const KIND = { app: 0, direct: 1, bye: 2 } as const;
const BYE_WITHIN = 1_200;
/** Closing a direct connection drops what's still queued, so it gets a moment to leave. */
const BYE_LEAVES = 300;
const ANSWER_WITHIN = 20_000;
const RELAY_BUFFER = 1024 ** 2;

export class Link {
  readonly role: Role;
  phase: Phase = 'connecting';
  /** True once the server won't pass on any more for this room. */
  spent = false;
  /** Bytes this room has sent through the server, both ways. */
  relayed = 0;
  /** The same six digits on both devices, while they're paired. */
  compare = '';
  #keys: Keys | null = null;
  #peer: string | null = null;
  /** Whether the other device is connected to the server right now. */
  #present = false;
  #keysFor: string | null = null;
  #direct: Direct | null = null;
  #directBy = 0;
  #pending: Derived | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #hello: ReturnType<typeof startAsGuest> | null = null;
  #stopped = false;
  readonly #seat: Seat;
  readonly #signal: Signal;
  readonly #on: LinkEvents;
  readonly #steps = new Queue();
  readonly #out = { direct: new Queue(), relay: new Queue() };
  readonly #in = { direct: new Queue(), relay: new Queue() };

  constructor(seat: Seat, on: LinkEvents) {
    this.#seat = seat;
    this.role = seat.role;
    this.#on = on;
    this.#signal = new Signal(seat.room, seat.key, token(), {
      message: (m) => { void this.#steps.run(() => this.#hear(m)).catch(() => this.#fumble()); },
      frame: (frame) => { this.relayed += relayCost(frame.length); this.#receive('relay', frame); },
      lost: () => { this.#present = false; if (!this.#direct?.open) this.#setPhase(this.#keys ? 'away' : 'connecting'); },
      closed: (why) => this.#end(why === 'rejected' ? 'wrong' : why),
    });
  }

  /** False after too many wrong short codes. */
  get codeWorks(): boolean { return this.#tries < ROOM.codeTries; }
  /** Kept with the seat, so reloading the page doesn't give anybody new guesses. */
  get #tries(): number { return this.#seat.role === 'host' ? this.#seat.tries ?? 0 : 0; }
  set #tries(tries: number) { if (this.#seat.role === 'host') { this.#seat.tries = tries; this.#on.seat(this.#seat); } }
  get route(): Route { return this.#direct?.open ? 'direct' : 'relay'; }

  /** Sends a sealed message. False means it can't have arrived; after a `reset` everything is agreed again. */
  send(plain: Bytes): Promise<boolean> { return this.#send(KIND.app, plain); }

  /** Resolves when bulk data may be sent: at once if there's a direct route, else after a moment, relayed. */
  async clear(): Promise<boolean> {
    while (!this.#stopped) {
      if (this.phase === 'paired') {
        if (this.#direct?.open) return true;
        if (Date.now() > this.#directBy && !this.spent && this.#signal.open) {
          if (this.#signal.buffered < RELAY_BUFFER) return true;
        }
      }
      await new Promise((resolve) => { setTimeout(resolve, 40); });
    }
    return false;
  }

  /** Ends the room for both devices. */
  end(): void {
    if (this.role === 'host') { this.#signal.send({ t: 'end' }); this.#end('ended'); return; }
    // The server can't tell whether a guest knows the secret, so a guest asks the host, sealed.
    const late = new Promise((resolve) => { setTimeout(resolve, BYE_WITHIN); });
    void Promise.race([this.phase === 'paired' ? this.#bye() : null, late]).finally(() => this.#end('ended'));
  }

  /** The page is closing. Says so at once, so the other side doesn't have to work it out. */
  leave(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#direct?.stop();
    this.#signal.stop();
  }

  /** Goes both ways, because either may be down. */
  async #bye() {
    const direct = this.#direct?.open ? this.#send(KIND.bye, new Uint8Array(), 'direct') : false;
    const [relayed] = await Promise.all([this.#send(KIND.bye, new Uint8Array(), 'relay'), direct]);
    if (!relayed || this.spent) await new Promise((resolve) => { setTimeout(resolve, BYE_LEAVES); });
  }

  #end(why: Ending) {
    if (this.#stopped) return;
    this.leave();
    this.#on.ended(why);
  }
  #setPhase(phase: Phase) { if (phase !== this.phase && !this.#stopped) { this.phase = phase; this.#on.phase(phase); } }

  // ---------------------------------------------------------------- pairing

  async #hear(m: FromServer) {
    switch (m.t) {
      case 'hi': this.relayed = m.relayed; if (m.peer) this.#met(m.peer); else this.#setPhase(this.#keys ? 'away' : 'waiting'); break;
      case 'peer': this.#met(m.instance); break;
      case 'away':
        this.#present = false;
        // Left before proving it knew the secret, so its place isn't kept for it.
        if (this.role === 'host' && this.phase === 'pairing') this.#fumble();
        if (!this.#direct?.open) this.#setPhase(this.#keys ? 'away' : 'waiting');
        break;
      case 'spent': if (!this.spent) { this.spent = true; this.#on.reset(); } break;
      case 'hs': await (this.role === 'host' ? this.#asHost(m.d) : this.#asGuest(m.d)); break;
      default:
    }
  }

  /** The other device is here. If it's the page we already share keys with, carry on where we were. */
  #met(instance: string) {
    this.#peer = instance;
    this.#present = true;
    if (this.#keys && this.#keysFor === instance) {
      this.#setPhase('paired');
      this.#on.reset();
      if (!this.#direct?.open) this.#goDirect();
      return;
    }
    // A different page, so nothing agreed with the last one counts.
    this.#direct?.stop();
    this.#direct = this.#keys = this.#pending = null;
    this.#setPhase('pairing');
    this.#deadline();
    if (this.#seat.role === 'guest') {
      this.#hello = startAsGuest(this.#seat.room, this.#seat.secret, this.#seat.how);
      this.#signal.send({ t: 'hs', d: this.#hello.hello });
    }
  }
  #deadline() {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#fumble('offline'), ANSWER_WITHIN);
  }
  /** Pairing went wrong. The host frees the place; the guest finds out when it's disconnected. */
  #fumble(why: Ending = 'wrong') {
    if (this.phase !== 'pairing') return;
    if (this.role === 'guest') { this.#end(why); return; }
    clearTimeout(this.#timer);
    this.#pending = null;
    this.#signal.send({ t: 'reject' });
    this.#setPhase('waiting');
  }

  async #asHost(d: Handshake) {
    if (this.#seat.role !== 'host' || this.phase !== 'pairing') return;
    if (d.s === 'hello') {
      if (this.#pending) return; // one try per connection
      if (d.how !== 'link' && d.how !== 'code') return;
      if (d.how === 'code' && !this.codeWorks) {
        this.#signal.send({ t: 'hs', d: { s: 'no', why: 'code-off' } });
        this.#fumble();
        return;
      }
      const { answer, derived } = await answerAsHost(this.#seat.room, d.how === 'link' ? this.#seat.link : this.#seat.code, d);
      this.#pending = derived;
      // Counted before the guest can find out, so hanging up doesn't give a free guess.
      if (d.how === 'code') this.#tries++;
      this.#signal.send({ t: 'hs', d: answer });
    } else if (d.s === 'confirm' && this.#pending) {
      if (!this.#pending.agrees(d.tag)) {
        this.#signal.send({ t: 'hs', d: { s: 'no', why: 'wrong' } });
        this.#fumble();
        return;
      }
      this.#signal.send({ t: 'hs', d: { s: 'welcome', tag: this.#pending.mine } });
      this.#tries = 0;
      this.#paired(this.#pending);
    }
  }

  async #asGuest(d: Handshake) {
    if (this.phase !== 'pairing') return;
    if (d.s === 'no') this.#end(d.why === 'code-off' ? 'code-off' : 'wrong');
    else if (d.s === 'answer' && this.#hello) {
      this.#pending = await this.#hello.finish(d);
      this.#hello = null;
      this.#signal.send({ t: 'hs', d: { s: 'confirm', tag: this.#pending.mine } });
    } else if (d.s === 'welcome' && this.#pending) {
      if (!this.#pending.agrees(d.tag)) { this.#end('wrong'); return; }
      this.#paired(this.#pending);
    }
  }

  #paired({ keys, compare }: Derived) {
    clearTimeout(this.#timer);
    this.#pending = null;
    this.#keys = keys;
    this.compare = compare;
    this.#keysFor = this.#peer;
    this.#on.paired();
    this.#setPhase('paired');
    this.#on.route(null);
    this.#goDirect();
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#on.route(this.route), TRANSFER.directWait);
    this.#on.reset();
  }

  // ---------------------------------------------------------------- routes

  #goDirect() {
    this.#directBy = Date.now() + TRANSFER.directWait;
    const direct = this.#direct ??= new Direct(this.role === 'host', {
      signal: (m) => { void this.#send(KIND.direct, utf8(JSON.stringify(m)), 'relay'); },
      open: () => { this.#on.route('direct'); this.#on.reset(); },
      lost: () => {
        this.#on.route('relay');
        if (this.#signal.open && this.#present) this.#on.reset(); else this.#setPhase('away');
      },
      frame: (frame) => this.#receive('direct', frame),
    });
    void direct.start().catch(() => { /* the relay keeps working */ });
  }

  #send(kind: number, plain: Bytes, route = this.route): Promise<boolean> {
    const keys = this.#keys;
    if (!keys) return Promise.resolve(false);
    return this.#out[route].run(async () => {
      const inner = new Uint8Array(plain.length + 1);
      inner[0] = kind;
      inner.set(plain, 1);
      const frame = await keys[route].sealer.seal(inner);
      if (keys !== this.#keys || frame.length > RELAY.maxFrame) return false;
      if (route === 'direct') return (await this.#direct?.send(frame)) ?? false;
      if (!this.#signal.open) return false;
      this.#signal.sendFrame(frame);
      this.relayed += relayCost(frame.length);
      return true;
    });
  }

  #receive(route: Route, frame: Bytes) {
    const keys = this.#keys;
    if (!keys) return;
    void this.#in[route].run(async () => {
      let inner: Bytes;
      // Not genuine, or left over from an earlier pairing.
      try { inner = await keys[route].opener.open(frame); } catch { return; }
      if (keys !== this.#keys || this.#stopped) return;
      const plain = inner.subarray(1);
      if (inner[0] === KIND.app) this.#on.message(plain);
      else if (inner[0] === KIND.bye && this.role === 'host') this.end();
      else if (inner[0] === KIND.direct && route === 'relay') {
        await this.#direct?.hear(JSON.parse(text(plain)) as DirectMessage).catch(() => { /* the relay keeps working */ });
      }
    }).catch((error: unknown) => { console.error('A message could not be handled.', error); });
  }
}
