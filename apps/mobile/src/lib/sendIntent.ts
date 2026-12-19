/**
 * Send intents for the Send tab (pure, tested in test/claims.test.ts and test/sendPlan.test.ts): amount checks, a
 * public ETH / token transfer, and the two steps of a stealth send (the payment to a fresh one-time address, then the
 * ERC-5564 announcement).
 *
 * Omega fee (PUBLIC_SEND / STEALTH_SEND), same rule as the browser extension: read live from the deployed fee table
 * (resolveOmegaFee), never guessed. While the live rate is 0 (or the send contract is not deployed) a send is a plain
 * transfer. Once it is above 0, the send goes through the Omega send contract, which takes the fee and passes the rest
 * on in the same transaction; a token send then needs an exact-amount permission for that contract first.
 * Nothing here signs or sends; the sign sheet simulates and signs each intent after the user's review.
 */
import { encodeFunctionData, erc20Abi, formatUnits, keccak256, type Hex } from 'viem';
import { buildExactApprovalTx, buildPublicSendViaOmega, feeDeadline, omegaFeeLine, type ResolvedOmegaFee } from '@omega/chain';
import { AmountError, parseUnits } from '@omega/domain';
import type { PreparedStealthSend, PreparedStealthSendViaOmega } from '@omega/sdk/stealth';
import type { TxIntent } from '../wallet/tx';

export type SendAsset = { symbol: 'ETH' } | { symbol: string; address: `0x${string}`; decimals: number };

const decimalsOf = (a: SendAsset) => ('address' in a ? a.decimals : 18);
const assetIdOf = (a: SendAsset) => ('address' in a ? `4663:${a.address}` : '4663:native');

/** Parses the typed amount. `held` = the balance read at one block (null = unknown, so no balance check). */
export function parseSendAmount(text: string, asset: SendAsset, held: bigint | null): { amount: bigint | null; error: string | null } {
  if (!text) return { amount: null, error: null };
  const decimals = decimalsOf(asset);
  let amount: bigint;
  try {
    amount = parseUnits(text, decimals, { locale: 'en' });
  } catch (e) {
    return { amount: null, error: e instanceof AmountError ? e.message : 'Invalid amount.' };
  }
  if (amount === 0n) return { amount, error: 'Enter an amount above zero.' };
  if (held !== null && amount > held) return { amount, error: `More than you have (${formatUnits(held, decimals)} ${asset.symbol}).` };
  return { amount, error: null };
}

function material(from: `0x${string}`, asset: SendAsset, amount: bigint, recipient: `0x${string}`, target: `0x${string}`, valueRaw: bigint, data?: Hex) {
  return {
    chainId: 4663,
    from: from.toLowerCase(),
    to: target.toLowerCase(),
    assetId: assetIdOf(asset),
    amountRaw: amount.toString(),
    valueRaw: valueRaw.toString(),
    recipient: recipient.toLowerCase(),
    ...(data ? { calldataHash: keccak256(data) } : {}),
  };
}

/** A plain public transfer on Robinhood Chain: ETH straight to the recipient, or the token's transfer(recipient, amount). */
export function publicSendIntent(from: `0x${string}`, recipient: `0x${string}`, asset: SendAsset, amount: bigint): TxIntent {
  if (amount <= 0n) throw new RangeError('amount must be positive');
  if (!('address' in asset)) return { chainId: 4663, from, to: recipient, value: amount, title: 'Send ETH', kind: 'transfer', material: material(from, asset, amount, recipient, recipient, amount) };
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [recipient, amount] });
  return { chainId: 4663, from, to: asset.address, data, value: 0n, title: `Send ${asset.symbol}`, kind: 'transfer', material: material(from, asset, amount, recipient, asset.address, 0n, data) };
}

/** Stealth send, step 1 of 2: the payment to the fresh one-time address. */
export function stealthPaymentIntent(from: `0x${string}`, prep: PreparedStealthSend, asset: SendAsset, amount: bigint): TxIntent {
  const t = prep.transferTx;
  return { chainId: 4663, from, to: t.to, data: t.data, value: t.value, title: 'Stealth send · 1 of 2', kind: 'transfer', material: material(from, asset, amount, prep.stealthAddress, t.to, t.value, t.data) };
}

