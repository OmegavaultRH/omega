/**
 * Token helpers for the pictures next to tokens (pure, unit-tested in src/test/tokenLogos.test.ts).
 *
 * Pictures: verified logos ship inside the extension (packages/tokens/logos → dist/token-logos/, same origin, no
 * third-party request). A token that is not on the verified list may show its creator's picture, but only through the
 * Omega server (api.omegavault.tech), which re-encodes it; it is marked "from the creator · not verified". A token
 * whose name or symbol copies a verified one gets a warning sign instead of a picture. Everything else gets a pattern
 * made from its address. The contract address stays printed next to every token.
 */
import { decodeFunctionData, erc20Abi, maxUint256 } from 'viem';
import { verifiedToken } from '@omega/tokens/list';
import { tokensFor } from './chain.ts';

/** Production Omega API (creator pictures). Dev/e2e builds may point it at a local server (scripts/build.mjs). */
export const OMEGA_API_BASE = 'https://api.omegavault.tech';
/** Where the build puts packages/tokens/logos (served from the extension's own origin). */
export const EXT_LOGO_BASE = '/token-logos/';

export interface TokenRefLite {
  chainId: number;
  /** Lower-case 0x address or 'native'. */
  address: string;
  symbol?: string;
  name?: string;
  decimals?: number;
  /** On the extension's own registry (ETH, WETH, USDG, $OMEGA): never treated as a look-alike. */
  trusted: boolean;
}

/** Registry or verified-list facts for an exact (chain, address). Never by symbol. */
export function knownToken(chainId: number, address: string): TokenRefLite | null {
  const a = address === 'native' ? 'native' : address.toLowerCase();
  const reg = tokensFor(chainId).find((t) => t.address.toLowerCase() === a);
  if (reg) return { chainId, address: a, symbol: reg.symbol, name: reg.name, decimals: reg.decimals, trusted: true };
  const v = verifiedToken(chainId, a);
  if (v) return { chainId, address: a, symbol: v.symbol, name: v.name, decimals: v.decimals, trusted: false };
  return null;
}

/** `4663:native` / `4663:0x…` (job material assetId) → a token reference. */
export function tokenFromAssetId(id: string | undefined): TokenRefLite | null {
  const m = /^(\d{1,12}):(native|0x[0-9a-fA-F]{40})$/.exec(id ?? '');
  if (!m) return null;
  const chainId = Number(m[1]);
  const address = m[2]!.toLowerCase();
  return knownToken(chainId, address) ?? { chainId, address, trusted: false };
}

/** Tokens a reviewed job moves: its asset, plus the token it buys (swaps record it as display.assetOut). */
export function jobTokens(material: { assetId?: string }, display: Record<string, string> | undefined): TokenRefLite[] {
  const out: TokenRefLite[] = [];
  for (const id of [material.assetId, display?.assetOut]) {
    const t = tokenFromAssetId(id);
    if (t && !out.some((x) => x.chainId === t.chainId && x.address === t.address)) out.push(t);
  }
  return out;
}

export type TokenCall =
  | { action: 'approve'; token: string; spender: string; amount: bigint }
  | { action: 'increaseAllowance'; token: string; spender: string; amount: bigint }
  | { action: 'transfer'; token: string; to: string; amount: bigint }
  | { action: 'transferFrom'; token: string; from: string; to: string; amount: bigint };

const increaseAllowanceAbi = [{ type: 'function', name: 'increaseAllowance', stateMutability: 'nonpayable', inputs: [{ name: 'spender', type: 'address' }, { name: 'addedValue', type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const;

/**
 * A transaction that calls a token contract directly (ERC-20 approve / increaseAllowance / transfer / transferFrom):
 * the token is `tx.to`. Anything else → null. Decoding a selector says what the call is named, not what the contract
 * does; the screening above still decides the warnings.
 */
export function tokenCallOf(tx: { to?: string | null; data?: string | null }): TokenCall | null {
  if (!tx.to || !/^0x[0-9a-fA-F]{40}$/.test(tx.to) || !tx.data || tx.data.length < 10) return null;
  const token = tx.to.toLowerCase();
  const data = tx.data as `0x${string}`;
  try {
    if (data.slice(0, 10).toLowerCase() === '0x39509351') {
      const d = decodeFunctionData({ abi: increaseAllowanceAbi, data });
      return { action: 'increaseAllowance', token, spender: d.args[0].toLowerCase(), amount: d.args[1] };
    }
    const d = decodeFunctionData({ abi: erc20Abi, data });
    if (d.functionName === 'approve') return { action: 'approve', token, spender: d.args[0].toLowerCase(), amount: d.args[1] };
    if (d.functionName === 'transfer') return { action: 'transfer', token, to: d.args[0].toLowerCase(), amount: d.args[1] };
    if (d.functionName === 'transferFrom') return { action: 'transferFrom', token, from: d.args[0].toLowerCase(), to: d.args[1].toLowerCase(), amount: d.args[2] };
  } catch {
    return null;
  }
  return null;
}

/** Amount text for a token call: "Unlimited", a decimal with the symbol, or base units when decimals are unknown. */
export function tokenAmountText(amount: bigint, decimals: number | undefined, symbol: string | undefined): string {
  if (amount === maxUint256) return 'Unlimited (every token you have, now and later)';
  if (decimals === undefined) return `${amount.toString()} base units`;
  const base = 10n ** BigInt(decimals);
  const frac = (amount % base).toString().padStart(decimals, '0').replace(/0+$/, '').slice(0, 8);
  return `${(amount / base).toLocaleString('en-US')}${frac ? `.${frac}` : ''}${symbol ? ` ${symbol}` : ''}`;
}
