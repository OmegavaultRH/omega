/**
 * Send intents for the Send tab (pure, tested in test/claims.test.ts): amount checks, a public ETH / token transfer,
 * and the two steps of a stealth send (the payment to a fresh one-time address, then the ERC-5564 announcement).
 * Nothing here signs or sends; the sign sheet simulates and signs each intent after the user's review.
 */
import { encodeFunctionData, erc20Abi, formatUnits, keccak256, type Hex } from 'viem';
import { AmountError, parseUnits } from '@omega/domain';
import type { PreparedStealthSend } from '@omega/sdk/stealth';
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
