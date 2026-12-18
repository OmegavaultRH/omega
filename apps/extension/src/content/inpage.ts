/**
 * MAIN-world script for granted origins. Announces ONE EIP-6963 provider:
 *  - no Omega wallet on this browser → "Omega (review only)" (unchanged): holds no accounts, every standard wallet
 *    method returns 4200, and `omega_reviewTransaction` opens a consented review in an extension window.
 *  - an Omega wallet exists → "Omega" (rdns tech.omegavault.wallet): an EIP-1193 provider. Every signing request
 *    (eth_sendTransaction, personal_sign, eth_signTypedData_v4) and every first connection opens an approval window in
 *    the extension; the page gets a result only after the user approved there. `omega_reviewTransaction` still works.
 * It does NOT set or wrap window.ethereum and does not interfere with other wallets. It holds no keys: everything goes
 * through content.js to the extension, which takes the origin from the browser, never from this script.
 */
import { CONTENT_SOURCE, INPAGE_SOURCE, type ContentReply } from './protocol.ts';

const REVIEW_NAME = 'Omega (review only)';
const REVIEW_RDNS = 'local.omega.review-only';
const WALLET_NAME = 'Omega';
const WALLET_RDNS = 'tech.omegavault.wallet';
const ICON =
  'data:image/svg+xml;base64,' +
  btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="#121313"/><path d="M6.5 40.5h8.9v-4.2a15 15 0 1 1 17.2 0v4.2h8.9" fill="none" stroke="#E9E6DE" stroke-width="2.4"/></svg>');

(() => {
  if (window.top !== window) return;
  const w = window as unknown as { __omegaReviewOnly?: boolean };
  if (w.__omegaReviewOnly) return;
  Object.defineProperty(w, '__omegaReviewOnly', { value: true });

  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  const pending = new Map<string, { resolve: (v: ContentReply) => void }>();
  window.addEventListener('message', (ev: MessageEvent) => {
    if (ev.source !== window || ev.origin !== location.origin) return;
    const d = ev.data as ContentReply | null;
    if (!d || d.source !== CONTENT_SOURCE || typeof d.id !== 'string') return;
    const p = pending.get(d.id);
    if (!p) return;
    pending.delete(d.id);
    p.resolve(d);
  });

  /** Send to content.js; resolves with its reply, or null after `timeoutMs`. */
  const ask = (msg: Record<string, unknown>, timeoutMs: number) =>
    new Promise<ContentReply | null>((resolve) => {
      const id = newId();
      pending.set(id, { resolve });
      window.postMessage({ source: INPAGE_SOURCE, v: 1, id, ...msg }, location.origin);
      setTimeout(() => {
        if (pending.delete(id)) resolve(null);
      }, timeoutMs);
    });

  const rpcError = (code: number, message: string, data?: unknown) => Object.assign(new Error(message), { code, ...(data !== undefined ? { data } : {}) });

  const review = async (params: unknown) => {
    const tx = Array.isArray(params) ? params[0] : undefined;
    const r = await ask({ method: 'omega_reviewTransaction', tx }, 15_000);
    if (!r) throw rpcError(4900, 'Omega did not answer');
    if (r.ok) return r.data;
    throw rpcError(4001, r.error?.message ?? 'error', r.error);
  };

  // ---- review-only provider (no wallet)
  const reviewOnly = Object.freeze({
    isOmegaReviewOnly: true,
    async request(args: { method: string; params?: unknown[] }) {
      if (!args || typeof args.method !== 'string') throw rpcError(-32600, 'invalid request');
      if (args.method === 'omega_reviewTransaction') return review(args.params);
      throw rpcError(4200, `${REVIEW_NAME} cannot ${args.method}: it holds no accounts and never signs. Use your wallet to sign.`);
    },
    on() {
      return reviewOnly;
    },
    removeListener() {
      return reviewOnly;
    },
  });

  // ---- wallet provider
  const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
  const emit = (event: string, value: unknown) => {
    for (const f of listeners.get(event) ?? []) {
      try {
        f(value);
      } catch {
        /* a page listener threw; ignore */
      }
    }
  };
  let lastAccounts: string | null = null;
  let lastChain: string | null = null;
  const call = async (method: string, params?: unknown[]) => {
    // Approval windows may stay open for up to 10 minutes; content.js enforces the deadline.
    const r = await ask({ method: 'omega_rpc', rpc: { method, ...(params !== undefined ? { params } : {}) } }, 12 * 60_000);
    if (!r) throw rpcError(4900, 'Omega did not answer');
    if (!r.ok) throw rpcError(4900, r.error?.message ?? 'Omega is not reachable');
    const d = r.data as { result?: unknown; rpcError?: { code?: unknown; message?: unknown } };
    if (d && d.rpcError) throw rpcError(typeof d.rpcError.code === 'number' ? d.rpcError.code : -32603, String(d.rpcError.message ?? 'error'));
    return d?.result;
  };
  const wallet = Object.freeze({
    isOmega: true,
    async request(args: { method: string; params?: unknown[] | Record<string, unknown> }) {
      if (!args || typeof args.method !== 'string') throw rpcError(-32600, 'invalid request');
      if (args.params !== undefined && !Array.isArray(args.params)) throw rpcError(-32602, 'params must be an array');
      if (args.method === 'omega_reviewTransaction') return review(args.params);
      const result = await call(args.method, args.params as unknown[] | undefined);
      if (args.method === 'eth_accounts' || args.method === 'eth_requestAccounts') {
        const k = JSON.stringify(result);
        if (lastAccounts !== null && k !== lastAccounts) emit('accountsChanged', result);
        if (lastAccounts === null && args.method === 'eth_requestAccounts') emit('accountsChanged', result);
        lastAccounts = k;
      }
      if (args.method === 'eth_chainId') lastChain = String(result);
      if (args.method === 'wallet_switchEthereumChain') {
        const c = await call('eth_chainId').catch(() => null);
        if (c && c !== lastChain) {
          lastChain = String(c);
          emit('chainChanged', c);
        }
      }
      return result;
    },
    on(event: string, fn: (...a: unknown[]) => void) {
      if (typeof fn === 'function') {
        let s = listeners.get(event);
        if (!s) listeners.set(event, (s = new Set()));
        s.add(fn);
      }
      return wallet;
    },
    removeListener(event: string, fn: (...a: unknown[]) => void) {
      listeners.get(event)?.delete(fn);
      return wallet;
    },
  });

  // Decide which provider to announce. Until the extension answers (or 1.5 s pass) nothing is announced; without an
  // answer the page gets the review-only provider, which behaves exactly as before the wallet existed.
  let detail: { info: Readonly<Record<string, string>>; provider: unknown } | null = null;
  const announce = () => {
    if (detail) window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }));
  };
  window.addEventListener('eip6963:requestProvider', announce);
  void ask({ method: 'omega_hello' }, 1500).then((r) => {
    const hasWallet = !!(r && r.ok && (r.data as { wallet?: unknown } | undefined)?.wallet === true);
    detail = Object.freeze(
      hasWallet
        ? { info: Object.freeze({ uuid: crypto.randomUUID(), name: WALLET_NAME, icon: ICON, rdns: WALLET_RDNS }), provider: wallet }
        : { info: Object.freeze({ uuid: crypto.randomUUID(), name: REVIEW_NAME, icon: ICON, rdns: REVIEW_RDNS }), provider: reviewOnly },
    );
    announce();
  });
})();
