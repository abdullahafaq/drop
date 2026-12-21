// One room is one Durable Object: the host, who opened it, and one guest, or up to eight in a group. It
// passes messages between the host and each guest and can't read any that matter: files, names and text
// are sealed by the pages. Guests never reach each other. Nothing sent is ever stored; only who holds
// which place is, until the room ends.
import { DurableObject } from 'cloudflare:workers';
import { RELAY, relayCost, ROOM } from '../src/shared/config.ts';
import { isToken, PARTINGS, PROTOCOL } from '../src/shared/signal.ts';
import type { Final, FromServer, Parting, Role, ToServer } from '../src/shared/signal.ts';
import type { Env } from './index.ts';

/** `left` is when a guest was last seen leaving. Its place is kept for a while after that. `proven`, in
 *  groups: the host has welcomed it, so it knows the secret. */
interface Guest { id: number; key: string; left: number; proven?: boolean }
interface Saved { host: string; opened: number; group?: boolean; locked?: boolean; guests?: Guest[]; lastId?: number }
/** Kept with each connection. The host's `id` is 0. */
interface Seat { role: Role; instance: string; id: number; group: boolean; proven?: boolean }

/** How often the amount relayed is written down, so a restart can't reset it. */
const NOTE_EVERY = 64 * 1024 ** 2;
const MINUTE = 60_000;
const MAX_ID = 0xffff;

