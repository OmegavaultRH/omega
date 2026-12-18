/**
 * Entropy for a phase-2 contribution, mixed the same way as contracts/circuits/ceremony/contribute.mjs:
 *   master  = blake2b-512( 64 CSPRNG bytes || keyboard digest )
 *   seed_i  = blake2b-512( master || 64 fresh CSPRNG bytes || i )      one per circuit
 * snarkjs then mixes 64 more CSPRNG bytes into each seed (getRandomRng). The CSPRNG alone is enough; the
 * keystrokes are a second, independent source in case the browser's generator were weak.
 */
import { blake2b } from '@noble/hashes/blake2.js';
import { toHex } from './protocol.ts';

export const CSPRNG_BYTES = 64;

/** Hashes keys and their timing as they arrive. Keeps no text: only a running hash and a count. */
export class KeyboardMixer {
  private h = blake2b.create({ dkLen: 64 });
  private n = 0;
  private enc = new TextEncoder();
  add(key: string, t: number): void {
    this.h.update(this.enc.encode(key));
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, t);
    this.h.update(b);
    this.n++;
  }
  get count(): number {
    return this.n;
  }
  /** Digest; the mixer is spent afterwards. */
  digest(): Uint8Array {
    const d = this.h.digest();
    this.h = blake2b.create({ dkLen: 64 });
    this.n = 0;
    return d;
  }
}

export function mixMaster(csprng: Uint8Array, keyboard: Uint8Array): Uint8Array {
  if (csprng.length < 32) throw new Error('not enough CSPRNG bytes');
  return blake2b.create({ dkLen: 64 }).update(csprng).update(keyboard).digest();
}

/** Per-circuit secret as the hex string snarkjs takes as `entropy`. Caller zeroes its own buffers. */
export function circuitEntropy(master: Uint8Array, fresh: Uint8Array, index: number): string {
  const seed = blake2b.create({ dkLen: 64 }).update(master).update(fresh).update(new Uint8Array([index])).digest();
  const s = toHex(seed);
  seed.fill(0);
  return s;
}
