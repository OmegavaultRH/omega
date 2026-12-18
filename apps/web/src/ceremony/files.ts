/** Download / hash / save helpers for the ceremony page (browser only). */
import { toHex } from './protocol.ts';

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)));
}

/** fetch() with a byte counter. Refuses bodies larger than `max` (a hostile host cannot fill the tab's memory). */
export async function fetchBytes(url: URL, onBytes: (n: number) => void, max: number, signal?: AbortSignal): Promise<Uint8Array> {
  const res = await fetch(url, { credentials: 'omit', cache: 'no-store', ...(signal ? { signal } : {}) });
  if (!res.ok) throw new Error(`${url.pathname.split('/').pop()}: HTTP ${res.status}`);
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const parts: Uint8Array[] = [];
  let n = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel();
      throw new Error(`${url.pathname.split('/').pop()} is larger than expected`);
    }
    parts.push(value);
    onBytes(n);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function saveBytes(bytes: Uint8Array | string, name: string, type = 'application/octet-stream'): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export const fmtMB = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
export const fmtSec = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
