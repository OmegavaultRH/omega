/**
 * EIP-6963 multi-wallet discovery and an EIP-1193 session wrapper.
 *
 * - Discovery never silently replaces a provider: a re-announce with the same uuid but a different provider
 *   object is recorded as a conflict and ignored, and providers sharing an rdns are both kept and flagged.
 * - The session tracks chain/account and bumps an `epoch` on chainChanged, accountsChanged and disconnect.
 *   Quotes, reviews and authorizations bind to an epoch and become invalid when it changes.
 * - Nothing here signs or sends on its own. `sendTransaction` / `signTypedData` are explicit calls that require
 *   a still-valid binding; the external wallet shows its own confirmation.
 */
import { numberToHex, type Hex } from 'viem';
import { getChain, getReadableChain, toViemChain, WALLET_VIEW_CHAINS } from './chains.ts';

export interface Eip1193RequestArgs {
  method: string;
  params?: unknown[] | Record<string, unknown>;
}

export interface Eip1193Provider {
  request(args: Eip1193RequestArgs): Promise<unknown>;
  on?(event: string, listener: (...args: any[]) => void): void;
  removeListener?(event: string, listener: (...args: any[]) => void): void;
}

export interface Eip6963ProviderInfo {
  uuid: string;
  name: string;
  icon: string;
  rdns: string;
}

export interface Eip6963ProviderDetail {
  info: Eip6963ProviderInfo;
  provider: Eip1193Provider;
}

export interface DiscoveredWallet extends Eip6963ProviderDetail {
  /** Another announced wallet uses the same rdns: show both, let the user choose, warn. */
  duplicateRdns: boolean;
  announcedAt: number;
}

export interface DiscoveryConflict {
  uuid: string;
  name: string;
  reason: 'uuid_reannounced_with_different_provider' | 'invalid_info' | 'reserved_id';
  at: number;
}

