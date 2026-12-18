/**
 * EIP-6963 discovery + EIP-1193 session (via @omega/chain). This is where injected wallets (MetaMask, Rabby, …)
 * connect, plus the `extraWallets`: the built-in Omega Wallet (wallet/builtin: keys created or imported here, encrypted
 * in this browser, every signature approved in the app's own sheet) and WalletConnect. Omega never replaces
 * window.ethereum. Only the built-in wallet's own setup screens ever ask for a recovery phrase.
 *
 * Every chainChanged / accountsChanged / disconnect bumps the session epoch. The controller then:
 *  - drops cached quotes and wallet balances (queryCache prefixes `quote:` and `wallet:`),
 *  - sends every pre-submission job back to validation (re-quote + re-review), see jobStore.onSessionChange.
 */
import {
  createWalletSession,
  discoverWallets,
  getReadableChain,
  type DiscoveredWallet,
  type DiscoveryConflict,
  type Eip1193Provider,
  type InvalidationReason,
  type SessionBinding,
  type WalletDiscovery,
  type WalletSession,
} from '@omega/chain';
import { classifyError, type OmegaErrorCode } from '@omega/domain';
import { createStore, type Store } from '../lib/store.ts';
import { load, save } from '../lib/persist.ts';
import { z } from 'zod';
import type { JobStore } from '../jobs/jobStore.ts';
import type { QueryCache } from '../data/queryCache.ts';
import { walletConnectWallet } from './walletConnect.ts';

export interface WalletInfo {
  uuid: string;
  name: string;
  rdns: string;
  icon: string;
  duplicateRdns: boolean;
}

export type WalletStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface WalletState {
  wallets: readonly WalletInfo[];
  conflicts: readonly DiscoveryConflict[];
  selected: string | null;
  status: WalletStatus;
  chainId: number | null;
  account: `0x${string}` | null;
  epoch: number;
  error: { code: OmegaErrorCode; message: string } | null;
  lastInvalidation: { reason: InvalidationReason; at: number; invalidatedJobs: number } | null;
}

const INITIAL: WalletState = { wallets: [], conflicts: [], selected: null, status: 'disconnected', chainId: null, account: null, epoch: 0, error: null, lastInvalidation: null };

const RememberSchema = z.object({ rdns: z.string().max(100) }).nullable();

export interface WalletController {
  store: Store<WalletState>;
  connect(uuid: string): Promise<void>;
  /** Forget locally (EIP-1193 has no standard disconnect). */
  disconnect(): void;
  switchNetwork(chainId: number): Promise<void>;
  addNetwork(chainId: number): Promise<void>;
  binding(): SessionBinding;
  session(): WalletSession | null;
  /**
   * Raw EIP-1193 provider of the connected wallet, for flows the session API does not cover (the founder deploy page:
   * contract creations with an explicit nonce, and reads from the wallet's own node). Null when not connected.
   */
  provider(): Eip1193Provider | null;
  refresh(): void;
  dispose(): void;
}

