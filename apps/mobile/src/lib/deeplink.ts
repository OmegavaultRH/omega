/**
 * Deep link parser (pure). Accepts ONLY:
 *   omega://<route>[/<id>][?<allowlisted params>]                (custom scheme, allowlisted)
 *   https://<verified host>/app/<route>[...]                      (universal/app links; host list is set when the
 *                                                                  associated-domain files are served)
 * Routes:
 *   open/<tab>               tab ∈ core|swap|move|privacy|more|security|activity|settings|wallet (explore, profile: legacy)
 *   activity/<jobId>         jobId = [A-Za-z0-9_-]{8,64}
 *   pair?o=<omega-pair:v1…>  pairing OFFER only (public data, key-lifecycle §5.1); parsed again by @omega/crypto
 *   watch?address=0x…&chain=4663   pre-fills watch mode; the user must still confirm on screen
 *   callback/wallet?state=…&result=approved|rejected[&account=0x…&chain=…]   wallet redirect; bound to a single-use
 *                                                                  state nonce issued by this app (see StateRegistry)
 * Everything else is rejected: other schemes/hosts, userinfo, ports, fragments, unknown params, duplicate params,
 * redirect-style params, oversize links and anything that looks like secret material. Links never carry secrets.
 */
import { LINK_FORBIDDEN_CHARS } from './chars';

export const DEEP_LINK_SCHEME = 'omega';
/** Hosts with verified associated-domain / assetlinks files. Empty until those files are served. */
export const VERIFIED_LINK_HOSTS: readonly string[] = [];
export const MAX_LINK_LENGTH = 2048;
export const TABS = ['core', 'swap', 'move', 'privacy', 'more', 'explore', 'security', 'activity', 'profile', 'settings', 'wallet'] as const;
export type Tab = (typeof TABS)[number];

export type DeepLink =
  | { kind: 'open'; tab: Tab }
  | { kind: 'activity'; jobId: string }
  | { kind: 'pair'; offer: string }
  | { kind: 'watch'; address: string; chainId: number }
  | { kind: 'wallet_callback'; state: string; result: 'approved' | 'rejected'; account?: string; chainId?: number };

export type DeepLinkError =
  | 'too_long'
  | 'malformed'
  | 'scheme'
  | 'host'
  | 'userinfo'
  | 'port'
  | 'fragment'
  | 'route'
  | 'param'
  | 'duplicate_param'
  | 'redirect_param'
  | 'secret_material';

export type ParseResult = { ok: true; link: DeepLink } | { ok: false; error: DeepLinkError };

const ROUTE_PARAMS: Record<string, readonly string[]> = {
  open: [],
  activity: [],
  pair: ['o'],
  watch: ['address', 'chain'],
  'callback/wallet': ['state', 'result', 'account', 'chain'],
};
const REDIRECT_PARAM = /^(redirect|redirect_uri|redirecturl|url|uri|next|return|returnto|return_to|continue|callback|goto|dest|destination|target)$/i;

/** Heuristics for secret material that must never travel in a link. */
export function looksSecret(s: string): boolean {
  const t = s.toLowerCase();
  if (/(^|[^0-9a-f])(0x)?[0-9a-f]{64}([^0-9a-f]|$)/.test(t) && !/omega-pair:v1\?/.test(t)) return true; // 32-byte hex (private key)
  if (/[0-9a-f]{128,}/.test(t)) return true; // long key/signature material
  if (/\b(?:[a-z]{3,8}[\s+,]+){11,23}[a-z]{3,8}\b/.test(t)) return true; // 12–24 word phrase
  if (/(seed|mnemonic|private|secret|passphrase|password|privkey)/.test(t)) return true;
  if (/^omgk|[a-z0-9_-]{200,}/i.test(s)) return true; // key container / long base64 blobs
  return false;
}

function decode(v: string): string | null {
  try {
    return decodeURIComponent(v.replace(/\+/g, '%20'));
  } catch {
    return null;
  }
}

