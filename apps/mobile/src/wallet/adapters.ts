/**
 * Wallet adapter interface (product requirements §09: connection, network, read-only data, external signing, capability
 * flags). Two adapters exist:
 *   - watch:         read-only, any public address, no signing. Live.
 *   - walletconnect: enabled by a WalletConnect Cloud project id. The adapter shape is final so the
 *                    SDK drops in without touching screens. No custom seed import exists or will.
 * Wallet redirects (deep link callbacks) are bound to single-use state nonces (lib/deeplink StateRegistry).
 */
import { randomBytes } from '@omega/crypto';
import { StateRegistry } from '../lib/deeplink';
import { checkAddressInput } from '../lib/address';

export interface WalletCapabilities {
  readBalances: boolean;
  signTransactions: boolean;
  signTypedData: boolean;
  switchNetwork: boolean;
}

export interface WalletAccount {
  address: `0x${string}`;
  chainId: number;
}

export interface WalletAdapter {
  id: 'watch' | 'walletconnect';
  name: string;
  status: 'available' | 'blocked';
  blocker?: string;
  capabilities: WalletCapabilities;
  connect(input?: { address?: string; chainId?: number }): Promise<WalletAccount>;
  disconnect(): Promise<void>;
}

export const SUPPORTED_WATCH_CHAINS = [4663] as const;

export const watchAdapter: WalletAdapter = {
  id: 'watch',
  name: 'Watch address (read-only)',
  status: 'available',
  capabilities: { readBalances: true, signTransactions: false, signTypedData: false, switchNetwork: false },
  async connect(input) {
    const a = checkAddressInput(input?.address ?? '');
    if (!a.ok) throw new Error(a.reason);
    const chainId = input?.chainId ?? 4663;
    if (!(SUPPORTED_WATCH_CHAINS as readonly number[]).includes(chainId)) throw new Error('unsupported_chain');
    return { address: a.address, chainId };
  },
  async disconnect() {},
};

export const walletConnectAdapter: WalletAdapter = {
  id: 'walletconnect',
  name: 'WalletConnect',
  status: 'blocked',
  blocker: 'Connecting another wallet app (WalletConnect) is coming soon.',
  capabilities: { readBalances: true, signTransactions: true, signTypedData: true, switchNetwork: true },
  async connect() {
    throw new Error('Connecting another wallet app (WalletConnect) is coming soon.');
  },
  async disconnect() {},
};

/** Process-wide registry for wallet redirect states. Memory only: a restart invalidates pending callbacks. */
export const walletCallbacks = new StateRegistry(randomBytes);
