// All figures here are DEMO data for the gallery. Nothing is read from a chain.
import type { Asset } from '@omega/domain';
import type { CoreInput, CoreState, Destination, Finding, PendingOp } from '../src/index.ts';

export const e18 = 10n ** 18n;
export const ETH = (raw: bigint) => ({ raw, decimals: 18, symbol: 'ETH' });

export const DESTINATIONS: Destination[] = [
  { id: 'protect', label: 'Protect', hint: 'Move assets into the vault' },
  { id: 'privacy', label: 'Privacy', hint: 'Choose a supported pool' },
  { id: 'activity', label: 'Activity', hint: '1 finalized today' },
  { id: 'security', label: 'Security', hint: 'Allowances, devices' },
  { id: 'proof', label: 'Proof', hint: 'Settlement record' },
];

export const PENDING: PendingOp[] = [{ id: 'dep-1', kind: 'deposit', amountRaw: 5n * e18 / 10n, stage: 'submitted' }];
export const FINDINGS: Finding[] = [{ id: 'f-usdc', severity: 'high', targetSide: 'wallet', label: 'Unlimited USDC approval to an unverified spender' }];

export const VAULT = ETH(29n * e18 / 10n);
export const WALLET = ETH(75n * e18 / 100n);

export function coreFor(state: CoreState): CoreInput {
  const base: CoreInput = {
    vaultBalance: VAULT,
    walletBalance: WALLET,
    pending: [],
    findings: [],
    destinations: DESTINATIONS,
    state,
    vaultName: 'Vault Ω-01',
  };
  switch (state) {
    case 'demo':
      return { ...base, walletBalance: undefined };
    case 'disconnected':
      return { ...base, vaultBalance: 'unknown', walletBalance: undefined };
    case 'no-vault':
      return { ...base, vaultBalance: undefined };
    case 'pending':
      return { ...base, vaultBalance: ETH(24n * e18 / 10n), pending: PENDING };
    case 'final':
      return { ...base, finalBlock: 1284331n };
    case 'risk':
      return { ...base, findings: FINDINGS };
    case 'unsupported':
      return { ...base, vaultBalance: { unknown: true, symbol: 'ETH' }, walletBalance: 'unknown' };
    case 'stale':
      return { ...base, staleSeconds: 262 };
    default:
      return base;
  }
}

export const ASSETS: { asset: Asset; balance?: bigint }[] = [
  {
    asset: { chainId: 4663, address: 'native', standard: 'native', symbol: 'ETH', name: 'Ether', decimals: 18, verification: 'verified', verificationSource: 'chain-native', flags: {} },
    balance: 75n * e18 / 100n,
  },
  {
    asset: { chainId: 4663, address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', standard: 'erc20', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, verification: 'verified', verificationSource: 'omega-registry@demo', flags: {} },
    balance: 12n * e18 / 100n,
  },
  {
    asset: { chainId: 4663, address: '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed', standard: 'erc20', symbol: 'USDC', name: 'USD Coin (unverified copy)', decimals: 6, verification: 'unverified', verificationSource: 'onchain-read', flags: {} },
    balance: 310n * 10n ** 6n,
  },
  {
    asset: { chainId: 4663, address: '0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359', standard: 'erc20', symbol: 'CLAIM', name: 'Claim your reward at …', decimals: 18, verification: 'spam', verificationSource: 'omega-registry@demo', flags: {} },
    balance: 1000n * e18,
  },
  {
    asset: { chainId: 4663, address: '0xdbf03b407c01e7cd3cbea99509d93f8dddc8c6fb', standard: 'erc20', symbol: 'XRB', name: 'Rebasing token', decimals: 9, verification: 'unsupported', verificationSource: 'omega-registry@demo', flags: { rebasing: true } },
  },
];

export const ADDR = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
export const ADDR_BAD = '0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
export const FIXED_NOW = Date.UTC(2026, 11, 14, 14, 2, 0);
