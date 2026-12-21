let lock: Promise<WakeLockSentinel | null> | null = null;

/** Keeps the screen on during a transfer, because a sleeping phone drops its connection. */
export function stayAwake(on: boolean): void {
  if (on && !lock && navigator.wakeLock && document.visibilityState === 'visible') {
    lock = navigator.wakeLock.request('screen').catch(() => null);
    void lock.then((held) => held?.addEventListener('release', () => { lock = null; }));
  } else if (!on && lock) {
    void lock.then((held) => held?.release());
    lock = null;
  }
}