export interface WalletDiscovery {
  list(): readonly DiscoveredWallet[];
  conflicts(): readonly DiscoveryConflict[];
  subscribe(cb: (wallets: readonly DiscoveredWallet[]) => void): () => void;
  /** Re-dispatch `eip6963:requestProvider`. */
  refresh(): void;
  stop(): void;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RDNS_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

export function validateProviderInfo(info: unknown): info is Eip6963ProviderInfo {
  const i = info as Partial<Eip6963ProviderInfo> | null;
  return (
    !!i &&
    typeof i.uuid === 'string' &&
    UUID_RE.test(i.uuid) &&
    typeof i.name === 'string' &&
    i.name.trim().length > 0 &&
    i.name.length <= 64 &&
    typeof i.rdns === 'string' &&
    RDNS_RE.test(i.rdns) &&
    typeof i.icon === 'string' &&
    // Spec requires a data URI; remote icons would leak a request and could be swapped.
    /^data:image\/(svg\+xml|png|jpeg|webp|gif)[;,]/i.test(i.icon)
  );
}

/**
 * Start EIP-6963 discovery on `target` (defaults to `window`). In environments without `window`
 * (React Native, service workers, Node) pass an EventTarget or receive an empty list.
 */
export interface DiscoveryOptions {
  /**
   * Ids owned by the app's own wallets (built-in, WalletConnect). An announcement that claims one of these uuids or
   * rdns is an impostor: it is dropped and recorded as a 'reserved_id' conflict, never listed.
   */
  reserved?: { uuids?: readonly string[]; rdns?: readonly string[] };
}

export function discoverWallets(target?: EventTarget, now: () => number = Date.now, opts: DiscoveryOptions = {}): WalletDiscovery {
  const t = target ?? (typeof window !== 'undefined' ? (window as unknown as EventTarget) : undefined);
  const reservedUuids = new Set((opts.reserved?.uuids ?? []).map((u) => u.toLowerCase()));
  const reservedRdns = new Set((opts.reserved?.rdns ?? []).map((r) => r.toLowerCase()));
  const byUuid = new Map<string, DiscoveredWallet>();
  const conflicts: DiscoveryConflict[] = [];
  const subs = new Set<(w: readonly DiscoveredWallet[]) => void>();

  const snapshot = (): DiscoveredWallet[] => {
    const all = [...byUuid.values()];
    const counts = new Map<string, number>();
    for (const w of all) counts.set(w.info.rdns, (counts.get(w.info.rdns) ?? 0) + 1);
    return all.map((w) => ({ ...w, duplicateRdns: (counts.get(w.info.rdns) ?? 0) > 1 }));
  };
  const emit = () => {
    const s = snapshot();
    for (const cb of subs) cb(s);
  };

  const onAnnounce = (ev: Event) => {
    const detail = (ev as CustomEvent<Eip6963ProviderDetail>).detail;
    if (!detail || !validateProviderInfo(detail.info) || typeof detail.provider?.request !== 'function') {
      conflicts.push({ uuid: String((detail?.info as { uuid?: unknown })?.uuid ?? ''), name: String((detail?.info as { name?: unknown })?.name ?? ''), reason: 'invalid_info', at: now() });
      return;
    }
    if (reservedUuids.has(detail.info.uuid.toLowerCase()) || reservedRdns.has(detail.info.rdns.toLowerCase())) {
      conflicts.push({ uuid: detail.info.uuid, name: detail.info.name, reason: 'reserved_id', at: now() });
      emit(); // same list; lets the app show the conflict
      return;
    }
    const existing = byUuid.get(detail.info.uuid);
    if (existing) {
      if (existing.provider !== detail.provider) {
        conflicts.push({ uuid: detail.info.uuid, name: detail.info.name, reason: 'uuid_reannounced_with_different_provider', at: now() });
      }
      return; // never replace
    }
    byUuid.set(detail.info.uuid, { info: Object.freeze({ ...detail.info }), provider: detail.provider, duplicateRdns: false, announcedAt: now() });
    emit();
  };

  const refresh = () => t?.dispatchEvent(new Event('eip6963:requestProvider'));
  t?.addEventListener('eip6963:announceProvider', onAnnounce);
  refresh();

  return {
    list: snapshot,
    conflicts: () => [...conflicts],
    subscribe(cb) {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    refresh,
    stop() {
      t?.removeEventListener('eip6963:announceProvider', onAnnounce);
      subs.clear();
    },
  };
}

// ---------------- EIP-1193 session ----------------

export type InvalidationReason = 'chainChanged' | 'accountsChanged' | 'disconnect' | 'connect';

export interface SessionState {
  connected: boolean;
  chainId: number | null;
  accounts: readonly `0x${string}`[];
  epoch: number;
}

/** Snapshot that quotes/reviews/authorizations bind to. */
export interface SessionBinding {
  epoch: number;
  chainId: number;
  account: `0x${string}`;
}

export class WalletSessionError extends Error {
  readonly code: 'stale_binding' | 'not_connected' | 'wrong_chain' | 'wrong_account' | 'chain_not_added' | 'unknown_chain' | 'user_rejected';
  constructor(code: WalletSessionError['code'], message: string) {
    super(message);
    this.name = 'WalletSessionError';
    this.code = code;
  }
}

export interface WalletSession {
  state(): SessionState;
  onInvalidate(cb: (reason: InvalidationReason, state: SessionState) => void): () => void;
  connect(): Promise<SessionState>;
  /** Read accounts without prompting. */
  sync(): Promise<SessionState>;
  bind(): SessionBinding;
  isValid(b: SessionBinding): boolean;
  switchNetwork(chainId: number): Promise<void>;
  /** Only call after explicit user consent; asks the wallet to add an Omega-registry chain. */
  addNetwork(chainId: number): Promise<void>;
  sendTransaction(b: SessionBinding, tx: { to: `0x${string}`; data?: Hex; value?: bigint; gas?: bigint }): Promise<Hex>;
  signTypedData(b: SessionBinding, typedDataJson: string): Promise<Hex>;
  dispose(): void;
}

function normAccounts(a: unknown): `0x${string}`[] {
  return Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string' && /^0x[0-9a-fA-F]{40}$/.test(x)).map((x) => x.toLowerCase() as `0x${string}`) : [];
}

function parseChainId(v: unknown): number | null {
  if (typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v)) return Number.parseInt(v, 16);
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  return null;
}

function rpcCode(e: unknown): number | undefined {
  const c = (e as { code?: unknown })?.code;
  return typeof c === 'number' ? c : undefined;
}

export function createWalletSession(provider: Eip1193Provider): WalletSession {
  let st: SessionState = { connected: false, chainId: null, accounts: [], epoch: 0 };
  const subs = new Set<(r: InvalidationReason, s: SessionState) => void>();
  const invalidate = (reason: InvalidationReason, patch: Partial<SessionState>) => {
    st = { ...st, ...patch, epoch: st.epoch + 1 };
    for (const cb of subs) cb(reason, st);
  };
  const onChain = (c: unknown) => {
    const id = parseChainId(c);
    if (id !== st.chainId) invalidate('chainChanged', { chainId: id });
  };
  const onAccounts = (a: unknown) => {
    const accounts = normAccounts(a);
    if (accounts.join() !== st.accounts.join()) invalidate('accountsChanged', { accounts, connected: accounts.length > 0 });
  };
  const onDisconnect = () => invalidate('disconnect', { connected: false, accounts: [] });
  provider.on?.('chainChanged', onChain);
  provider.on?.('accountsChanged', onAccounts);
  provider.on?.('disconnect', onDisconnect);

  const requireBinding = (b: SessionBinding) => {
    if (!st.connected || st.accounts.length === 0) throw new WalletSessionError('not_connected', 'wallet not connected');
    if (b.epoch !== st.epoch) throw new WalletSessionError('stale_binding', 'chain or account changed since review');
    if (st.chainId !== b.chainId) throw new WalletSessionError('wrong_chain', 'wallet is on a different chain');
    if (st.accounts[0] !== b.account) throw new WalletSessionError('wrong_account', 'active account changed');
  };
  const wrapReject = async <T>(p: Promise<T>): Promise<T> => {
    try {
      return await p;
    } catch (e) {
      if (rpcCode(e) === 4001) throw new WalletSessionError('user_rejected', 'request declined in wallet');
      throw e;
    }
  };

  const session: WalletSession = {
    state: () => st,
    onInvalidate(cb) {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    async connect() {
      const accounts = normAccounts(await wrapReject(provider.request({ method: 'eth_requestAccounts' })));
      const chainId = parseChainId(await provider.request({ method: 'eth_chainId' }));
      invalidate('connect', { accounts, chainId, connected: accounts.length > 0 });
      return st;
    },
    async sync() {
      const accounts = normAccounts(await provider.request({ method: 'eth_accounts' }));
      const chainId = parseChainId(await provider.request({ method: 'eth_chainId' }));
      if (accounts.join() !== st.accounts.join() || chainId !== st.chainId) invalidate('accountsChanged', { accounts, chainId, connected: accounts.length > 0 });
      return st;
    },
    bind() {
      const account = st.accounts[0];
      if (!st.connected || !account || st.chainId === null) throw new WalletSessionError('not_connected', 'wallet not connected');
      return { epoch: st.epoch, chainId: st.chainId, account };
    },
    isValid(b) {
      try {
        requireBinding(b);
        return true;
      } catch {
        return false;
      }
    },
    async switchNetwork(chainId) {
      // Support-matrix chains, plus Ethereum/Sepolia for canonical-bridge steps the user signs on the parent chain.
      // Support-matrix chains, parent chains (canonical-bridge steps) and wallet chains such as Base. Which screens may
      // ask for a switch is decided by the capability matrix (@omega/domain networks.ts).
      if (!getReadableChain(chainId)) throw new WalletSessionError('unknown_chain', `chain ${chainId} is not in the Omega registry`);
      try {
        await wrapReject(provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: numberToHex(chainId) }] }));
      } catch (e) {
        if (rpcCode(e) === 4902) throw new WalletSessionError('chain_not_added', 'wallet does not know this chain; ask the user before adding it');
        throw e;
      }
    },
    async addNetwork(chainId) {
      const c = getChain(chainId) ?? WALLET_VIEW_CHAINS.find((x) => x.id === chainId);
      if (!c) throw new WalletSessionError('unknown_chain', `chain ${chainId} is not in the Omega registry`);
      const v = toViemChain(c);
      await wrapReject(
        provider.request({
          method: 'wallet_addEthereumChain',
          params: [{ chainId: numberToHex(c.id), chainName: c.name, nativeCurrency: c.nativeCurrency, rpcUrls: [...c.rpcUrls], ...(v.blockExplorers ? { blockExplorerUrls: [v.blockExplorers.default.url] } : {}) }],
        }),
      );
    },
    async sendTransaction(b, tx) {
      requireBinding(b);
      // Re-check the live chain right before sending: events can be delayed.
      const live = parseChainId(await provider.request({ method: 'eth_chainId' }));
      if (live !== b.chainId) {
        invalidate('chainChanged', { chainId: live });
        throw new WalletSessionError('wrong_chain', 'wallet chain changed');
      }
      // chainId binds the request to the checked chain: a wallet that switched network between the check and the
      // send refuses it instead of signing the call on another chain (RT3-WEB-02).
      const params: Record<string, string> = { from: b.account, to: tx.to, chainId: numberToHex(b.chainId) };
      if (tx.data) params.data = tx.data;
      if (tx.value !== undefined) params.value = numberToHex(tx.value);
      if (tx.gas !== undefined) params.gas = numberToHex(tx.gas);
      return (await wrapReject(provider.request({ method: 'eth_sendTransaction', params: [params] }))) as Hex;
    },
    async signTypedData(b, typedDataJson) {
      requireBinding(b);
      return (await wrapReject(provider.request({ method: 'eth_signTypedData_v4', params: [b.account, typedDataJson] }))) as Hex;
    },
    dispose() {
      provider.removeListener?.('chainChanged', onChain);
      provider.removeListener?.('accountsChanged', onAccounts);
      provider.removeListener?.('disconnect', onDisconnect);
      subs.clear();
    },
  };
  return session;
}
