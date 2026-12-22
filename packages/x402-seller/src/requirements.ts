/**
 * Payment requirements (x402 version 2 `accepts` entries) for the tokens the Omega facilitator settles: USDC on Base
 * and USDG on Robinhood Chain by default, and Circle's USDC on Arbitrum One and OP Mainnet where the facilitator lists
 * them (X402_CHAINS). Offering both default chains, and the direct-transfer method next to the signed authorization,
 * is one call each. A requirement needs no Omega contract on its chain (the payer signs a USDC
 * transferWithAuthorization, EIP-3009), so these builders work today; an Omega agent wallet pays on a chain only once
 * Omega's agent wallet factory is deployed there.
 */

/** The hosted Omega facilitator (a default only; pass `facilitatorUrl` to use another). */
export const OMEGA_FACILITATOR_URL = 'https://x402.omegavault.tech';

export type TransferMethod = 'eip3009' | 'direct-transfer';

export interface PaymentRequirements {
  scheme: 'exact';
  /** CAIP-2, e.g. eip155:8453. */
  network: string;
  /** Base units (both tokens have 6 decimals: "10000" = 0.01). */
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string; assetTransferMethod?: TransferMethod; [k: string]: unknown };
}

export interface TokenSpec {
  chainId: number;
  network: string;
  v1Network: string;
  asset: string;
  symbol: string;
  decimals: number;
  name: string;
  version: string;
}

