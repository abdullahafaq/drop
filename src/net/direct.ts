// A direct connection between the two devices (WebRTC). The host offers, the guest answers. If it breaks,
// the host tries again a few times; meanwhile everything goes through the server.
import { ICE_SERVERS } from '../shared/config.ts';
import type { Bytes } from '../crypto/bytes.ts';

/** Sent sealed, so the server never sees either device's network details. */
export type DirectMessage =
  | { t: 'sdp'; attempt: number; type: 'offer' | 'answer'; sdp: string }
  | { t: 'ice'; attempt: number; candidate: string; mid: string | null; line: number | null };

export interface DirectEvents {
  signal(message: DirectMessage): void;
  open(): void;
  lost(): void;
  frame(frame: Bytes): void;
}

const RETRY_AFTER = [1_000, 4_000, 12_000, 30_000];
const GIVE_UP_AFTER = 15_000;
const WOBBLE = 5_000;
const LOW = 1024 ** 2;
const HIGH = 4 * 1024 ** 2;

export class Direct {
  #pc: RTCPeerConnection | null = null;
  #channel: RTCDataChannel | null = null;
  #attempt = 0;
  #failures = 0;
  #waiting: RTCIceCandidateInit[] = [];
  /** Our own addresses, until the description they belong to has been sent. */
  #early: DirectMessage[] | null = [];
  #timers = new Set<ReturnType<typeof setTimeout>>();
  readonly #offers: boolean;
  readonly #on: DirectEvents;

  constructor(offers: boolean, on: DirectEvents) {
    this.#offers = offers;
    this.#on = on;
  }

  get open(): boolean { return this.#channel?.readyState === 'open'; }

  /** Host only: starts, or starts over, unless there is a working connection already. */
  async start(): Promise<void> {
    if (!this.#offers || this.open || !globalThis.RTCPeerConnection) return;
    this.#attempt++;
    const pc = this.#fresh();
    this.#wire(pc, pc.createDataChannel('drop', { ordered: true }));
    this.#later(() => { if (pc === this.#pc && !this.open) this.#fail(); }, GIVE_UP_AFTER);
    await pc.setLocalDescription();
    this.#describe(pc);
  }

  async hear(message: DirectMessage): Promise<void> {
    if (!globalThis.RTCPeerConnection) return;
    if (message.t === 'sdp' && message.type === 'offer' && !this.#offers) {
      this.#attempt = message.attempt;
      const pc = this.#fresh();
      pc.ondatachannel = ({ channel }) => this.#wire(pc, channel);
      await pc.setRemoteDescription({ type: 'offer', sdp: message.sdp });
      await this.#addWaiting(pc);
      await pc.setLocalDescription();
      this.#describe(pc);
      return;
    }
    const pc = this.#pc;
    if (!pc || message.attempt !== this.#attempt) return;
    if (message.t === 'sdp') {
      if (message.type !== 'answer' || pc.signalingState !== 'have-local-offer') return;
      await pc.setRemoteDescription({ type: 'answer', sdp: message.sdp });
      await this.#addWaiting(pc);
    } else {
      const candidate = { candidate: message.candidate, sdpMid: message.mid, sdpMLineIndex: message.line };
      if (pc.remoteDescription) await pc.addIceCandidate(candidate); else this.#waiting.push(candidate);
    }
  }

  /** Waits while too much is queued up, then sends. False if the connection went away. */
  async send(frame: Bytes): Promise<boolean> {
    const channel = this.#channel;
    if (channel?.readyState !== 'open') return false;
    if (channel.bufferedAmount > HIGH) {
      await new Promise<void>((resolve) => {
        const over = ['bufferedamountlow', 'close', 'error'];
        const done = () => { for (const name of over) channel.removeEventListener(name, done); resolve(); };
        for (const name of over) channel.addEventListener(name, done);
      });
      if (channel.readyState !== 'open') return false;
    }
    try { channel.send(frame); return true; } catch { return false; }
  }

  stop(): void {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    const pc = this.#pc;
    this.#pc = null; this.#channel = null; this.#waiting = []; this.#early = [];
    pc?.close();
  }

  #later(job: () => void, after: number) {
    const timer = setTimeout(() => { this.#timers.delete(timer); job(); }, after);
    this.#timers.add(timer);
  }
  #fresh(): RTCPeerConnection {
    const wasOpen = this.open;
    this.stop();
    if (wasOpen) this.#on.lost();
    const pc = this.#pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const attempt = this.#attempt;
    pc.onicecandidate = ({ candidate: c }) => { 
      if (!c || pc !== this.#pc) return;
      const message: DirectMessage = { t: 'ice', attempt, candidate: c.candidate, mid: c.sdpMid, line: c.sdpMLineIndex };
      if (this.#early) this.#early.push(message); else this.#on.signal(message);
    };
    pc.onconnectionstatechange = () => {
      if (pc !== this.#pc) return;
      if (pc.connectionState === 'failed') this.#fail();
      // Often recovers by itself, for example when Wi-Fi hiccups.
      if (pc.connectionState === 'disconnected') this.#later(() => { if (pc === this.#pc && pc.connectionState === 'disconnected') this.#fail(); }, WOBBLE);
    };
    return pc;
  }
  #describe(pc: RTCPeerConnection) {
    const local = pc.localDescription;
    if (pc !== this.#pc || !local || (local.type !== 'offer' && local.type !== 'answer')) return;
    this.#on.signal({ t: 'sdp', attempt: this.#attempt, type: local.type, sdp: local.sdp });
    for (const message of this.#early ?? []) this.#on.signal(message);
    this.#early = null;
  }
  async #addWaiting(pc: RTCPeerConnection) { for (const c of this.#waiting.splice(0)) await pc.addIceCandidate(c); }

  #wire(pc: RTCPeerConnection, channel: RTCDataChannel) {
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW;
    const opened = () => { if (pc !== this.#pc || this.#channel === channel) return; this.#channel = channel; this.#failures = 0; this.#on.open(); };
    channel.onopen = opened;
    channel.onclose = () => { if (pc === this.#pc) this.#fail(); };
    channel.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => { if (pc === this.#pc && data instanceof ArrayBuffer) { opened(); this.#on.frame(new Uint8Array(data)); } };
    if (channel.readyState === 'open') opened();
  }
  #fail() {
    const wasOpen = this.#channel !== null;
    this.stop();
    if (wasOpen) this.#on.lost();
    const wait = RETRY_AFTER[this.#failures++];
    if (this.#offers && wait !== undefined) this.#later(() => void this.start().catch(() => this.#fail()), wait);
  }
}
