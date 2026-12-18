/**
 * WalletConnect (Reown) as an extra EIP-1193 wallet, only when VITE_REOWN_PROJECT_ID is set. Without a real
 * project id the option does not exist: no placeholder id, no network request, no code loaded.
 *
 * The SDK (@walletconnect/ethereum-provider, which renders Reown's QR modal) is loaded on first use. Robinhood Chain
 * reads always go to the RPC Omega configures here: viem's `robinhood` chain lists `https://rpc.ordofi.network` as a
 * second RPC and that host does not resolve (docs/research/providers-4663.md §4), so `rpcMap` overrides it, and
 * Reown's hosted RPC is never used for 4663. The wallet must still accept `eip155:4663` in the session.
 */
import type { DiscoveredWallet, Eip1193Provider } from '@omega/chain';

export const WC_RPC_MAP: Readonly<Record<number, string>> = {
  4663: 'https://rpc.mainnet.chain.robinhood.com',
  46630: 'https://rpc.testnet.chain.robinhood.com',
  1: 'https://ethereum-rpc.publicnode.com',
};

/** A Reown project id is 32 hex characters. Anything else (empty, placeholder) disables the option. */
export function walletConnectProjectId(env: { VITE_REOWN_PROJECT_ID?: string } = import.meta.env as { VITE_REOWN_PROJECT_ID?: string }): string | null {
  const id = (env.VITE_REOWN_PROJECT_ID ?? '').trim();
  return /^[0-9a-f]{32}$/i.test(id) ? id : null;
}

export function walletConnectOptions(projectId: string, origin: string) {
  return {
    projectId,
    chains: [4663] as [number],
    optionalChains: [46630, 1] as [number, ...number[]],
    rpcMap: { ...WC_RPC_MAP },
    showQrModal: true,
    metadata: { name: 'Omega', description: 'Omega for Robinhood Chain', url: origin, icons: [] as string[] },
  };
}

const ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#3b99fc"/><path d="M9 13c4-4 10-4 14 0l-2 2c-3-3-7-3-10 0z" fill="#fff"/></svg>')}`;

type Listener = (...args: any[]) => void;

/**
 * EIP-1193 proxy that creates the WalletConnect provider on the first request. Listeners registered before that are
 * attached once it exists. `load` is injectable for tests.
 */
export function createLazyWalletConnect(projectId: string, load: () => Promise<Eip1193Provider & { disconnect?: () => Promise<void> }> = () => defaultLoad(projectId)): Eip1193Provider & { initialized(): boolean } {
  let real: (Eip1193Provider & { disconnect?: () => Promise<void> }) | null = null;
  let pending: Promise<Eip1193Provider> | null = null;
  const listeners: [string, Listener][] = [];
  const ensure = async () => {
    if (real) return real;
    pending ??= load().then((p) => {
      real = p;
      for (const [e, l] of listeners) p.on?.(e, l);
      return p;
    });
    return pending;
  };
  return {
    async request(args) {
      // Before a session exists, eth_accounts must not open a QR modal (silent restore asks for it).
      if (!real && args.method === 'eth_accounts') return [];
      const p = (await ensure()) as Eip1193Provider & { session?: unknown; enable?: () => Promise<string[]> };
      // WalletConnect refuses every request until a session exists ("Please call connect() before request()"):
      // eth_requestAccounts opens the QR / wallet-app modal through enable(); reads answer without one.
      if (typeof p.enable === 'function' && !p.session) {
        if (args.method === 'eth_requestAccounts') return p.enable();
        if (args.method === 'eth_accounts') return [];
        if (args.method === 'eth_chainId') return '0x1237';
        await p.enable();
      }
      return p.request(args);
    },
    on(e, l) {
      listeners.push([e, l]);
      real?.on?.(e, l);
    },
    removeListener(e, l) {
      const i = listeners.findIndex(([x, y]) => x === e && y === l);
      if (i >= 0) listeners.splice(i, 1);
      real?.removeListener?.(e, l);
    },
    initialized: () => !!real,
  };
}

async function defaultLoad(projectId: string) {
  const { EthereumProvider } = await import('@walletconnect/ethereum-provider');
  const p = await EthereumProvider.init(walletConnectOptions(projectId, window.location.origin));
  return p as unknown as Eip1193Provider & { disconnect?: () => Promise<void> };
}

/** The WalletConnect entry for the wallet list, or null when no project id is configured. */
export function walletConnectWallet(projectId = walletConnectProjectId()): DiscoveredWallet | null {
  if (!projectId) return null;
  return { info: { uuid: 'walletconnect-reown', name: 'WalletConnect', icon: ICON, rdns: 'com.walletconnect' }, provider: createLazyWalletConnect(projectId), duplicateRdns: false, announcedAt: 0 } as DiscoveredWallet;
}
