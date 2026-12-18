/**
 * WalletConnect v2 helpers that do not depend on the WalletConnect SDK (pure, unit-tested):
 *  - `parseWcUri`: strict check of a pairing link (wc:<topic>@2?relay-protocol=irn&symKey=<hex>…) before anything
 *    touches the relay;
 *  - `buildNamespaces`: what Omega approves for a session proposal (eip155 only, chains the built-in wallet signs for,
 *    exactly one account);
 *  - `peerView`: the app's self-reported name and URL, cut to safe lengths. The URL is a CLAIM made by the app, not
 *    something the browser checked; the UI says so and shows the WalletConnect Verify result next to it.
 */

export const WC_SIGN_METHODS = ['eth_sendTransaction', 'personal_sign', 'eth_signTypedData_v4'] as const;
/** Answered by the worker without a prompt (no key involved). */
export const WC_READ_METHODS = ['eth_accounts', 'eth_requestAccounts', 'eth_chainId', 'net_version', 'wallet_switchEthereumChain'] as const;
export const WC_EVENTS = ['chainChanged', 'accountsChanged'] as const;
export type WcSignMethod = (typeof WC_SIGN_METHODS)[number];

export type WcUri = { topic: string; symKey: string; relayProtocol: string; expiryTimestamp?: number; methods?: string };

/** Validates a WalletConnect v2 pairing URI. Throws with a plain-language message. */
export function parseWcUri(input: string): WcUri {
  const s = input.trim();
  if (!s) throw new Error('Paste the WalletConnect link from the app (it starts with wc:).');
  if (s.length > 2048) throw new Error('This is too long to be a WalletConnect link.');
  const m = /^wc:([0-9a-f]{64})@(\d+)\?(.+)$/i.exec(s);
  if (!m) {
    if (/^wc:[^@]+@1\b/.test(s)) throw new Error('This is an old WalletConnect v1 link. Ask the app for a new one (v2).');
    throw new Error('This is not a WalletConnect link. Copy it again from the app: it starts with wc: and contains @2.');
  }
  if (m[2] !== '2') throw new Error(`WalletConnect version ${m[2]} is not supported. Ask the app for a v2 link.`);
  const q = new URLSearchParams(m[3]!);
  const symKey = q.get('symKey') ?? '';
  const relayProtocol = q.get('relay-protocol') ?? '';
  if (!/^[0-9a-f]{64}$/i.test(symKey)) throw new Error('This WalletConnect link is incomplete (no key). Copy it again from the app.');
  if (relayProtocol !== 'irn') throw new Error('This WalletConnect link uses an unknown relay. Copy it again from the app.');
  const exp = q.get('expiryTimestamp');
  const expiryTimestamp = exp && /^\d{9,11}$/.test(exp) ? Number(exp) : undefined;
  return { topic: m[1]!.toLowerCase(), symKey: symKey.toLowerCase(), relayProtocol, ...(expiryTimestamp ? { expiryTimestamp } : {}), ...(q.get('methods') ? { methods: q.get('methods')!.slice(0, 200) } : {}) };
}

/** A proposal's namespaces, loosely typed (they come from the app). */
export type ProposalNamespaces = Record<string, { chains?: unknown; methods?: unknown; events?: unknown } | undefined>;

export type NamespacePlan =
  | { ok: true; chains: number[]; namespaces: { eip155: { chains: string[]; methods: string[]; events: string[]; accounts: string[] } } }
  | { ok: false; reason: 'unsupported_namespace' | 'unsupported_chains' | 'no_common_chain'; message: string };

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 64) : []);

/** Collects `eip155:<n>` chain ids of a namespace map, including keys written as `eip155:1`. */
function chainsOf(ns: ProposalNamespaces): { eip155: number[]; other: string[] } {
  const eip155: number[] = [];
  const other: string[] = [];
  for (const [key, v] of Object.entries(ns ?? {})) {
    const fam = key.split(':')[0]!;
    const list = key.includes(':') ? [key] : strs(v?.chains);
    if (fam !== 'eip155') {
      other.push(fam);
      continue;
    }
    for (const c of list) {
      const n = /^eip155:(\d{1,10})$/.exec(c);
      if (n) eip155.push(Number(n[1]));
      else other.push(c);
    }
  }
  return { eip155: [...new Set(eip155)], other: [...new Set(other)] };
}

