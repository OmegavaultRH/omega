/**
 * Fetch helpers. Every result is either real data from a local service or an explicit
 * `unreachable`/`error` state carrying the URL tried. No sample or fallback data exists here.
 */
export const MONITOR_URL: string = (import.meta.env.VITE_OPS_MONITOR_URL as string | undefined) ?? 'http://127.0.0.1:3501';
export const API_URL: string = (import.meta.env.VITE_OPS_API_URL as string | undefined) ?? 'http://127.0.0.1:3500';

export type Remote<T> =
  | { state: 'loading'; url: string }
  | { state: 'ok'; url: string; data: T; fetchedAt: string }
  | { state: 'unreachable'; url: string; message: string }
  | { state: 'error'; url: string; status: number; message: string };

export async function getJson<T>(base: string, path: string, timeoutMs = 8000): Promise<Remote<T>> {
  const url = base.replace(/\/$/, '') + path;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: ctrl.signal, credentials: 'omit', cache: 'no-store' });
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) return { state: 'error', url, status: res.status, message: errorMessage(body) ?? `HTTP ${res.status}` };
    return { state: 'ok', url, data: body as T, fetchedAt: new Date().toISOString() };
  } catch (e) {
    return { state: 'unreachable', url, message: (e as Error).name === 'AbortError' ? 'timed out' : (e as Error).message };
  } finally {
    clearTimeout(t);
  }
}

export async function putIncidents(items: unknown, passphrase: string): Promise<Remote<unknown>> {
  const url = MONITOR_URL.replace(/\/$/, '') + '/ops/incidents';
  try {
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-ops-passphrase': passphrase },
      body: JSON.stringify({ items }),
      credentials: 'omit',
    });
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) return { state: 'error', url, status: res.status, message: errorMessage(body) ?? `HTTP ${res.status}` };
    return { state: 'ok', url, data: body, fetchedAt: new Date().toISOString() };
  } catch (e) {
    return { state: 'unreachable', url, message: (e as Error).message };
  }
}

function errorMessage(body: unknown): string | undefined {
  if (body && typeof body === 'object' && 'error' in body) {
    const e = (body as { error: unknown }).error;
    if (typeof e === 'string') return e;
    if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
  }
  return undefined;
}