export const USDC_BASE: TokenSpec = { chainId: 8453, network: 'eip155:8453', v1Network: 'base', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', decimals: 6, name: 'USD Coin', version: '2' };
export const USDG_ROBINHOOD: TokenSpec = { chainId: 4663, network: 'eip155:4663', v1Network: 'robinhood', asset: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', symbol: 'USDG', decimals: 6, name: 'Global Dollar', version: '1' };
/** Circle's native USDC on Arbitrum One and OP Mainnet: EIP-712 name "USD Coin", version "2" (read on chain 2026-12-22). */
export const USDC_ARBITRUM: TokenSpec = { chainId: 42161, network: 'eip155:42161', v1Network: 'arbitrum', asset: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', symbol: 'USDC', decimals: 6, name: 'USD Coin', version: '2' };
export const USDC_OPTIMISM: TokenSpec = { chainId: 10, network: 'eip155:10', v1Network: 'optimism', asset: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', symbol: 'USDC', decimals: 6, name: 'USD Coin', version: '2' };
/** Unichain's native USDC: EIP-712 name "USDC" (not "USD Coin"), version "2" (read on chain 2026-12-22). */
export const USDC_UNICHAIN: TokenSpec = { chainId: 130, network: 'eip155:130', v1Network: 'unichain', asset: '0x078D782b760474a361dDA0AF3839290b0EF57AD6', symbol: 'USDC', decimals: 6, name: 'USDC', version: '2' };
export const TOKENS: readonly TokenSpec[] = [USDC_BASE, USDG_ROBINHOOD, USDC_ARBITRUM, USDC_OPTIMISM, USDC_UNICHAIN];

export class PaywallConfigError extends Error {}

export interface PriceOptions {
  /** Who is paid (your address on that chain). */
  payTo: string;
  /** Price in dollars as a decimal string, e.g. "0.01" (at most 6 decimals). Or `amount`. */
  price?: string;
  /** Price in base units (6 decimals), e.g. "10000" or 10000n. */
  amount?: string | bigint;
  /** How long a payment may take (default 120 s). */
  maxTimeoutSeconds?: number;
}

/** "0.01" → "10000" for a 6-decimal token. Strict: digits, one dot, at most `decimals` fraction digits. */
export function toBaseUnits(price: string, decimals = 6): string {
  const m = /^(\d{1,15})(?:\.(\d{1,18}))?$/.exec(String(price).trim());
  if (!m || (m[2] ?? '').length > decimals) throw new PaywallConfigError(`Price "${price}" must be a decimal with at most ${decimals} decimals, e.g. "0.01".`);
  const v = BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt((m[2] ?? '').padEnd(decimals, '0') || '0');
  return v.toString();
}

function build(t: TokenSpec, o: PriceOptions): PaymentRequirements {
  if (typeof o.payTo !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(o.payTo) || /^0x0{40}$/.test(o.payTo)) throw new PaywallConfigError('payTo must be an EVM address (0x + 40 hex digits).');
  if ((o.price === undefined) === (o.amount === undefined)) throw new PaywallConfigError('Give exactly one of price (dollars) or amount (base units).');
  const amount = o.price !== undefined ? toBaseUnits(o.price, t.decimals) : String(o.amount);
  if (!/^\d{1,30}$/.test(amount) || BigInt(amount) === 0n) throw new PaywallConfigError('The amount must be a positive whole number of base units.');
  const maxTimeoutSeconds = o.maxTimeoutSeconds ?? 120;
  if (!Number.isInteger(maxTimeoutSeconds) || maxTimeoutSeconds < 10 || maxTimeoutSeconds > 3600) throw new PaywallConfigError('maxTimeoutSeconds: 10 to 3600.');
  return { scheme: 'exact', network: t.network, amount, asset: t.asset, payTo: o.payTo, maxTimeoutSeconds, extra: { name: t.name, version: t.version } };
}

/** USDC on Base (8453), signed authorization (EIP-3009). */
export const usdcOnBase = (o: PriceOptions): PaymentRequirements => build(USDC_BASE, o);
/** USDG on Robinhood Chain (4663), signed authorization (EIP-3009). */
export const usdgOnRobinhood = (o: PriceOptions): PaymentRequirements => build(USDG_ROBINHOOD, o);
/** USDC on Arbitrum One (42161), signed authorization (EIP-3009). The facilitator must serve 42161. */
export const usdcOnArbitrum = (o: PriceOptions): PaymentRequirements => build(USDC_ARBITRUM, o);
/** USDC on OP Mainnet (10), signed authorization (EIP-3009). The facilitator must serve 10. */
export const usdcOnOptimism = (o: PriceOptions): PaymentRequirements => build(USDC_OPTIMISM, o);
/** USDC on Unichain (130), signed authorization (EIP-3009). The facilitator must serve 130. */
export const usdcOnUnichain = (o: PriceOptions): PaymentRequirements => build(USDC_UNICHAIN, o);

/** The same requirement paid by an on-chain transfer proven by its hash (Omega agent wallets pay this way). */
export const directTransfer = (r: PaymentRequirements): PaymentRequirements => ({ ...r, extra: { ...r.extra, assetTransferMethod: 'direct-transfer' } });

/** Each requirement, plus its direct-transfer twin. */
export const withDirectTransfer = (rs: readonly PaymentRequirements[]): PaymentRequirements[] => [...rs, ...rs.filter((r) => r.extra.assetTransferMethod !== 'direct-transfer').map(directTransfer)];

/** USDC on Base and USDG on Robinhood Chain at the same price (and the direct-transfer twins unless `directTransfer: false`). */
export function acceptOmegaStablecoins(o: PriceOptions & { payToRobinhood?: string; directTransfer?: boolean }): PaymentRequirements[] {
  const both = [usdcOnBase(o), usdgOnRobinhood({ ...o, payTo: o.payToRobinhood ?? o.payTo })];
  return o.directTransfer === false ? both : withDirectTransfer(both);
}

export const methodOf = (r: { extra?: unknown }): TransferMethod => ((r.extra as { assetTransferMethod?: unknown } | undefined)?.assetTransferMethod === 'direct-transfer' ? 'direct-transfer' : 'eip3009');

/** Chain id of a network name, version 1 or 2 spelling (null: not one of ours). */
export function chainOfNetwork(n: unknown): number | null {
  if (typeof n !== 'string') return null;
  const s = n.trim().toLowerCase();
  if (s === 'base' || s === 'base-mainnet' || s === 'eip155:8453') return 8453;
  if (s === 'robinhood' || s === 'robinhood-chain' || s === 'robinhood-mainnet' || s === 'eip155:4663') return 4663;
  if (s === 'arbitrum' || s === 'arbitrum-one' || s === 'arbitrum-mainnet' || s === 'eip155:42161') return 42161;
  if (s === 'optimism' || s === 'optimism-mainnet' || s === 'op-mainnet' || s === 'eip155:10') return 10;
  if (s === 'unichain' || s === 'unichain-mainnet' || s === 'eip155:130') return 130;
  return null;
}

/** The version 1 shape of a requirement (network names, maxAmountRequired, resource fields). */
export function toV1(r: PaymentRequirements, resource: { url: string; description: string; mimeType: string }) {
  const id = chainOfNetwork(r.network);
  const v1Network = TOKENS.find((t) => t.chainId === id)?.v1Network ?? r.network;
  return { scheme: r.scheme, network: v1Network, maxAmountRequired: r.amount, resource: resource.url, description: resource.description, mimeType: resource.mimeType, payTo: r.payTo, maxTimeoutSeconds: r.maxTimeoutSeconds, asset: r.asset, extra: r.extra };
}
