/**
 * Pool reads for shielded actions (public data): the state tree's leaves in insertion order, the pool's SCOPE, the
 * user's own leaf after a deposit or an action, and spent checks. Logs are read over the bounded range since the
 * deployment block of the local devnet; every leaf is a Deposited commitment or a Withdrawn change commitment.
 */
import { decodeEventLog, getAddress, type Address, type Hex, type Log, type TransactionReceipt } from 'viem';
import { UNISWAP_V3_DEPLOYMENTS, type ReadClient } from '@omega/chain';
import { EXIT_ABI, POOL_ABI } from './actions.ts';
import { commitmentOf, nullifierHashOf, type Note } from './notes.ts';

const NO_LEAF = 2 ** 32 - 1;

export interface PoolTree {
  leaves: bigint[];
  /** Deposited events (anonymity-set size for the review). */
  deposits: number;
  block: bigint;
}

export async function readPoolTree(rc: ReadClient, pool: Address, fromBlock: bigint): Promise<PoolTree> {
  // cacheTime 0: viem otherwise reuses a block number up to 4 s old, which would cut off a deposit that just landed.
  const block = await rc.client.getBlockNumber({ cacheTime: 0 });
  const logs = await getLogsChunked(rc, pool, fromBlock, block);
  const byIndex = new Map<number, bigint>();
  let deposits = 0;
  for (const l of logs) {
    const ev = decodePool(l);
    if (!ev) continue;
    if (ev.eventName === 'Deposited') {
      deposits++;
      byIndex.set(Number(ev.args.leafIndex), ev.args.commitment);
    } else if (ev.eventName === 'Withdrawn' && Number(ev.args.leafIndex) !== NO_LEAF && ev.args.newCommitment !== 0n) {
      byIndex.set(Number(ev.args.leafIndex), ev.args.newCommitment);
    }
  }
  const leaves: bigint[] = [];
  for (let i = 0; i < byIndex.size; i++) {
    const v = byIndex.get(i);
    if (v === undefined) throw new Error(`pool tree has a gap at leaf ${i}: the log range is incomplete`);
    leaves.push(v);
  }
  return { leaves, deposits, block };
}

/**
 * eth_getLogs for one address over [from, to]. Some RPCs refuse wide ranges: on an error the range is split in halves
 * (down to 2,000 blocks) and read piece by piece, in order.
 */
export async function getLogsChunked(rc: ReadClient, address: Address, fromBlock: bigint, toBlock: bigint, minSpan = 2_000n): Promise<Log[]> {
  if (toBlock < fromBlock) return [];
  try {
    return (await rc.client.getLogs({ address, fromBlock, toBlock })) as Log[];
  } catch (e) {
    if (toBlock - fromBlock < minSpan) throw e;
    const mid = fromBlock + (toBlock - fromBlock) / 2n;
    return [...(await getLogsChunked(rc, address, fromBlock, mid, minSpan)), ...(await getLogsChunked(rc, address, mid + 1n, toBlock, minSpan))];
  }
}

/** Labels of every deposit into `pool`, in deposit order (public data). */
export async function depositLabels(rc: ReadClient, pool: Address, fromBlock: bigint): Promise<bigint[]> {
  const block = await rc.client.getBlockNumber({ cacheTime: 0 });
  const out: bigint[] = [];
  for (const l of await getLogsChunked(rc, pool, fromBlock, block)) {
    const ev = decodePool(l);
    if (ev?.eventName === 'Deposited') out.push(ev.args.label);
  }
  return out;
}

export const readAspRoot = (rc: ReadClient, pool: Address) => rc.client.readContract({ address: pool, abi: POOL_ABI, functionName: 'aspRoot' });

function decodePool(l: Pick<Log, 'data' | 'topics'>) {
  try {
    return decodeEventLog({ abi: POOL_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
  } catch {
    return null;
  }
}

export const readScope = (rc: ReadClient, pool: Address) => rc.client.readContract({ address: pool, abi: POOL_ABI, functionName: 'SCOPE' });

/** The Deposited event in `receipt` (on `pool`) for `precommitment`: label, leaf, value, commitment, depositor. */
export function findDeposit(receipt: Pick<TransactionReceipt, 'logs'>, pool: Address, precommitment: bigint) {
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== pool.toLowerCase()) continue;
    const ev = decodePool(l);
    if (ev?.eventName === 'Deposited' && ev.args.precommitment === precommitment) {
      return { label: ev.args.label, leafIndex: Number(ev.args.leafIndex), value: ev.args.value, commitment: ev.args.commitment, depositor: getAddress(ev.args.depositor) };
    }
  }
  return null;
}

