/**
 * OP Stack fees (Base). Every OP Stack transaction pays its execution fee plus a fee for posting its data to Ethereum,
 * charged by the protocol and estimated by the GasPriceOracle predeploy. A fee estimate on these chains that leaves the
 * data fee out is too low, so "Max" would leave too little for the fee.
 */
import { estimateL1Fee } from 'viem/op-stack';
import type { Hex } from 'viem';
import type { ReadClient } from './read.ts';

/** GasPriceOracle predeploy, the same address on every OP Stack chain (bytecode present on Base, read 2026-12-20). */
export const OP_STACK_GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F' as const;

export const isOpStack = (rc: ReadClient): boolean => rc.chain.finality.kind === 'op_stack';

/** The Ethereum data fee for this transaction, or 0 on chains that have none. */
export async function opStackDataFee(rc: ReadClient, from: `0x${string}`, tx: { to: `0x${string}`; data?: Hex; value?: bigint }): Promise<bigint> {
  if (!isOpStack(rc)) return 0n;
  return estimateL1Fee(rc.client, { account: from, to: tx.to, ...(tx.data && tx.data !== '0x' ? { data: tx.data } : {}), value: tx.value ?? 0n, chain: null, gasPriceOracleAddress: OP_STACK_GAS_PRICE_ORACLE });
}
