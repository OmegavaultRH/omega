/**
 * Privacy-pool transactions the phone wallet sends itself (deposit, its exact token allowance, a withdrawal sent from
 * the wallet, an emergency exit), as TxIntents for the wallet's normal review-and-sign sheet (src/ui/sign.tsx: simulate,
 * screening, hold to sign, broadcast, Activity). Same calls and review lines as the extension (apps/extension/src/ui/
 * privacy/jobs.ts). Nothing here signs.
 */
import { encodeFunctionData, formatUnits, getAddress, keccak256, parseAbi, type Address, type Hex } from 'viem';
import { NATIVE, POOL_ABI, type Note, type PoolInfo } from '@omega/privacy';
import { AmountError, parseUnits } from '@omega/domain';
import type { TxIntent } from '../wallet/tx';

const ERC20_APPROVE = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);

export interface PrivacyIntent {
  intent: TxIntent;
  /** Plain-language rows shown above the technical review. */
  summary: { label: string; value: string; strong?: boolean }[];
}

export const assetIdOf = (chainId: number, pool: Pick<PoolInfo, 'asset'>) => (pool.asset === NATIVE ? `${chainId}:native` : `${chainId}:${pool.asset.toLowerCase()}`);

/** "0.25 ETH" with at most 6 decimals shown. */
export function poolAmount(raw: bigint | string, pool: Pick<PoolInfo, 'decimals' | 'symbol'>): string {
  const s = formatUnits(BigInt(raw), pool.decimals);
  const [i, f = ''] = s.split('.');
  const frac = f.slice(0, 6).replace(/0+$/, '');
  return `${i}${frac ? `.${frac}` : ''} ${pool.symbol}`;
}

/** An amount typed for `pool` ("0.25"), in base units, or why it can't be used. */
export function parsePoolAmount(text: string, pool: Pick<PoolInfo, 'decimals'>, max?: bigint): { amount: bigint | null; error: string | null } {
  if (!text.trim()) return { amount: null, error: null };
  let amount: bigint;
  try {
    amount = parseUnits(text.trim(), pool.decimals, { locale: 'en' });
  } catch (e) {
    return { amount: null, error: e instanceof AmountError ? e.message : 'Invalid amount.' };
  }
  if (amount === 0n) return { amount, error: 'Enter an amount above zero.' };
  if (max !== undefined && amount > max) return { amount, error: 'More than this note holds.' };
  return { amount, error: null };
}

/** Value the note will hold after the pool's deposit fee (what becomes private balance). */
export const afterDepositFee = (amount: bigint, pool: Pick<PoolInfo, 'vettingFeeBps'>) => amount - (amount * BigInt(pool.vettingFeeBps)) / 10_000n;

function intent(chainId: number, kind: TxIntent['kind'], title: string, from: Address, to: Address, data: Hex, value: bigint, assetId: string, amountRaw: bigint, recipient?: Address): TxIntent {
  return {
    chainId,
    from: getAddress(from),
    to: getAddress(to),
    data,
    value,
    title,
    kind,
    material: { chainId, from: from.toLowerCase(), to: to.toLowerCase(), assetId, amountRaw: amountRaw.toString(), valueRaw: value.toString(), calldataHash: keccak256(data), ...(recipient ? { recipient: recipient.toLowerCase() } : {}) },
  };
}

/** ERC-20 pools: let the pool take exactly `amount` (the deposit pulls it). Never unlimited. */
export function approveIntent(chainId: number, from: Address, pool: PoolInfo, amount: bigint): PrivacyIntent {
  const data = encodeFunctionData({ abi: ERC20_APPROVE, functionName: 'approve', args: [pool.address, amount] });
  return {
    intent: intent(chainId, 'approve', `Allow exactly ${poolAmount(amount, pool)} for the pool`, from, pool.asset, data, 0n, assetIdOf(chainId, pool), amount, pool.address),
    summary: [
      { label: 'Permission', value: `${pool.label} may take exactly ${poolAmount(amount, pool)}, never more`, strong: true },
      { label: 'Next', value: 'Then the deposit itself' },
    ],
  };
}

/** pool.deposit(asset, amount, precommitment). The note is sealed as `pending` before this intent exists. */
export function depositIntent(chainId: number, from: Address, pool: PoolInfo, note: Pick<Note, 'precommitment'>, amount: bigint): PrivacyIntent {
  const native = pool.asset === NATIVE;
  const data = encodeFunctionData({ abi: POOL_ABI, functionName: 'deposit', args: [pool.asset, amount, BigInt(note.precommitment)] });
  return {
    intent: intent(chainId, 'privacy_deposit', `Deposit ${poolAmount(amount, pool)} into the ${pool.label}`, from, pool.address, data, native ? amount : 0n, assetIdOf(chainId, pool), amount),
    summary: [
      { label: 'You put in', value: poolAmount(amount, pool), strong: true },
      { label: 'Private balance after the pool fee', value: poolAmount(afterDepositFee(amount, pool), pool) },
      { label: 'Pool deposit fee', value: `${(pool.vettingFeeBps / 100).toFixed(2)}% (kept by the pool, then sent to Omega's fee collector)` },
      { label: 'Public', value: 'Your account, the pool and the amount. Which later withdrawal uses this money stays private.' },
    ],
  };
}

/** The proved withdrawal, sent from this wallet (no relayer; Quantum Privacy Pool notes always go this way). */
export function selfWithdrawIntent(chainId: number, from: Address, pool: PoolInfo, call: { to: Address; data: Hex }, withdrawn: bigint, recipient: Address): PrivacyIntent {
  return {
    intent: intent(chainId, 'privacy_withdraw', `Withdraw ${poolAmount(withdrawn, pool)} privately`, from, call.to, call.data, 0n, assetIdOf(chainId, pool), withdrawn, recipient),
    summary: [
      { label: 'Goes to', value: getAddress(recipient), strong: true },
      { label: 'Amount', value: poolAmount(withdrawn, pool) },
      { label: 'Sent by', value: 'This wallet. The withdrawal shows this account as the sender, which links it to the withdrawal.' },
    ],
  };
}

/** Emergency exit (ragequit): public, the whole note back to the account that put it in. */
export function exitIntent(chainId: number, from: Address, pool: PoolInfo, call: { to: Address; data: Hex }, value: bigint): PrivacyIntent {
  return {
    intent: intent(chainId, 'privacy_withdraw', `Emergency exit ${poolAmount(value, pool)}`, from, call.to, call.data, 0n, assetIdOf(chainId, pool), value, from),
    summary: [
      { label: 'Back to', value: `${getAddress(from)} (this account)`, strong: true },
      { label: 'Amount', value: poolAmount(value, pool) },
      { label: 'Public', value: 'An emergency exit shows that this deposit and this exit belong together. It needs no approval from the pool.' },
    ],
  };
}
