// One room is one Durable Object with two seats: the host, who opened it, and one guest. It passes
// messages between them and can't read any that matter: files, names and text are sealed by the pages.
// Nothing sent is ever stored; only who holds which seat is, until the room ends.
import { DurableObject } from 'cloudflare:workers';
import { RELAY, relayCost, ROOM } from '../src/shared/config.ts';
import { isToken, PROTOCOL } from '../src/shared/signal.ts';
import type { Final, FromServer, Role, ToServer } from '../src/shared/signal.ts';
import type { Env } from './index.ts';

interface Saved { host: string; guest: string | null; guestLeft: number; opened: number }
interface Seat { role: Role; instance: string }

/** How often the amount relayed is written down, so a restart can't reset it. */
const NOTE_EVERY = 64 * 1024 ** 2;
const MINUTE = 60_000;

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
  async open(host: string): Promise<boolean> {
    if (await this.ctx.storage.get('room')) return false;
    await this.#save({ host, guest: null, guestLeft: 0, opened: Date.now() });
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
    const role: Role = key === room.host ? 'host' : 'guest';
    if (role === 'guest') {
      const waiting = Date.now() - room.guestLeft < ROOM.guestGraceSeconds * 1000;
      if (room.guest && room.guest !== key && (this.#at('guest') || waiting)) return refuse('full');
      room.guest = key;
    }

    this.#at(role)?.close(4000, 'replaced' satisfies Final);
    this.ctx.acceptWebSocket(ws, [role]);
    ws.serializeAttachment({ role, instance } satisfies Seat);
    await this.#save(room);
    await this.ctx.storage.setAlarm(room.opened + ROOM.hours * 60 * MINUTE);

    const peer = this.#at(role === 'host' ? 'guest' : 'host');
    this.#tell(ws, { t: 'hi', peer: peer ? seatOf(peer).instance : null, relayed: this.#relayed });
    this.#tell(peer, { t: 'peer', instance });
    return reply();
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (!this.#allows(ws)) return;
    const { role } = seatOf(ws);
    const peer = this.#at(role === 'host' ? 'guest' : 'host');
    if (typeof data !== 'string') return this.#relay(ws, peer, data);
    if (data.length > RELAY.maxText) return;
    let message: ToServer;
    try { message = JSON.parse(data) as ToServer; } catch { return; }
    switch (message?.t) {
      case 'hs': this.#tell(peer, { t: 'hs', d: message.d }); break;
      case 'reject': if (role === 'host') await this.#reject(); break;
      // Only the host may end a room: a guest may be somebody who doesn't know the secret.
      case 'end': if (role === 'host') await this.#end(); break;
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
  /** The open connection in a seat. */
  #at(role: Role): WebSocket | undefined { return this.ctx.getWebSockets(role).find(isOpen); }
  #tell(ws: WebSocket | undefined, message: FromServer) {
    try { ws?.send(JSON.stringify(message)); } catch { /* it's on its way out */ }
  }
  #allows(ws: WebSocket): boolean {
    const now = Date.now();
    let c = this.#counts.get(ws);
    if (!c || now - c.since >= 1000) this.#counts.set(ws, c = { since: now, count: 0 });
    return ++c.count <= RELAY.perSecond;
  }

  #relay(from: WebSocket, to: WebSocket | undefined, data: ArrayBuffer) {
    if (data.byteLength > RELAY.maxFrame || !to) return;
    if (this.#relayed >= RELAY.maxBytes) { this.#tell(from, { t: 'spent' }); return; }
    this.#relayed += relayCost(data.byteLength);
    if (this.#relayed - this.#noted >= NOTE_EVERY) {
      this.#noted = this.#relayed;
      void this.ctx.storage.put('relayed', this.#relayed);
    }
    try { to.send(data); } catch { /* it's on its way out */ }
  }

  /** The host found out that the guest doesn't know the secret. */
  async #reject() {
    const room = await this.ctx.storage.get<Saved>('room');
    if (room) await this.#save({ ...room, guest: null, guestLeft: 0 });
    this.#at('guest')?.close(4000, 'rejected' satisfies Final);
  }

  async #gone(ws: WebSocket) {
    const { role } = seatOf(ws);
    if (this.#at(role)) return; // already back on a new connection
    this.#tell(this.#at(role === 'host' ? 'guest' : 'host'), { t: 'away' });
    const room = await this.ctx.storage.get<Saved>('room');
    if (!room) return;
    if (role === 'guest' && room.guest) await this.#save({ ...room, guestLeft: Date.now() });
    if (!this.ctx.getWebSockets().some(isOpen)) await this.ctx.storage.setAlarm(Date.now() + ROOM.emptyMinutes * MINUTE);
  }

  async #end() {
    for (const ws of this.ctx.getWebSockets()) try { ws.close(4000, 'ended' satisfies Final); } catch { /* already closed */ }
    this.#relayed = this.#noted = 0;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

const isOpen = (ws: WebSocket) => ws.readyState === WebSocket.OPEN;
const seatOf = (ws: WebSocket) => ws.deserializeAttachment() as Seat;