export function parseDeepLink(raw: string, opts: { verifiedHosts?: readonly string[] } = {}): ParseResult {
  if (typeof raw !== 'string') return { ok: false, error: 'malformed' };
  if (raw.length > MAX_LINK_LENGTH) return { ok: false, error: 'too_long' };
  if (LINK_FORBIDDEN_CHARS.test(raw)) return { ok: false, error: 'malformed' };
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(raw);
  if (!m) return { ok: false, error: 'malformed' };
  const scheme = m[1]!.toLowerCase();
  const authority = m[2]!;
  let path = m[3] ?? '';
  const query = m[4] ? m[4].slice(1) : '';
  if (m[5] !== undefined) return { ok: false, error: 'fragment' };
  if (authority.includes('@')) return { ok: false, error: 'userinfo' };
  if (/%/.test(authority) || /\\/.test(raw)) return { ok: false, error: 'malformed' };
  let route: string;
  if (scheme === DEEP_LINK_SCHEME) {
    if (authority.includes(':')) return { ok: false, error: 'port' };
    route = `${authority.toLowerCase()}${path}`;
  } else if (scheme === 'https') {
    const hosts = (opts.verifiedHosts ?? VERIFIED_LINK_HOSTS).map((h) => h.toLowerCase());
    if (authority.includes(':')) return { ok: false, error: 'port' };
    const host = authority.toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(host) || !hosts.includes(host)) return { ok: false, error: 'host' };
    if (!path.startsWith('/app/')) return { ok: false, error: 'route' };
    route = path.slice('/app/'.length);
  } else {
    return { ok: false, error: 'scheme' };
  }
  if (/\/\/|\/\.\.?(\/|$)|%2f|%5c/i.test(route) || route.endsWith('/')) return { ok: false, error: 'route' };

  const params = new Map<string, string>();
  if (query) {
    for (const part of query.split('&')) {
      const eq = part.indexOf('=');
      if (eq <= 0) return { ok: false, error: 'param' };
      const k = decode(part.slice(0, eq));
      const v = decode(part.slice(eq + 1));
      if (k === null || v === null) return { ok: false, error: 'malformed' };
      if (REDIRECT_PARAM.test(k)) return { ok: false, error: 'redirect_param' };
      if (params.has(k)) return { ok: false, error: 'duplicate_param' };
      params.set(k, v);
    }
  }
  if (looksSecret(decode(query) ?? query) || looksSecret(route)) return { ok: false, error: 'secret_material' };

  const segs = route.split('/');
  const base = segs[0] === 'callback' ? segs.slice(0, 2).join('/') : segs[0]!;
  const allowed = ROUTE_PARAMS[base];
  if (!allowed) return { ok: false, error: 'route' };
  for (const k of params.keys()) if (!allowed.includes(k)) return { ok: false, error: 'param' };
  const rest = base === 'callback/wallet' ? segs.slice(2) : segs.slice(1);

  switch (base) {
    case 'open': {
      const tab = rest[0];
      if (rest.length !== 1 || !(TABS as readonly string[]).includes(tab ?? '')) return { ok: false, error: 'route' };
      return { ok: true, link: { kind: 'open', tab: tab as Tab } };
    }
    case 'activity': {
      if (rest.length !== 1 || !/^[A-Za-z0-9_-]{8,64}$/.test(rest[0]!)) return { ok: false, error: 'route' };
      return { ok: true, link: { kind: 'activity', jobId: rest[0]! } };
    }
    case 'pair': {
      const o = params.get('o');
      if (rest.length || !o || !/^omega-pair:v1\?[a-z0-9=&x]+$/.test(o)) return { ok: false, error: 'param' };
      return { ok: true, link: { kind: 'pair', offer: o } };
    }
    case 'watch': {
      const a = params.get('address');
      const c = params.get('chain') ?? '4663';
      if (rest.length || !a || !/^0x[0-9a-fA-F]{40}$/.test(a) || !/^[1-9]\d{0,9}$/.test(c)) return { ok: false, error: 'param' };
      return { ok: true, link: { kind: 'watch', address: a, chainId: Number(c) } };
    }
    case 'callback/wallet': {
      const state = params.get('state');
      const result = params.get('result');
      const account = params.get('account');
      const chain = params.get('chain');
      if (rest.length || !state || !/^[0-9a-f]{32}$/.test(state) || (result !== 'approved' && result !== 'rejected')) return { ok: false, error: 'param' };
      if (account !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(account)) return { ok: false, error: 'param' };
      if (chain !== undefined && !/^[1-9]\d{0,9}$/.test(chain)) return { ok: false, error: 'param' };
      return { ok: true, link: { kind: 'wallet_callback', state, result, ...(account ? { account } : {}), ...(chain ? { chainId: Number(chain) } : {}) } };
    }
  }
  return { ok: false, error: 'route' };
}

/**
 * Single-use state nonces binding an outgoing wallet request (intent + expected chain/account) to its redirect.
 * A callback is accepted once, before expiry, and only if chain/account match what was bound.
 */
export interface PendingState {
  state: string;
  intent: 'connect' | 'sign';
  chainId: number;
  account?: string;
  expiresAt: number;
}

export type ConsumeResult =
  | { ok: true; pending: PendingState }
  | { ok: false; error: 'unknown_state' | 'used_state' | 'expired' | 'chain_mismatch' | 'account_mismatch' };

export class StateRegistry {
  private pending = new Map<string, PendingState>();
  private used = new Map<string, number>();
  constructor(private readonly random: (n: number) => Uint8Array, private readonly ttlMs = 10 * 60_000) {}
  issue(input: Omit<PendingState, 'state' | 'expiresAt'>, now: number): PendingState {
    const state = Array.from(this.random(16), (b) => b.toString(16).padStart(2, '0')).join('');
    const p: PendingState = { ...input, state, expiresAt: now + this.ttlMs };
    this.pending.set(state, p);
    return p;
  }
  consume(link: Extract<DeepLink, { kind: 'wallet_callback' }>, now: number): ConsumeResult {
    for (const [k, until] of this.used) if (until < now) this.used.delete(k);
    if (this.used.has(link.state)) return { ok: false, error: 'used_state' };
    const p = this.pending.get(link.state);
    if (!p) return { ok: false, error: 'unknown_state' };
    this.pending.delete(link.state);
    this.used.set(link.state, p.expiresAt + 3_600_000);
    if (now > p.expiresAt) return { ok: false, error: 'expired' };
    if (link.chainId !== undefined && link.chainId !== p.chainId) return { ok: false, error: 'chain_mismatch' };
    if (p.account && link.account && p.account.toLowerCase() !== link.account.toLowerCase()) return { ok: false, error: 'account_mismatch' };
    return { ok: true, pending: p };
  }
}

export const DEEP_LINK_ERROR_TEXT: Record<DeepLinkError, string> = {
  too_long: 'Link is too long.',
  malformed: 'This link is broken.',
  scheme: 'Only omega:// links are accepted.',
  host: 'This web address is not a verified OMEGA link.',
  userinfo: 'This link is disguised to look like another site.',
  port: 'This link has an unusual part (a port) we do not allow.',
  fragment: 'This link has an unusual part (a #fragment) we do not allow.',
  route: 'Unknown destination.',
  param: 'Link has unexpected or invalid parameters.',
  duplicate_param: 'Link repeats a parameter.',
  redirect_param: 'Links that redirect elsewhere are not accepted.',
  secret_material: 'Link appears to contain secret material. OMEGA never sends keys, phrases or passphrases in links. Do not share it.',
};