export class Room extends DurableObject<Env> {
  #relayed = 0;
  #noted = 0;
  #counts = new WeakMap<WebSocket, { since: number; count: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keeps connections alive without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    void ctx.blockConcurrencyWhile(async () => {
      this.#relayed = this.#noted = (await ctx.storage.get<number>('relayed')) ?? 0;
    });
  }

  /** Claims this name. False if the room is already in use. */
  async open(host: string, group: boolean): Promise<boolean> {
    if (await this.ctx.storage.get('room')) return false;
    await this.#save({ host, group, opened: Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + ROOM.emptyMinutes * MINUTE);
    return true;
  }

  override async fetch(request: Request): Promise<Response> {
    const [, key, instance] = (request.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map((s) => s.trim());
    const { 0: client, 1: ws } = new WebSocketPair();
    const headers = { 'Sec-WebSocket-Protocol': PROTOCOL };
    const reply = () => new Response(null, { status: 101, webSocket: client, headers });
    // Browsers hide why a handshake failed, so refusals are sent as the reason for closing.
    const refuse = (why: Final) => { ws.accept(); ws.close(4000, why); return reply(); };

    const room = await this.ctx.storage.get<Saved>('room');
    if (!room || !isToken(key) || !isToken(instance)) return refuse('no-room');
    const group = room.group === true;
    const role: Role = key === room.host ? 'host' : 'guest';
    let [id, proven] = [0, false];
    if (role === 'guest') {
      const place = this.#place(room, key);
      if (typeof place === 'string') return refuse(place);
      [id, proven] = [place.id, place.proven === true];
    }

    this.#at(id)?.close(4000, 'replaced' satisfies Final);
    this.ctx.acceptWebSocket(ws, [tag(id)]);
    ws.serializeAttachment({ role, instance, id, group, proven } satisfies Seat);
    await this.#save(room);
    await this.ctx.storage.setAlarm(room.opened + ROOM.hours * 60 * MINUTE);

    const relayed = this.#relayed;
    if (role === 'guest') {
      const host = this.#at(0);
      this.#tell(ws, { t: 'hi', peer: host ? seatOf(host).instance : null, relayed, ...(group && { group }) });
      this.#tell(host, { t: 'peer', instance, ...(group && { from: id }) });
      return reply();
    }
    const guests = this.#guests();
    if (group) this.#tell(ws, { t: 'hi', peer: null, relayed, group, locked: room.locked === true, guests: guests.map((g) => ({ id: seatOf(g).id, instance: seatOf(g).instance })) });
    else this.#tell(ws, { t: 'hi', peer: guests[0] ? seatOf(guests[0]).instance : null, relayed });
    for (const guest of guests) this.#tell(guest, { t: 'peer', instance });
    return reply();
  }

  /** The guest's old place, a new one, or why there is none. */
  #place(room: Saved, key: string): Guest | Final {
    const guests = room.guests ?? [];
    const known = guests.find((g) => g.key === key);
    const taken = (g: Guest) => !!this.#at(g.id) || Date.now() - g.left < ROOM.guestGraceSeconds * 1000;
    if (guests.filter((g) => g !== known && taken(g)).length >= (room.group ? ROOM.groupGuests : 1)) return room.group ? 'group-full' : 'full';
    if (known) return known;
    if (room.locked) return 'locked';
    const id = (room.lastId ?? 0) + 1;
    if (id > MAX_ID) return 'group-full';
    room.lastId = id;
    const guest: Guest = { id, key, left: 0 };
    // Forgets whoever has been gone longest.
    const gone = guests.filter((g) => !taken(g)).toSorted((a, b) => b.left - a.left).slice(0, room.group ? ROOM.groupRemembers : 0);
    room.guests = [...guests.filter(taken), ...gone, guest];
    return guest;
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (!this.#allows(ws)) return;
    const { role, id, group } = seatOf(ws);
    if (typeof data !== 'string') return this.#relay(ws, data);
    if (data.length > RELAY.maxText) return;
    let message: ToServer;
    try { message = JSON.parse(data) as ToServer; } catch { return; }
    if (role === 'guest') {
      if (message?.t === 'hs') this.#tell(this.#at(0), { t: 'hs', d: message.d, ...(group && { from: id }) });
      // Only the host may do more: a guest may be somebody who doesn't know the secret.
      return;
    }
    switch (message?.t) {
      case 'hs': {
        const guest = group ? this.#guest(message.to) : this.#guests()[0];
        if (group && guest && message.d?.s === 'welcome') await this.#prove(guest);
        this.#tell(guest, { t: 'hs', d: message.d });
        break;
      }
      case 'reject': await (group ? this.#part(message.to, message.why, message.instance) : this.#reject()); break;
      case 'lock': if (group) await this.#lock(message.on === true); break;
      case 'end': await this.#end(); break;
      default:
    }
  }
  override async webSocketClose(ws: WebSocket): Promise<void> { await this.#gone(ws); }
  override async webSocketError(ws: WebSocket): Promise<void> { await this.#gone(ws); }

  override async alarm(): Promise<void> {
    const room = await this.ctx.storage.get<Saved>('room');
    const until = (room?.opened ?? 0) + ROOM.hours * 60 * MINUTE;
    if (room && Date.now() < until && this.ctx.getWebSockets().some(isOpen)) await this.ctx.storage.setAlarm(until);
    else await this.#end();
  }

  #save(room: Saved) { return this.ctx.storage.put('room', room); }
  /** The open connection in a place. */
  #at(id: number): WebSocket | undefined { return this.ctx.getWebSockets(tag(id)).find(isOpen); }
  #guest(id: unknown): WebSocket | undefined { return Number.isInteger(id) && id !== 0 ? this.#at(id as number) : undefined; }
  #guests(): WebSocket[] { return this.ctx.getWebSockets().filter((ws) => isOpen(ws) && seatOf(ws).role === 'guest'); }
  #tell(ws: WebSocket | undefined, message: FromServer) {
    try { ws?.send(JSON.stringify(message)); } catch { /* it's on its way out */ }
  }
  #allows(ws: WebSocket): boolean {
    const now = Date.now();
    let c = this.#counts.get(ws);
    if (!c || now - c.since >= 1000) this.#counts.set(ws, c = { since: now, count: 0 });
    return ++c.count <= RELAY.perSecond;
  }

  #relay(from: WebSocket, data: ArrayBuffer) {
    const { role, id, group, proven } = seatOf(from);
    // Somebody who doesn't know the secret has nothing to send, and mustn't use up the group's allowance.
    if (role === 'guest' && group && !proven) return;
    let to: WebSocket | undefined;
    let frame = data;
    if (role === 'host' && group) {
      if (data.byteLength <= RELAY.address) return;
      to = this.#guest(new DataView(data).getUint16(0));
      frame = data.slice(RELAY.address);
    } else to = role === 'host' ? this.#guests()[0] : this.#at(0);
    if (frame.byteLength > RELAY.maxFrame || !to) return;
    if (this.#relayed >= RELAY.maxBytes) { this.#tell(from, { t: 'spent' }); return; }
    this.#relayed += relayCost(frame.byteLength);
    if (this.#relayed - this.#noted >= NOTE_EVERY) {
      this.#noted = this.#relayed;
      void this.ctx.storage.put('relayed', this.#relayed);
    }
    if (role === 'guest' && group) {
      const addressed = new Uint8Array(RELAY.address + frame.byteLength);
      new DataView(addressed.buffer).setUint16(0, id);
      addressed.set(new Uint8Array(frame), RELAY.address);
      frame = addressed.buffer;
    }
    try { to.send(frame); } catch { /* it's on its way out */ }
  }

  /** The host found out that the guest doesn't know the secret. */
  async #reject() {
    const room = await this.ctx.storage.get<Saved>('room');
    if (room) await this.#save({ ...room, guests: [] });
    for (const guest of this.#guests()) guest.close(4000, 'rejected' satisfies Final);
  }
  /** The same in a group, or the host sends somebody away. */
  async #part(id: unknown, why: Parting | undefined, instance: string | undefined) {
    const room = await this.ctx.storage.get<Saved>('room');
    const guest = this.#guest(id);
    // Meant for a page that has been replaced by a newer one.
    if (!room || (why === 'rejected' && guest && instance && seatOf(guest).instance !== instance)) return;
    // Somebody who proved themselves before only had a bad moment, like a reload halfway: they may try again.
    if (why === 'rejected' && room.guests?.some((g) => g.id === id && g.proven)) { guest?.close(4000, 'again'); return; }
    await this.#save({ ...room, guests: (room.guests ?? []).filter((g) => g.id !== id) });
    guest?.close(4000, (why && PARTINGS.includes(why) ? why : 'rejected') satisfies Final);
  }
  async #prove(ws: WebSocket) {
    const seat = seatOf(ws);
    if (seat.proven) return;
    ws.serializeAttachment({ ...seat, proven: true } satisfies Seat);
    const room = await this.ctx.storage.get<Saved>('room');
    const guest = room?.guests?.find((g) => g.id === seat.id);
    if (room && guest) { guest.proven = true; await this.#save(room); }
  }
  async #lock(on: boolean) {
    const room = await this.ctx.storage.get<Saved>('room');
    if (room) await this.#save({ ...room, locked: on });
  }

  async #gone(ws: WebSocket) {
    const { role, id, group } = seatOf(ws);
    if (this.#at(id)) return; // already back on a new connection
    if (role === 'guest') this.#tell(this.#at(0), { t: 'away', ...(group && { from: id }) });
    else for (const guest of this.#guests()) this.#tell(guest, { t: 'away' });
    const room = await this.ctx.storage.get<Saved>('room');
    if (!room) return;
    const guest = room.guests?.find((g) => role === 'guest' && g.id === id);
    if (guest) { guest.left = Date.now(); await this.#save(room); }
    if (!this.ctx.getWebSockets().some(isOpen)) await this.ctx.storage.setAlarm(Date.now() + ROOM.emptyMinutes * MINUTE);
  }

  async #end() {
    for (const ws of this.ctx.getWebSockets()) try { ws.close(4000, 'ended' satisfies Final); } catch { /* already closed */ }
    this.#relayed = this.#noted = 0;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

const tag = (id: number) => `place-${id}`;
const isOpen = (ws: WebSocket) => ws.readyState === WebSocket.OPEN;
const seatOf = (ws: WebSocket) => ws.deserializeAttachment() as Seat;