/** Stealth send, step 2 of 2: the public announcement so the recipient can find the payment. Moves no money. */
export function stealthAnnounceIntent(from: `0x${string}`, prep: PreparedStealthSend): TxIntent {
  const a = prep.announceTx;
  return { chainId: 4663, from, to: a.to, data: a.data, value: a.value, title: 'Stealth send · 2 of 2', kind: 'transfer', material: { chainId: 4663, from: from.toLowerCase(), to: a.to.toLowerCase(), assetId: '4663:native', amountRaw: '0', valueRaw: a.value.toString(), calldataHash: keccak256(a.data) } };
}

// ------------------------------------------------------------------------------------------------ Omega fee on sends

/** The live fee read the plan needs (a resolveOmegaFee result). */
export type SendFee = Pick<ResolvedOmegaFee, 'deployed' | 'bps' | 'charger'>;

/** The Omega send contract to go through, or null for a plain transfer (rate 0 or not deployed). */
export function sendFeeCharger(fee: SendFee, product: 'PUBLIC_SEND' | 'STEALTH_SEND', amount: bigint): `0x${string}` | null {
  const line = omegaFeeLine({ product, amount, bps: fee.bps, deployed: fee.deployed });
  if (!line.charged) return null;
  if (!fee.charger) throw new Error('The Omega send contract is not known on this network, so this send cannot run.');
  return fee.charger;
}

/** Exact-amount permission for the Omega send contract to move this token (never unlimited). */
export function sendApprovalIntent(from: `0x${string}`, asset: Extract<SendAsset, { address: `0x${string}` }>, amount: bigint, spender: `0x${string}`): TxIntent {
  const a = buildExactApprovalTx(asset.address, spender, amount);
  return { chainId: 4663, from, to: a.to, data: a.data, value: 0n, title: `Allow exactly this ${asset.symbol}`, kind: 'approve', material: material(from, asset, amount, spender, a.to, 0n, a.data) };
}

/**
 * Public send with the live Omega fee, as the extension builds it. Returns the steps to sign in order: an exact
 * permission first when a token goes through the Omega send contract and `allowance` (to that contract) is short,
 * otherwise the send itself. After the permission is confirmed, plan again with the new allowance.
 */
export function planPublicSend(from: `0x${string}`, recipient: `0x${string}`, asset: SendAsset, amount: bigint, fee: SendFee, allowance?: bigint, nowMs = Date.now()): { step: 'approve' | 'send'; intent: TxIntent; viaOmega: boolean } {
  if (amount <= 0n) throw new RangeError('amount must be positive');
  const router = sendFeeCharger(fee, 'PUBLIC_SEND', amount);
  if (!router) return { step: 'send', intent: publicSendIntent(from, recipient, asset, amount), viaOmega: false };
  const token = 'address' in asset ? asset : null;
  if (token && (allowance ?? 0n) < amount) return { step: 'approve', intent: sendApprovalIntent(from, token, amount, router), viaOmega: true };
  const c = buildPublicSendViaOmega(4663, router, { asset: token ? token.address : null, amount, to: recipient, maxFeeBps: fee.bps, deadline: feeDeadline(nowMs) });
  return { step: 'send', intent: { chainId: 4663, from, to: c.to, data: c.data, value: c.value, title: `Send ${asset.symbol}`, kind: 'transfer', material: material(from, asset, amount, recipient, c.to, c.value, c.data) }, viaOmega: true };
}

/** Stealth send through the Omega send contract: one transaction pays the fresh address and announces it. */
export function stealthViaOmegaIntent(from: `0x${string}`, prep: PreparedStealthSendViaOmega, asset: SendAsset, amount: bigint): TxIntent {
  const t = prep.sendTx;
  return { chainId: 4663, from, to: t.to, data: t.data, value: t.value, title: 'Stealth send', kind: 'transfer', material: material(from, asset, amount, prep.stealthAddress, t.to, t.value, t.data) };
}
