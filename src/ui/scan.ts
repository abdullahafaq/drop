// Reads the QR code on the other screen with this device's camera. Pictures from the camera are looked at here
// and thrown away: nothing is recorded or sent.
import { readTyped } from '../crypto/invite.ts';
import type { Invite } from '../crypto/invite.ts';
import { h } from './dom.ts';
import { icon } from './icons.ts';

/** Enough for a code that fills a third of the view, and quick to search on a slow phone. */
const SIZE = 720;
const EVERY = 120;

export const canScan = (): boolean => !!navigator.mediaDevices?.getUserMedia;

/** A link to a room of this very site, or null. */
export function readScanned(text: string): Invite | null {
  return URL.canParse(text) && new URL(text).origin === location.origin ? readTyped(new URL(text).hash) : null;
}

const WHY: Record<string, string> = {
  NotAllowedError: 'Drop isn\'t allowed to use the camera. Allow it in your browser\'s settings for this site, or type the code instead.',
  NotFoundError: 'This device has no camera that Drop can use. Type the code instead.',
  NotReadableError: 'Another app is using the camera. Close it and try again, or type the code instead.',
};

/** The camera's view. `found` is called once, `close` when somebody goes back. */
export function scanner(o: { found: (invite: Invite) => void; close: () => void }): HTMLElement {
  const video = h('video', { muted: true, playsInline: true, autoplay: true, aria: { label: 'What the camera sees' } });
  // Without these, iPhones open the video on its own.
  video.setAttribute('playsinline', '');
  video.setAttribute('muted', '');
  const note = h('p', { class: 'hint', role: 'status' }, 'Starting the camera');
  const view = h('div', { class: 'scan' }, video, h('span', { class: 'scan__frame', aria: { hidden: 'true' } }));
  const back = h('button', { type: 'button', class: 'button' }, icon('close'), 'Cancel');
  let camera: MediaStream | null = null;
  const state = { over: false };
  const stop = () => { state.over = true; for (const track of camera?.getTracks() ?? []) track.stop(); video.srcObject = null; };
  back.addEventListener('click', () => { stop(); o.close(); });
  const element = h('div', { class: 'stage__in' }, h('p', { class: 'stage__title' }, 'Scan the QR code'), view, note, back);

  const canvas = h('canvas', { width: SIZE, height: SIZE });
  const ink = canvas.getContext('2d', { willReadFrequently: true });
  const run = async () => {
    const { decodeQR } = await import('qr/decode.js');
    if (state.over) return;
    camera = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 1280 } } });
    // Somebody went back while the browser was asking.
    if (state.over || !element.isConnected) { stop(); return; }
    video.srcObject = camera;
    await video.play().catch(() => { /* `autoplay` starts it */ });
    note.textContent = 'Point it at the code on the other screen';
    while (!state.over) {
      await new Promise((resolve) => { setTimeout(resolve, EVERY); });
      if (!element.isConnected) { stop(); return; }
      const side = Math.min(video.videoWidth, video.videoHeight);
      if (!side || !ink || document.hidden) continue;
      // The same square that's on the page.
      ink.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, SIZE, SIZE);
      let text: string;
      try { text = decodeQR(ink.getImageData(0, 0, SIZE, SIZE)); } catch { continue; } // none in this picture
      const invite = readScanned(text);
      if (invite) { stop(); o.found(invite); return; }
      note.textContent = 'That QR code isn\'t from Drop';
    }
  };
  run().catch((error: unknown) => {
    stop();
    view.hidden = true;
    note.textContent = WHY[error instanceof DOMException ? error.name : ''] ?? 'The camera couldn\'t be started. Type the code instead.';
    if (!(error instanceof DOMException)) console.error(error);
  });
  return element;
}
