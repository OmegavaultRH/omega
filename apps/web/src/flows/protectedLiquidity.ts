/**
 * Protected liquidity (docs/protected-liquidity.md): build an LP_WITHDRAW (vault action type 10) request for a Uniswap v3
 * position NFT held by an OMEGA vault, and lay out the exact terms the device key will sign.
 *
 * "Protected" means only this: removing liquidity, collecting fees, burning or moving the position needs the vault's
 * post-quantum (ML-DSA-65) device signature. It is not protection from impermanent loss, price moves, MEV, pool or
 * token failures, and nothing about the position is hidden.
 *
 * The request binds, under one signature, nonce, expiry and the chain/vault domain: position manager, tokenId,
 * recipient (this vault or an explicit address), and the terms hash of liquidity, amount0Min, amount1Min, deadline,
 * amount0Max, amount1Max and burn. The vault refuses any other terms (TermsMismatch), recipient 0 or the position
 * manager itself, and decreaseLiquidity / collect / burn through EXECUTE.
 */
import { getAddress, isAddress, type Hex } from 'viem';
import {
  LP_COLLECT_ALL, buildLpWithdrawAction, describeLpWithdraw, lpTermsHash, vaultAuthDigest, type LpWithdrawTerms, type VaultAction,
} from '@omega/crypto';
import { UNISWAP_V3_DEPLOYMENTS } from '@omega/chain';

export type LpExitMode = 'full_exit' | 'collect_fees' | 'partial';

export interface LpRequestInput {
  chainId: number;
  vault: string;
  deviceKeyHash: string;
  tokenId: string;
  mode: LpExitMode;
  /** Liquidity units to remove (full exit: the position's whole liquidity; partial: part of it). */
  liquidity: string;
  /** Minimum token0 / token1 from the decrease (base units). Required when liquidity is removed. */
  amount0Min: string;
  amount1Min: string;
  /** Empty = this vault (proceeds stay protected). */
  recipient: string;
  nonce: string;
  nowSeconds: bigint;
  /** Authorization lifetime; the decrease deadline is the same instant. Default 15 min (key-lifecycle §4). */
  ttlSeconds?: bigint;
  positionManager?: string;
}

export interface LpRequest {
  action: VaultAction;
  terms: LpWithdrawTerms;
  termsHash: Hex;
  digest: Hex;
  description: string;
  /** Rows for the review screen: label, exact value, plain-language meaning. */
  rows: { label: string; value: string; note: string }[];
  recipientIsVault: boolean;
}

export const DEFAULT_LP_TTL = 900n;

const uint = (s: string, what: string): bigint => {
  const t = s.trim();
  if (!/^\d+$/.test(t)) throw new Error(`${what} must be a whole number (base units)`);
  return BigInt(t);
};

export function positionManagerFor(chainId: number): `0x${string}` | null {
  return UNISWAP_V3_DEPLOYMENTS[chainId]?.positionManager ?? null;
}

export function lpTermsFor(mode: LpExitMode, liquidity: bigint, min0: bigint, min1: bigint, deadline: bigint): LpWithdrawTerms {
  switch (mode) {
    case 'collect_fees':
      return { liquidity: 0n, amount0Min: 0n, amount1Min: 0n, deadline: 0n, amount0Max: LP_COLLECT_ALL, amount1Max: LP_COLLECT_ALL, burn: false };
    case 'partial':
      return { liquidity, amount0Min: min0, amount1Min: min1, deadline, amount0Max: LP_COLLECT_ALL, amount1Max: LP_COLLECT_ALL, burn: false };
    case 'full_exit':
      return { liquidity, amount0Min: min0, amount1Min: min1, deadline, amount0Max: LP_COLLECT_ALL, amount1Max: LP_COLLECT_ALL, burn: true };
  }
}

