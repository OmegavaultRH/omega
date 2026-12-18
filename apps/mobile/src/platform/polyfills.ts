/**
 * Runtime polyfills for React Native (Hermes). Imported FIRST from app/_layout.tsx.
 *
 * - crypto.getRandomValues: backed by expo-crypto, which calls the OS CSPRNG (iOS SecRandomCopyBytes,
 *   Android SecureRandom). @omega/crypto refuses to run without it (no Math.random fallback).
 * - TextDecoder: Hermes ships TextEncoder; TextDecoder availability varies by version, so a strict UTF-8
 *   decoder (with `fatal` support, used by pairing response parsing) is installed only if missing.
 */
import { getRandomValues } from 'expo-crypto';
import { Utf8Decoder } from '../lib/utf8';

type G = typeof globalThis & { crypto?: { getRandomValues?: unknown } };
const g = globalThis as G;

if (typeof g.crypto?.getRandomValues !== 'function') {
  const c = (g.crypto ?? {}) as unknown as Record<string, unknown>;
  c.getRandomValues = <T extends ArrayBufferView | null>(arr: T): T => {
    if (!arr) return arr;
    if (arr.byteLength > 65_536) throw new RangeError('getRandomValues: quota exceeded');
    getRandomValues(arr as unknown as Uint8Array);
    return arr;
  };
  if (!g.crypto) Object.defineProperty(g, 'crypto', { value: c, configurable: true, writable: true });
}

if (typeof (globalThis as { TextDecoder?: unknown }).TextDecoder !== 'function') {
  (globalThis as { TextDecoder?: unknown }).TextDecoder = Utf8Decoder;
}
