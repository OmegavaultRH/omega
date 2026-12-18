/** window.postMessage protocol between inpage.js (MAIN world) and content.js (ISOLATED world). */
export const INPAGE_SOURCE = 'omega-review-inpage';
export const CONTENT_SOURCE = 'omega-review-content';
export interface InpageRequest {
  source: typeof INPAGE_SOURCE;
  v: 1;
  id: string;
  /**
   * omega_reviewTransaction: review only (unchanged). omega_hello: does this browser have an Omega wallet?
   * omega_rpc: an EIP-1193 call for the "Omega" wallet provider (only announced when a wallet exists).
   */
  method: 'omega_reviewTransaction' | 'omega_hello' | 'omega_rpc';
  tx?: unknown;
  rpc?: { method: string; params?: unknown[] };
}
export interface ContentReply {
  source: typeof CONTENT_SOURCE;
  v: 1;
  id: string;
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}
