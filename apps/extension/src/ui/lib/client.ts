/**
 * Typed client for extension pages. Request ids are random per call; callers that might re-send the same action
 * (e.g. after the popup re-opens) pass a stable `id` so the worker's ledger answers instead of re-running it.
 */
import type { ErrorCode, InternalType, PayloadOf } from '../../shared/messages.ts';

export class ClientError extends Error {
  constructor(readonly code: ErrorCode | 'unreachable', message: string) {
    super(message);
  }
}

export function newId(prefix = 'ui'): string {
  return `${prefix}_${Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export async function send<T = any>(type: InternalType, payload: PayloadOf<typeof type> | Record<string, unknown> = {}, id = newId()): Promise<T> {
  let res: { ok: boolean; data?: T; error?: { code: ErrorCode; message: string } } | undefined;
  try {
    res = await chrome.runtime.sendMessage({ v: 1, id, type, payload });
  } catch (e) {
    throw new ClientError('unreachable', 'The Omega background worker is not reachable. Reopen the popup.');
  }
  if (!res) throw new ClientError('unreachable', 'No answer from the background worker.');
  if (!res.ok) throw new ClientError(res.error?.code ?? 'internal', res.error?.message ?? 'error');
  return res.data as T;
}

export function onStorageChange(fn: () => void): () => void {
  const l = () => fn();
  chrome.storage.onChanged.addListener(l);
  return () => chrome.storage.onChanged.removeListener(l);
}

export function extUrl(path: string): string {
  return chrome.runtime.getURL(path);
}