export function createWalletController(deps: { jobs: JobStore; cache: QueryCache; target?: EventTarget; now?: () => number; extraWallets?: readonly DiscoveredWallet[] }): WalletController {
  const now = deps.now ?? Date.now;
  const store = createStore<WalletState>(INITIAL);
  let discovery: WalletDiscovery | undefined;
  let found: readonly DiscoveredWallet[] = [];
  let session: WalletSession | null = null;
  let attached: DiscoveredWallet | null = null;
  let offInvalidate: (() => void) | undefined;
  const remembered = load('wallet', RememberSchema, null);

  const toInfo = (w: DiscoveredWallet): WalletInfo => ({ uuid: w.info.uuid, name: w.info.name, rdns: w.info.rdns, icon: w.info.icon, duplicateRdns: w.duplicateRdns });

  const apply = (reason: InvalidationReason | 'sync') => {
    if (!session) return;
    const st = session.state();
    const account = st.connected ? (st.accounts[0] ?? null) : null;
    let invalidated = 0;
    if (reason !== 'sync' && reason !== 'connect') {
      deps.cache.invalidate('quote:');
      deps.cache.invalidate('wallet:');
      invalidated = deps.jobs.onSessionChange({ account, chainId: st.chainId }, reason === 'chainChanged' ? 'changed network' : reason === 'accountsChanged' ? 'changed account' : 'disconnected', now()).length;
    }
    store.set((s) => ({
      ...s,
      status: account ? 'connected' : 'disconnected',
      chainId: st.chainId,
      account,
      epoch: st.epoch,
      ...(reason !== 'sync' ? { lastInvalidation: { reason: reason as InvalidationReason, at: now(), invalidatedJobs: invalidated } } : {}),
    }));
  };

  const attach = (w: DiscoveredWallet) => {
    offInvalidate?.();
    session?.dispose();
    session = createWalletSession(w.provider);
    attached = w;
    offInvalidate = session.onInvalidate((reason) => apply(reason));
  };

  const startDiscovery = () => {
    // WalletConnect appears only when VITE_REOWN_PROJECT_ID is a real project id (walletConnect.ts); never a fake id.
    const extras = deps.extraWallets ?? (typeof window !== 'undefined' ? [walletConnectWallet()].filter((w): w is DiscoveredWallet => !!w) : []);
    // The app's own wallets own their uuid and rdns: an extension announcing either is an impostor and is dropped.
    const uuids = new Set(extras.map((w) => w.info.uuid.toLowerCase()));
    const rdns = new Set(extras.map((w) => w.info.rdns.toLowerCase()));
    discovery = discoverWallets(deps.target, undefined, { reserved: { uuids: [...uuids], rdns: [...rdns] } });
    const onList = (announced: readonly DiscoveredWallet[]) => {
      // Own wallets first, so a lookup by uuid or rdns always finds them before any announced wallet.
      const list = [...extras, ...announced.filter((w) => !uuids.has(w.info.uuid.toLowerCase()) && !rdns.has(w.info.rdns.toLowerCase()))];
      found = list;
      store.set((s) => ({ ...s, wallets: list.map(toInfo), conflicts: discovery?.conflicts() ?? [] }));
      // Silent restore: only if the user connected this wallet before, and only via eth_accounts (no prompt).
      if (remembered && !session) {
        const w = list.find((x) => x.info.rdns === remembered.rdns);
        if (w) {
          attach(w);
          store.set((s) => ({ ...s, selected: w.info.uuid }));
          session!.sync().then(
            () => apply('sync'),
            () => undefined,
          );
        }
      }
    };
    discovery.subscribe(onList);
    onList(discovery.list());
  };
  if (typeof window !== 'undefined' || deps.target) startDiscovery();

  return {
    store,
    async connect(uuid) {
      const w = found.find((x) => x.info.uuid === uuid);
      if (!w) throw new Error('wallet not found');
      attach(w);
      store.set((s) => ({ ...s, selected: uuid, status: 'connecting', error: null }));
      try {
        await session!.connect();
        save('wallet', { rdns: w.info.rdns });
        apply('connect');
      } catch (e) {
        const code = classifyError((e as { code?: string })?.code === 'user_rejected' ? { code: 4001 } : e);
        store.set((s) => ({ ...s, status: 'error', error: { code, message: code === 'user_rejected' ? 'Connection request declined in the wallet.' : (e as Error).message?.slice(0, 200) ?? 'Connection failed' } }));
      }
    },
    disconnect() {
      offInvalidate?.();
      session?.dispose();
      session = null;
      attached = null;
      save('wallet', null);
      deps.cache.invalidate('quote:');
      deps.cache.invalidate('wallet:');
      const n = deps.jobs.onSessionChange({ account: null, chainId: null }, 'disconnected', now()).length;
      store.set((s) => ({ ...s, selected: null, status: 'disconnected', chainId: null, account: null, epoch: s.epoch + 1, error: null, lastInvalidation: { reason: 'disconnect', at: now(), invalidatedJobs: n } }));
    },
    async switchNetwork(chainId) {
      if (!session) throw new Error('not connected');
      await session.switchNetwork(chainId);
    },
    async addNetwork(chainId) {
      if (!session) throw new Error('not connected');
      await session.addNetwork(chainId);
    },
    binding() {
      if (!session) throw new Error('not connected');
      return session.bind();
    },
    session: () => session,
    provider: () => (session && attached ? attached.provider : null),
    refresh: () => discovery?.refresh(),
    dispose() {
      offInvalidate?.();
      session?.dispose();
      discovery?.stop();
    },
  };
}

export function chainLabel(chainId: number | null): string {
  if (chainId === null) return 'No network';
  return getReadableChain(chainId)?.name ?? `Unknown chain ${chainId}`;
}