/** Builds and validates the request. Throws an Error with a user-facing message on any invalid input. */
export function buildLpRequest(i: LpRequestInput): LpRequest {
  if (!isAddress(i.vault)) throw new Error('vault address is required');
  if (!/^0x[0-9a-fA-F]{64}$/.test(i.deviceKeyHash)) throw new Error('device key hash is required');
  const npm = i.positionManager ?? positionManagerFor(i.chainId);
  if (!npm || !isAddress(npm)) throw new Error(`no Uniswap v3 position manager is known for chain ${i.chainId}`);
  const vault = getAddress(i.vault);
  const recipient = i.recipient.trim() === '' ? vault : i.recipient.trim();
  if (!isAddress(recipient)) throw new Error('recipient must be an address, or empty for this vault');
  const tokenId = uint(i.tokenId, 'position id');
  const nonce = uint(i.nonce, 'nonce');
  const expiry = i.nowSeconds + (i.ttlSeconds ?? DEFAULT_LP_TTL);
  const removes = i.mode !== 'collect_fees';
  const liquidity = removes ? uint(i.liquidity, 'liquidity') : 0n;
  if (removes && liquidity === 0n) throw new Error('liquidity to remove must be greater than 0');
  const min0 = removes ? uint(i.amount0Min, 'minimum token0') : 0n;
  const min1 = removes ? uint(i.amount1Min, 'minimum token1') : 0n;
  const terms = lpTermsFor(i.mode, liquidity, min0, min1, removes ? expiry : 0n);
  const action = buildLpWithdrawAction(
    { deviceKeyHash: i.deviceKeyHash as Hex, positionManager: npm.toLowerCase() as Hex, tokenId, recipient: getAddress(recipient), terms, nonce, expiry },
    { domain: { chainId: i.chainId, vault }, nowSeconds: i.nowSeconds },
  );
  const domain = { chainId: i.chainId, vault };
  const recipientIsVault = getAddress(recipient) === vault;
  const all = (v: bigint) => (v === LP_COLLECT_ALL ? 'everything owed (uint128 max)' : v.toString());
  const rows: LpRequest['rows'] = [
    { label: 'Action', value: 'LP_WITHDRAW (vault action type 10)', note: 'Only this vault, with your device signature, can run it.' },
    { label: 'Position manager', value: `${npm} (Uniswap v3 NonfungiblePositionManager)`, note: 'Signed. Any other contract makes the signature invalid.' },
    { label: 'Position id', value: tokenId.toString(), note: 'Signed. The vault must own this position NFT.' },
    { label: 'Remove liquidity', value: liquidity === 0n ? 'none' : liquidity.toString(), note: liquidity === 0n ? 'Principal stays in the pool.' : 'decreaseLiquidity on exactly this amount.' },
    { label: 'Minimum token0 / token1', value: liquidity === 0n ? 'not applicable' : `${min0} / ${min1}`, note: 'The pool call reverts if it would return less (slippage floor).' },
    { label: 'Decrease deadline', value: liquidity === 0n ? 'not applicable' : `${terms.deadline} (unix s)`, note: 'Never later than the authorization expiry.' },
    { label: 'Collect', value: `token0 ${all(terms.amount0Max)}, token1 ${all(terms.amount1Max)}`, note: 'Principal released by the decrease plus uncollected fees.' },
    { label: 'Proceeds to', value: recipientIsVault ? `${vault} (this vault)` : getAddress(recipient), note: recipientIsVault ? 'Tokens stay protected in the vault.' : 'An explicit address you sign for; it is not protected by the vault.' },
    { label: 'Burn position NFT', value: terms.burn ? 'yes, after collecting' : 'no', note: terms.burn ? 'Only possible when nothing is left in the position.' : 'The position stays in the vault.' },
    { label: 'Nonce', value: nonce.toString(), note: 'Single use. A second submission is refused.' },
    { label: 'Expires', value: `${expiry} (unix s)`, note: 'After this the signature is refused.' },
    { label: 'Chain / vault domain', value: `${i.chainId} / ${vault}`, note: 'The signature is invalid on any other chain or vault.' },
  ];
  return { action, terms, termsHash: lpTermsHash(terms), digest: vaultAuthDigest(domain, action), description: describeLpWithdraw(domain, action, terms), rows, recipientIsVault };
}
