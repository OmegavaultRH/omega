/**
 * Sound policy: off by default, never necessary, never indicates success without confirmation. One sound exists:
 * a short printer "tick", synthesized with WebAudio (no audio files), played ONLY when the caller passes
 * `confirmedFinal: true` for an operation that is final on chain.
 */

let ctx: AudioContext | null = null;

export interface TickOptions {
  /** Must be true: the caller asserts the operation is final on chain. */
  confirmedFinal: boolean;
  /** The user's sound preference (off by default). */
  enabled: boolean;
  /** 0..1, default 0.18. */
  volume?: number;
}

/** Returns true if a tick was scheduled. */
export function playFinalityTick(opts: TickOptions): boolean {
  if (!opts.enabled || opts.confirmedFinal !== true) return false;
  if (typeof window === 'undefined') return false;
  const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return false;
  if (typeof document !== 'undefined' && document.hidden) return false;
  ctx ??= new AC();
  // Browsers keep audio suspended until a user gesture; never queue a late tick.
  if (ctx.state !== 'running') {
    void ctx.resume().catch(() => undefined);
    return false;
  }
  const t = ctx.currentTime;
  const vol = Math.min(1, Math.max(0, opts.volume ?? 0.18));
  // A click of filtered noise (the hammer) + a very short low thump (the platen). 60 ms total.
  const len = Math.floor(ctx.sampleRate * 0.03);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3;
  const noise = ctx.createBufferSource();
  noise.buffer = buf;
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 3200;
  bp.Q.value = 1.4;
  const g1 = ctx.createGain();
  g1.gain.setValueAtTime(vol, t);
  g1.gain.exponentialRampToValueAtTime(0.0001, t + 0.03);
  noise.connect(bp).connect(g1).connect(ctx.destination);
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(180, t);
  osc.frequency.exponentialRampToValueAtTime(90, t + 0.06);
  const g2 = ctx.createGain();
  g2.gain.setValueAtTime(vol * 0.6, t);
  g2.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);
  osc.connect(g2).connect(ctx.destination);
  noise.start(t);
  osc.start(t);
  osc.stop(t + 0.07);
  return true;
}
