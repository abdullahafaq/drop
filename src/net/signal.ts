// The connection to the room server. Reconnects by itself until the server says the room is over.
import { isFinal, PROTOCOL } from '../shared/signal.ts';
import type { Final, FromServer, ToServer } from '../shared/signal.ts';
import type { Bytes } from '../crypto/bytes.ts';

export interface SignalEvents {
  message(message: FromServer): void;
  frame(frame: Bytes): void;
  lost(): void;
  closed(why: Final | 'offline'): void;
}

const PING_EVERY = 15_000;
const PONG_WITHIN = 8_000;
const FIRST_TRIES = 4;
const OPEN_TRIES = 4;

/** Asks the server for a new room and returns its name. */
export async function openRoom(key: string, group = false): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const reply = await fetch('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(group ? { key, group } : { key }) });
    if (reply.ok) return ((await reply.json()) as { room: string }).room;
    // Only the server's own trouble is worth another try.
    if (reply.status < 500 || attempt === OPEN_TRIES) throw new Error('busy');
    await new Promise((resolve) => { setTimeout(resolve, 400 * attempt); });
  }
}

export class Signal {
  #ws: WebSocket | null = null;
  #tries = 0;
  #opened = false;
  #stopped = false;
  #again: ReturnType<typeof setTimeout> | undefined;
  #ping: ReturnType<typeof setInterval> | undefined;
  #pong: ReturnType<typeof setTimeout> | undefined;
  readonly #url: URL;
  readonly #protocols: string[];
  readonly #on: SignalEvents;

  constructor(room: string, key: string, instance: string, on: SignalEvents) {
    this.#url = new URL(`/api/rooms/${room}/ws`, location.href);
    this.#url.protocol = this.#url.protocol.replace('http', 'ws');
    // The token travels as a protocol name because addresses end up in logs and headers like this don't.
    this.#protocols = [PROTOCOL, key, instance];
    this.#on = on;
    document.addEventListener('visibilitychange', this.#wake);
    addEventListener('online', this.#wake);
    this.#connect();
  }

  get open(): boolean { return this.#ws?.readyState === WebSocket.OPEN; }
  get buffered(): number { return this.#ws?.bufferedAmount ?? 0; }
  send(message: ToServer): void { if (this.open) this.#ws?.send(JSON.stringify(message)); }
  sendFrame(frame: Bytes): void { if (this.open) this.#ws?.send(frame); }

  /** Leaves for good. */
  stop(): void {
    this.#stopped = true;
    this.#quiet();
    clearTimeout(this.#again);
    document.removeEventListener('visibilitychange', this.#wake);
    removeEventListener('online', this.#wake);
    this.#ws?.close(1000);
  }

  /** A phone that wakes up reconnects at once instead of waiting for its next try. */
  readonly #wake = () => {
    if (document.visibilityState !== 'visible' || this.#stopped) return;
    if (this.open) this.#check(); else if (this.#ws?.readyState !== WebSocket.CONNECTING) this.#connect();
  };
  #quiet() { clearInterval(this.#ping); clearTimeout(this.#pong); this.#pong = undefined; }

  /** Finds connections that died without saying so. */
  #check() {
    if (this.#pong || !this.open) return;
    this.#ws?.send('ping');
    this.#pong = setTimeout(() => { const ws = this.#ws; this.#drop(''); ws?.close(); }, PONG_WITHIN);
  }

  #connect() {
    clearTimeout(this.#again);
    const ws = this.#ws = new WebSocket(this.#url, this.#protocols);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { if (ws === this.#ws) this.#ping = setInterval(() => this.#check(), PING_EVERY); };
    ws.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (ws !== this.#ws) return;
      // Anything at all proves the connection is alive.
      clearTimeout(this.#pong); this.#pong = undefined;
      if (data === 'pong') return;
      if (typeof data !== 'string') { this.#on.frame(new Uint8Array(data)); return; }
      const message = JSON.parse(data) as FromServer;
      if (message.t === 'hi') { this.#tries = 0; this.#opened = true; }
      this.#on.message(message);
    };
    ws.onclose = ({ reason }) => { if (ws === this.#ws) this.#drop(reason); };
  }

  #drop(reason: string) {
    this.#quiet();
    this.#ws = null;
    if (this.#stopped) return;
    const over = isFinal(reason);
    if (over || (!this.#opened && this.#tries >= FIRST_TRIES)) {
      this.stop();
      this.#on.closed(over ? reason : 'offline');
      return;
    }
    this.#again = setTimeout(() => this.#connect(), Math.min(5_000, 300 * 2 ** this.#tries++) * (0.8 + Math.random() * 0.4));
    if (this.#opened) this.#on.lost();
  }
}