function methodsOf(ns: ProposalNamespaces): string[] {
  return [...new Set(Object.entries(ns ?? {}).filter(([k]) => k.startsWith('eip155')).flatMap(([, v]) => strs(v?.methods)))];
}

/**
 * Decide what to approve. Required chains must all be chains the wallet signs for (else the proposal is refused:
 * approving fewer than required is a protocol error on the app's side). Optional chains are intersected.
 * Methods: everything the app requires (requests for ones Omega does not support are answered with an error) plus the
 * optional ones Omega supports. One account, on every approved chain.
 */
export function buildNamespaces(required: ProposalNamespaces, optional: ProposalNamespaces, signChains: readonly number[], account: string, preferredChain?: number): NamespacePlan {
  const req = chainsOf(required);
  const opt = chainsOf(optional);
  if (req.other.length) return { ok: false, reason: 'unsupported_namespace', message: `The app requires networks Omega does not support (${req.other.slice(0, 3).join(', ')}).` };
  const missing = req.eip155.filter((c) => !signChains.includes(c));
  if (missing.length) return { ok: false, reason: 'unsupported_chains', message: `The app requires chain ${missing.slice(0, 3).join(', ')}, which the Omega wallet does not sign for.` };
  let chains = [...new Set([...req.eip155, ...opt.eip155.filter((c) => signChains.includes(c))])];
  if (!chains.length) {
    if (opt.eip155.length) return { ok: false, reason: 'no_common_chain', message: 'The app and Omega have no network in common.' };
    chains = [preferredChain && signChains.includes(preferredChain) ? preferredChain : signChains[0]!];
  }
  // Keep the user's current network first (apps usually start on the first approved chain).
  if (preferredChain && chains.includes(preferredChain)) chains = [preferredChain, ...chains.filter((c) => c !== preferredChain)];
  const ours = new Set<string>([...WC_SIGN_METHODS, ...WC_READ_METHODS]);
  const methods = [...new Set([...methodsOf(required), ...methodsOf(optional).filter((m) => ours.has(m)), ...WC_SIGN_METHODS])];
  return {
    ok: true,
    chains,
    namespaces: { eip155: { chains: chains.map((c) => `eip155:${c}`), methods, events: [...WC_EVENTS], accounts: chains.map((c) => `eip155:${c}:${account}`) } },
  };
}

export type PeerView = { name: string; url: string; origin: string; description: string };

/** The app's self-description, bounded. `origin` is derived from the claimed URL (https only) for display and screening. */
export function peerView(meta: { name?: unknown; url?: unknown; description?: unknown } | undefined): PeerView {
  const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '').trim().slice(0, n) : '');
  const url = clip(meta?.url, 200);
  let origin = 'walletconnect://unknown-app';
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:') origin = u.origin;
  } catch {
    /* not a URL */
  }
  return { name: clip(meta?.name, 60) || 'Unnamed app', url, origin, description: clip(meta?.description, 200) };
}

export type WcVerify = 'valid' | 'invalid' | 'unknown' | 'scam';
/** WalletConnect Verify context → one word. Anything missing or odd is `unknown` (never `valid` by default). */
export function verifyWord(ctx: unknown): WcVerify {
  const v = (ctx as { verified?: { validation?: unknown; isScam?: unknown } } | undefined)?.verified;
  if (v?.isScam === true) return 'scam';
  if (v?.validation === 'VALID') return 'valid';
  if (v?.validation === 'INVALID') return 'invalid';
  return 'unknown';
}

export function eip155Chain(s: unknown): number | null {
  const m = typeof s === 'string' ? /^eip155:(\d{1,10})$/.exec(s) : null;
  return m ? Number(m[1]) : null;
}

/** `eip155:<chain>:<address>` → address (lower-case compare done by callers). */
export function accountsOfSession(accounts: unknown): { chains: number[]; addresses: string[] } {
  const chains = new Set<number>();
  const addresses = new Map<string, string>();
  for (const a of strs(accounts)) {
    const m = /^eip155:(\d{1,10}):(0x[0-9a-fA-F]{40})$/.exec(a);
    if (!m) continue;
    chains.add(Number(m[1]));
    addresses.set(m[2]!.toLowerCase(), m[2]!);
  }
  return { chains: [...chains], addresses: [...addresses.values()] };
}
