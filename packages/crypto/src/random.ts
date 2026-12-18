/**
 * CSPRNG wrappers. Uses `globalThis.crypto.getRandomValues` only (Web Crypto: browsers, MV3 service workers,
 * Node ≥ 19, React Native with a getRandomValues polyfill backed by the OS CSPRNG such as
 * expo-crypto/react-native-get-random-values). There is NO fallback to Math.random: if no CSPRNG is
 * available, these functions throw.
 */

export class NoSecureRandomError extends Error {
  constructor() {
    super('no cryptographically secure random source (crypto.getRandomValues) is available');
    this.name = 'NoSecureRandomError';
  }
}

export function hasSecureRandom(): boolean {
  return typeof globalThis.crypto?.getRandomValues === 'function';
}

/** n random bytes. getRandomValues is limited to 65,536 bytes per call, so we chunk. */
export function randomBytes(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0) throw new RangeError('n must be a non-negative integer');
  if (!hasSecureRandom()) throw new NoSecureRandomError();
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65_536) globalThis.crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65_536)));
  return out;
}

export function randomHex(n: number): `0x${string}` {
  return `0x${Array.from(randomBytes(n), (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** Uniform bigint in [0, max) via rejection sampling. */
export function randomBelow(max: bigint): bigint {
  if (max <= 0n) throw new RangeError('max must be positive');
  const bits = max.toString(2).length;
  const bytes = Math.ceil(bits / 8);
  const mask = (1n << BigInt(bits)) - 1n;
  for (;;) {
    let v = 0n;
    for (const b of randomBytes(bytes)) v = (v << 8n) | BigInt(b);
    v &= mask;
    if (v < max) return v;
  }
}

/** Best-effort zeroization of sensitive buffers (JS cannot guarantee no copies exist). */
export function wipe(...bufs: (Uint8Array | undefined)[]): void {
  for (const b of bufs) b?.fill(0);
}

/** Constant-time equality for equal-length byte arrays (length difference returns false immediately). */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return d === 0;
}
