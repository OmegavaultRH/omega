/**
 * ISOLATED-world content script. Registered at runtime only for origins the user granted, top frame only.
 * It relays three things and reads nothing else from the page (no DOM scraping, no clipboard, no form fields):
 *  - `omega_reviewTransaction` → dapp.review (review only, unchanged);
 *  - `omega_hello` → dapp.hello (does an Omega wallet exist, so the page script knows which provider to announce);
 *  - `omega_rpc` → dapp.rpc, then dapp.poll until the user decided in the extension's approval window.
 * The background takes the origin from the browser's sender data, never from these messages, and answers a poll only
 * to the origin + tab that created the request. If the worker restarts, polling resumes; if the request is gone or
 * expired, the page gets an error (fail closed). Nothing is ever signed here.
 */
import { CONTENT_SOURCE, INPAGE_SOURCE, type ContentReply } from './protocol.ts';

type Res = { ok: boolean; data?: unknown; error?: { code: string; message: string } } | undefined;
const ID = /^[A-Za-z0-9_-]{8,64}$/;
/** A little longer than the background's 10-minute request lifetime. */
const RPC_DEADLINE_MS = 11 * 60_000;

function send(msg: unknown): Promise<NonNullable<Res> | 'unreachable'> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res: Res) => resolve(chrome.runtime.lastError || !res ? 'unreachable' : res));
    } catch {
      resolve('unreachable');
    }
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rpc(id: string, call: { method?: unknown; params?: unknown }): Promise<Omit<ContentReply, 'source' | 'v' | 'id'>> {
  const first = await send({ v: 1, id, type: 'dapp.rpc', payload: { method: call.method, ...(call.params !== undefined ? { params: call.params } : {}) } });
  if (first === 'unreachable') return { ok: true, data: { rpcError: { code: 4900, message: 'Omega is not reachable; reload the page' } } };
  if (!first.ok) return { ok: true, data: { rpcError: { code: first.error?.code === 'rate_limited' ? -32005 : first.error?.code === 'invalid_payload' ? -32602 : -32603, message: first.error?.message ?? 'error' } } };
  const d = first.data as { pending?: string } | undefined;
  if (!d || typeof d.pending !== 'string' || !ID.test(d.pending)) return { ok: true, data: first.data };
  const requestId = d.pending;
  const deadline = Date.now() + RPC_DEADLINE_MS;
  let n = 0;
  let misses = 0;
  while (Date.now() < deadline) {
    const t0 = Date.now();
    const r = await send({ v: 1, id: `${id.slice(0, 48)}p${(++n).toString(36)}`, type: 'dapp.poll', payload: { requestId } });
    if (r === 'unreachable') {
      // Worker restarting: the request lives in storage.session, so try again a few times, then fail closed.
      if (++misses > 10) break;
      await sleep(1000);
      continue;
    }
    misses = 0;
    if (!r.ok) {
      if (r.error?.code === 'rate_limited') {
        await sleep(2000);
        continue;
      }
      return { ok: true, data: { rpcError: { code: 4001, message: 'The request is no longer pending in Omega' } } };
    }
    const p = r.data as { status?: string; result?: unknown; rpcError?: unknown };
    if (p?.status === 'done') return { ok: true, data: 'rpcError' in p ? { rpcError: p.rpcError } : { result: p.result } };
    if (Date.now() - t0 < 500) await sleep(1000);
  }
  return { ok: true, data: { rpcError: { code: 4900, message: 'Omega did not answer in time' } } };
}

if (window.top === window) {
  window.addEventListener('message', (ev: MessageEvent) => {
    if (ev.source !== window || ev.origin !== location.origin) return;
    const d = ev.data as { source?: unknown; v?: unknown; id?: unknown; method?: unknown; tx?: unknown; rpc?: { method?: unknown; params?: unknown } } | null;
    if (!d || d.source !== INPAGE_SOURCE || d.v !== 1 || typeof d.id !== 'string' || !ID.test(d.id)) return;
    const id = d.id;
    const reply = (r: Omit<ContentReply, 'source' | 'v' | 'id'>) => window.postMessage({ source: CONTENT_SOURCE, v: 1, id, ...r } satisfies ContentReply, location.origin);
    if (d.method === 'omega_reviewTransaction') {
      void send({ v: 1, id, type: 'dapp.review', payload: { tx: d.tx } }).then((res) => {
        if (res === 'unreachable') return reply({ ok: false, error: { code: 'unavailable', message: 'Omega is not reachable' } });
        reply(res.ok ? { ok: true, data: res.data } : { ok: false, error: res.error ?? { code: 'internal', message: 'error' } });
      });
    } else if (d.method === 'omega_hello') {
      void send({ v: 1, id, type: 'dapp.hello', payload: {} }).then((res) => reply(res !== 'unreachable' && res.ok ? { ok: true, data: res.data } : { ok: false, error: { code: 'unavailable', message: 'Omega is not reachable' } }));
    } else if (d.method === 'omega_rpc' && d.rpc && typeof d.rpc === 'object') {
      void rpc(id, d.rpc).then(reply);
    }
  });
}
