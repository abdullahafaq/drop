/** Two soft drops, made here rather than loaded, for people who are in another tab. */
export function chime(): void {
  try { play(); } catch { /* no sound here, and nothing depends on it */ }
}
function play() {
  const audio = new AudioContext();
  for (const [at, pitch] of [[0, 620], [0.14, 930]] as const) {
    const start = audio.currentTime + 0.05 + at;
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.frequency.setValueAtTime(pitch, start);
    tone.frequency.exponentialRampToValueAtTime(pitch * 1.5, start + 0.09);
    volume.gain.setValueAtTime(0.0001, start);
    volume.gain.exponentialRampToValueAtTime(0.12, start + 0.015);
    volume.gain.exponentialRampToValueAtTime(0.0001, start + 0.3);
    tone.connect(volume).connect(audio.destination);
    tone.start(start);
    tone.stop(start + 0.32);
  }
  setTimeout(() => void audio.close(), 1_000);
}
