/** Sign steps for the review screens (no React): a raw transaction plus the reviewed material, as the sign sheet takes it. */
import { keccak256 } from 'viem';
import type { TxIntent } from '../wallet/tx';

export interface SignStep {
  title: string;
  intent: TxIntent;
}

/** Build a sign step from a raw transaction and the reviewed material (fingerprint and value filled in). */
export function stepFrom(title: string, kind: TxIntent['kind'], from: `0x${string}`, tx: { chainId: number; to: `0x${string}`; data: `0x${string}`; value: bigint }, base: Omit<TxIntent['material'], 'to' | 'valueRaw' | 'calldataHash' | 'from'>): SignStep {
  return { title, intent: { chainId: tx.chainId, from, to: tx.to, data: tx.data, value: tx.value, title, kind, material: { ...base, from: from.toLowerCase(), to: tx.to.toLowerCase(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data) } } };
}
