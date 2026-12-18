/**
 * Omega fee schedule, plain data (docs/economics/fees.md). Dependency-free so the marketing site can import it.
 * The on-chain source of truth is OmegaFeeConfig (contracts/src/economics/OmegaFeeConfig.sol); these are the
 * founder-approved STARTING values (2026-12-14) shown until it is deployed. @omega/chain adds product ids, ABI,
 * reading and multisig call building on top of this list.
 */

/** Hard ceiling for every Omega fee, fixed in the contract: 1.00 %. */
export const FEE_CAP_BPS = 100;
/** Default notice period for fee increases (OmegaFeeConfig.DEFAULT_TIMELOCK). Bounds 24 h – 14 d. */
export const FEE_NOTICE_HOURS = 48;

export type FeeKey =
  | 'SWAP_STANDARD'
  | 'SWAP_STABLE'
  | 'SWAP_SHIELDED'
  | 'POOL_DEPOSIT'
  | 'RELAY_MARGIN'
  | 'BRIDGE_FAST'
  | 'BRIDGE_OFFICIAL'
  | 'BRIDGE_ACROSS'
  | 'BRIDGE_XCHAIN'
  | 'STEALTH_SEND'
  | 'PUBLIC_SEND'
  | 'HOODLOCK_LOCK'
  | 'VAULT_CREATE'
  | 'VAULT_WITHDRAW';

export interface FeeScheduleEntry {
  key: FeeKey;
  label: string;
  appliesTo: string;
  startingBps: number;
  path: string;
  /**
   * Set for a product that is added to the deployed fee table later, by the fee owner (setFee for a new product waits
   * the fee timelock), instead of being created with the table. Until it is added its rate on chain is 0.
   */
  addOn?: string;
}

export const FEE_SCHEDULE: readonly FeeScheduleEntry[] = [
  { key: 'SWAP_STANDARD', label: 'Swap fee', appliesTo: 'Public swaps of most tokens.', startingBps: 30, path: 'Taken in the token you sell, sent to the FeeCollector by the swap adapter.' },
  { key: 'SWAP_STABLE', label: 'Stablecoin swap fee', appliesTo: 'Swaps where both tokens are on the stablecoin list.', startingBps: 10, path: 'Same as the swap fee, lower rate.' },
  { key: 'SWAP_SHIELDED', label: 'Private swap fee', appliesTo: 'Swaps made straight from a private balance.', startingBps: 50, path: 'Total fee of a private swap; part goes through the swap adapter, the rest through the privacy fee sink.' },
  { key: 'POOL_DEPOSIT', label: 'Private balance deposit fee', appliesTo: 'Adding funds to a private balance (privacy pool deposit).', startingBps: 25, path: 'Kept by the pool, then flushed to the privacy fee sink and the FeeCollector.' },
  { key: 'RELAY_MARGIN', label: 'Private send and bridge-out fee', appliesTo: 'Private sends and private bridge-outs, on top of the network cost.', startingBps: 10, path: 'Taken by the send / bridge adapter and sent to the privacy fee sink. The relay itself is paid network cost only.' },
  { key: 'BRIDGE_FAST', label: 'Fast bridge fee (Relay)', appliesTo: 'Fast bridges through Relay.', startingBps: 10, path: 'Added to the Relay quote as an app fee, paid to the bridge fee address, then deposited to the FeeCollector.' },
  { key: 'BRIDGE_OFFICIAL', label: 'Official bridge fee', appliesTo: 'Official bridge between Robinhood Chain and Ethereum, both directions, when sent through Omega.', startingBps: 10, path: 'Taken by the Omega bridge contract before the official bridge call and sent to the bridge fee sink. From Ethereum it is first collected there and later bridged to the fee sink.' },
  { key: 'BRIDGE_ACROSS', label: 'Across bridge fee', appliesTo: 'Bridges through Across, when sent through Omega.', startingBps: 10, path: 'Taken by the Omega Across contract before the Across deposit and sent to the bridge fee sink.' },
  { key: 'BRIDGE_XCHAIN', label: 'Omega bridge fee', appliesTo: 'Transfers through Omega’s own bridge between Robinhood Chain and Ethereum. Charged only when your transfer is delivered; a refunded transfer pays no fee.', startingBps: 10, path: 'Held with your transfer by the Omega bridge contract and paid to the bridge fee sink only after the other chain confirms delivery.', addOn: 'Omega bridge (docs/xchain.md)' },
  { key: 'STEALTH_SEND', label: 'Stealth send fee', appliesTo: 'Payments to a stealth address sent through Omega.', startingBps: 10, path: 'Taken by the Omega send contract before the payment and sent to the payments fee sink.' },
  { key: 'PUBLIC_SEND', label: 'Send fee', appliesTo: 'Ordinary sends through Omega. Free at launch.', startingBps: 0, path: 'At 0 the app sends straight from your wallet. Above 0, taken by the Omega send contract and sent to the payments fee sink.' },
  { key: 'HOODLOCK_LOCK', label: 'HoodLock lock fee', appliesTo: 'New HoodLock locks made through Omega, as a share of the locked amount.', startingBps: 10, path: 'Paid in the locked token, as a separate transfer to the payments fee sink in the same wallet confirmation as the lock. The lock itself stays yours.' },
  { key: 'VAULT_CREATE', label: 'Vault creation fee', appliesTo: 'Share of the first deposit when a vault is created through Omega. Free at launch.', startingBps: 0, path: 'A separate transfer to the payments fee sink. The vault contract itself has no fee.' },
  { key: 'VAULT_WITHDRAW', label: 'Vault withdrawal fee', appliesTo: 'Withdrawals from a vault made through Omega.', startingBps: 10, path: 'A second transfer signed by your device in the same review, to the payments fee sink. Recovery and its waiting period never pay a fee.' },
];

/** Things Omega does not charge for, by design. */
export const FREE_PRODUCTS: readonly string[] = ['Security checks', 'Vault recovery'];

/** 30 → "0.30%". */
export function formatFeeBps(bps: number): string {
  if (!Number.isInteger(bps) || bps < 0) throw new Error('bps must be a non-negative integer');
  return `${(bps / 100).toFixed(2)}%`;
}

export const FEE_NOTICE_LINE = `Fee changes are announced ${FEE_NOTICE_HOURS} hours ahead. Lower fees apply at once. No fee can ever be above 1.00%.`;