/** The change leaf a withdrawal inserted (Withdrawn.newCommitment, its leaf index). */
export function findChange(receipt: Pick<TransactionReceipt, 'logs'>, pool: Address, nullifierHash: bigint) {
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== pool.toLowerCase()) continue;
    const ev = decodePool(l);
    if (ev?.eventName === 'Withdrawn' && ev.args.nullifierHash === nullifierHash) {
      return { newCommitment: ev.args.newCommitment, leafIndex: Number(ev.args.leafIndex), withdrawn: ev.args.withdrawnValue, relayFee: ev.args.relayFee };
    }
  }
  return null;
}

/** Search a pool's history for a deposit with this precommitment (incoming notes for a receive code). */
export async function scanForPrecommitment(rc: ReadClient, pool: Address, fromBlock: bigint, precommitment: bigint) {
  const logs = await getLogsChunked(rc, pool, fromBlock, await rc.client.getBlockNumber({ cacheTime: 0 }));
  for (const l of logs) {
    const ev = decodePool(l);
    if (ev?.eventName === 'Deposited' && ev.args.precommitment === precommitment) {
      return { label: ev.args.label, leafIndex: Number(ev.args.leafIndex), value: ev.args.value, commitment: ev.args.commitment, depositor: getAddress(ev.args.depositor), txHash: l.transactionHash as Hex };
    }
  }
  return null;
}

/** Search a pool's history for the withdrawal that spent `nullifierHash`: its change leaf and transaction. */
export async function scanForWithdrawal(rc: ReadClient, pool: Address, fromBlock: bigint, nullifierHash: bigint) {
  const logs = await getLogsChunked(rc, pool, fromBlock, await rc.client.getBlockNumber({ cacheTime: 0 }));
  for (const l of logs) {
    const ev = decodePool(l);
    if (ev?.eventName === 'Withdrawn' && ev.args.nullifierHash === nullifierHash) {
      return { newCommitment: ev.args.newCommitment, leafIndex: Number(ev.args.leafIndex), withdrawn: ev.args.withdrawnValue, txHash: l.transactionHash as Hex };
    }
    if (ev?.eventName === 'Ragequit' && ev.args.nullifierHash === nullifierHash) return { newCommitment: 0n, leafIndex: NO_LEAF, withdrawn: ev.args.value, txHash: l.transactionHash as Hex, ragequit: true as const };
  }
  return null;
}

export async function isNoteSpent(rc: ReadClient, n: Note): Promise<boolean> {
  return rc.client.readContract({ address: n.pool as Address, abi: POOL_ABI, functionName: 'spentNullifiers', args: [nullifierHashOf(BigInt(n.nullifier))] });
}

export function exitEvent(receipt: Pick<TransactionReceipt, 'logs'>) {
  for (const l of receipt.logs) {
    try {
      const ev = decodeEventLog({ abi: EXIT_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (ev.eventName === 'ExitRagequit') return ev.args;
    } catch {
      /* other events */
    }
  }
  return null;
}

/** Sanity check that a recorded note matches its leaf commitment. */
export const leafMatches = (n: Note) => !!n.label && !!n.commitment && commitmentOf(BigInt(n.value), BigInt(n.label), BigInt(n.precommitment)).toString() === n.commitment;

const QUOTER_V2_ABI = [
  {
    type: 'function',
    name: 'quoteExactInputSingle',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'params', type: 'tuple', components: [{ name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'amountIn', type: 'uint256' }, { name: 'fee', type: 'uint24' }, { name: 'sqrtPriceLimitX96', type: 'uint160' }] }],
    outputs: [{ name: 'amountOut', type: 'uint256' }, { name: 'sqrtPriceX96After', type: 'uint160' }, { name: 'initializedTicksCrossed', type: 'uint32' }, { name: 'gasEstimate', type: 'uint256' }],
  },
] as const;

/**
 * Current Uniswap v3 price for a shielded swap (QuoterV2, read only): what `amountIn` of the note's asset buys after the
 * Omega fee (`feeBps`, taken before the swap). Native ETH is quoted as WETH, as the adapter wraps it.
 */
export async function quoteShieldedSwap(rc: ReadClient, chainId: number, p: { assetIn: Address; assetOut: Address; amountIn: bigint; poolFee: number; feeBps: number }): Promise<bigint> {
  const d = UNISWAP_V3_DEPLOYMENTS[chainId];
  if (!d) throw new Error('No Uniswap v3 on this network.');
  const zero = '0x0000000000000000000000000000000000000000';
  const tin = p.assetIn.toLowerCase() === zero ? d.weth : p.assetIn;
  const tout = p.assetOut.toLowerCase() === zero ? d.weth : p.assetOut;
  const amount = (p.amountIn * BigInt(10_000 - p.feeBps)) / 10_000n;
  const { result } = await rc.client.simulateContract({ address: getAddress(d.quoterV2), abi: QUOTER_V2_ABI, functionName: 'quoteExactInputSingle', args: [{ tokenIn: getAddress(tin), tokenOut: getAddress(tout), amountIn: amount, fee: p.poolFee, sqrtPriceLimitX96: 0n }] });
  return result[0];
}
