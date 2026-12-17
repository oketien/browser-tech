/**
 * Short notification tones, synthesized so the app ships no audio files.
 */
export type SoundKind = "success" | "error" | "notify";

let ctx: AudioContext | null = null;

const NOTES: Record<SoundKind, [number, number][]> = {
  // [frequency Hz, start offset s]
  success: [
    [660, 0],
    [880, 0.09],
  ],
  error: [
    [330, 0],
    [247, 0.12],
  ],
  notify: [[740, 0]],
};

export function playSound(kind: SoundKind, volume: number): void {
  if (volume <= 0) return;
  try {
    ctx ??= new AudioContext();
    const now = ctx.currentTime;
    for (const [freq, offset] of NOTES[kind]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = kind === "error" ? "triangle" : "sine";
      osc.frequency.value = freq;
      const start = now + offset;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.25 * volume, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.25);
    }
  } catch {
    // No audio device: stay silent.
  }
}
