/**
 * Base reads of the keeper: the forwarder's pinned configuration, sink / collector / forwarder balances, and the
 * open FeeCollector receipts. Receipts are found two ways: every OmegaFeeSink receipt is enumerable from the sink's
 * `flushCount` (receiptId = keccak256(abi.encode("OMEGA_FEE_SINK_V1", chainid, sink, n))), so sink fees never depend
 * on log scanning; other products (the shielded swap fee adapter) are found from FeeReceived logs.
 */
import { decodeEventLog, encodeAbiParameters, getAbiItem, getAddress, keccak256, type Address, type Hex, type PublicClient } from 'viem';
import { ACROSS_SPOKE_POOL_ABI, bytes32ToAddress } from '@omega/chain';
import { ERC20_BALANCE_ABI, FEE_COLLECTOR_ABI, FEE_SINK_ABI, FORWARDER_ABI } from './abi.ts';
import { BASE_CHAIN_ID, FEE_ASSETS, NATIVE, PINS, type BaseFeeContracts } from './config.ts';
import type { PendingReceipt } from './decide.ts';
import type { BridgeRecord, KeeperState } from './state.ts';

export interface ForwarderInfo {
  collector: Address;
  spokePool: Address;
  destinationChainId: number;
  destinationSink: Address;
  refundWindow: number;
  bounds: { maxBridgeFeeBps: number; maxFillWindow: number; maxQuoteAge: number };
  outputTokenFor: Record<string, Address>;
}

/** Read the forwarder's immutables and refuse to continue if any differs from the pins. */
export async function readForwarder(client: PublicClient, c: BaseFeeContracts): Promise<ForwarderInfo> {
  const r = <T>(functionName: string, args: readonly unknown[] = []) => client.readContract({ address: c.feeForwarder, abi: FORWARDER_ABI, functionName: functionName as never, args: args as never }) as Promise<T>;
  const [collector, spokePool, dst, sink, window, fee, fill, age, router] = await Promise.all([
    r<Address>('COLLECTOR'),
    r<Address>('SPOKE_POOL'),
    r<bigint>('DESTINATION_CHAIN_ID'),
    r<Address>('DESTINATION_SINK'),
    r<bigint>('REFUND_WINDOW'),
    r<number>('MAX_BRIDGE_FEE_BPS'),
    r<number>('MAX_FILL_WINDOW'),
    r<number>('MAX_QUOTE_AGE'),
    client.readContract({ address: c.feeCollector, abi: FEE_COLLECTOR_ABI, functionName: 'router' }),
  ]);
  const outputTokenFor: Record<string, Address> = {};
  for (const a of FEE_ASSETS) outputTokenFor[a.address.toLowerCase()] = getAddress(await r<Address>('outputTokenFor', [a.address]));
  const info: ForwarderInfo = {
    collector: getAddress(collector),
    spokePool: getAddress(spokePool),
    destinationChainId: Number(dst),
    destinationSink: getAddress(sink),
    refundWindow: Number(window),
    bounds: { maxBridgeFeeBps: Number(fee), maxFillWindow: Number(fill), maxQuoteAge: Number(age) },
    outputTokenFor,
  };
  const problems: string[] = [];
  if (info.collector !== c.feeCollector) problems.push(`forwarder collector ${info.collector} ≠ ${c.feeCollector}`);
  if (getAddress(router) !== c.feeForwarder) problems.push(`FeeCollector router ${router} ≠ forwarder`);
  if (info.spokePool !== PINS.acrossSpokePoolBase) problems.push(`SpokePool ${info.spokePool} ≠ pinned ${PINS.acrossSpokePoolBase}`);
  if (info.destinationChainId !== PINS.destinationChainId) problems.push(`destination chain ${info.destinationChainId} ≠ 4663`);
  if (info.destinationSink !== PINS.robinhoodPaymentsSink) problems.push(`destination sink ${info.destinationSink} ≠ ${PINS.robinhoodPaymentsSink}`);
  for (const a of FEE_ASSETS) if (outputTokenFor[a.address.toLowerCase()] !== getAddress(a.outputToken)) problems.push(`${a.symbol} routes to ${outputTokenFor[a.address.toLowerCase()]}, expected ${a.outputToken}`);
  if (problems.length) throw new Error(`Base fee forwarder does not match the pins: ${problems.join('; ')}`);
  return info;
}

export async function balanceOf(client: PublicClient, asset: Address, who: Address): Promise<bigint> {
  if (asset.toLowerCase() === NATIVE.toLowerCase()) return client.getBalance({ address: who });
  return client.readContract({ address: asset, abi: ERC20_BALANCE_ABI, functionName: 'balanceOf', args: [who] });
}

export function sinkReceiptKey(productId: Hex, sink: Address, n: number | bigint, chainId = BASE_CHAIN_ID): Hex {
  const receiptId = keccak256(encodeAbiParameters([{ type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }], ['OMEGA_FEE_SINK_V1', BigInt(chainId), sink, BigInt(n)]));
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [productId, receiptId]));
}

const FEE_RECEIVED = getAbiItem({ abi: FEE_COLLECTOR_ABI, name: 'FeeReceived' });
const BRIDGED = getAbiItem({ abi: FORWARDER_ABI, name: 'Bridged' });

export interface ScanResult {
  scannedTo: bigint;
  error?: string;
  newBridges: BridgeRecord[];
}

/**
 * Scan FeeReceived (collector) and Bridged (forwarder) logs from the state cursor to `toBlock`, in chunks that halve
 * on provider errors. Adds receipt keys to `openKeys` and Bridged transactions to `newBridges`. Mutates `state` only
 * for what was actually scanned, so a rate-limited provider resumes later.
 */
export async function scanLogs(client: PublicClient, c: BaseFeeContracts, state: KeeperState, toBlock: bigint, chunk: bigint): Promise<ScanResult> {
  let from = BigInt(state.logCursor);
  const newBridges: BridgeRecord[] = [];
  let size = chunk;
  let failures = 0;
  while (from <= toBlock) {
    const to = from + size - 1n < toBlock ? from + size - 1n : toBlock;
    try {
      const logs = await client.getLogs({ address: [c.feeCollector, c.feeForwarder], events: [FEE_RECEIVED, BRIDGED], fromBlock: from, toBlock: to });
      for (const l of logs) {
        if (l.eventName === 'FeeReceived') {
          const k = (l.args as { key: Hex }).key.toLowerCase() as Hex;
          if (!state.openKeys.includes(k)) state.openKeys.push(k);
        } else if (l.eventName === 'Bridged' && l.transactionHash) {
          const a = l.args as { asset: Address; amount: bigint; outputAmount: bigint; settlementId: bigint };
          newBridges.push({ txHash: l.transactionHash, block: String(l.blockNumber), asset: getAddress(a.asset), amount: a.amount.toString(), outputAmount: a.outputAmount.toString(), settlementId: a.settlementId.toString(), status: 'sent' });
        }
      }
      from = to + 1n;
      state.logCursor = from.toString();
      failures = 0;
    } catch (e) {
      failures++;
      if (size > 10n) size = size / 2n;
      if (failures >= 6) return { scannedTo: from - 1n, error: `log scan stopped at block ${from}: ${String((e as Error).message ?? e).slice(0, 160)}`, newBridges };
      await new Promise((r) => setTimeout(r, 500 * failures));
    }
  }
  return { scannedTo: toBlock, newBridges };
}

/** Add every new sink flush receipt key (enumerated, no logs needed). */
export async function enumerateSinkReceipts(client: PublicClient, c: BaseFeeContracts, state: KeeperState): Promise<void> {
  for (const s of c.sinks) {
    const [pid, count] = await Promise.all([
      client.readContract({ address: s.address, abi: FEE_SINK_ABI, functionName: 'PRODUCT_ID' }),
      client.readContract({ address: s.address, abi: FEE_SINK_ABI, functionName: 'flushCount' }),
    ]);
    const done = state.sinkFlushes[s.address.toLowerCase()] ?? 0;
    for (let n = done + 1; n <= Number(count); n++) {
      const k = sinkReceiptKey(pid, s.address, n).toLowerCase() as Hex;
      if (!state.openKeys.includes(k)) state.openKeys.push(k);
    }
    state.sinkFlushes[s.address.toLowerCase()] = Number(count);
  }
}

/** Read each open key; keep those still Received, drop settled / refunded ones from `openKeys`. */
export async function readOpenReceipts(client: PublicClient, c: BaseFeeContracts, state: KeeperState): Promise<PendingReceipt[]> {
  const out: PendingReceipt[] = [];
  const keep: Hex[] = [];
  for (const key of state.openKeys) {
    const r = await client.readContract({ address: c.feeCollector, abi: FEE_COLLECTOR_ABI, functionName: 'getReceipt', args: [key] });
    if (r.status === 1) {
      keep.push(key);
      out.push({ key, asset: getAddress(r.asset), amount: r.amount, timestamp: Number(r.timestamp) });
    } else if (r.status === 0) keep.push(key); // not mined on this node yet (reorg / lagging RPC): look again later
  }
  state.openKeys = keep;
  return out;
}

export async function collectorPending(client: PublicClient, c: BaseFeeContracts, asset: Address): Promise<bigint> {
  const t = await client.readContract({ address: c.feeCollector, abi: FEE_COLLECTOR_ABI, functionName: 'totals', args: [asset] });
  return t.pending;
}

export interface DepositFacts {
  depositId: bigint;
  destinationChainId: bigint;
  recipient: Address | null;
  outputToken: Address | null;
  inputAmount: bigint;
  outputAmount: bigint;
}

/** FundsDeposited events of the Base SpokePool in a transaction's logs. */
export function depositsInLogs(logs: readonly { address: string; topics: readonly Hex[]; data: Hex }[]): DepositFacts[] {
  const out: DepositFacts[] = [];
  for (const l of logs) {
    if (l.address.toLowerCase() !== PINS.acrossSpokePoolBase.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: ACROSS_SPOKE_POOL_ABI, eventName: 'FundsDeposited', topics: l.topics as [Hex, ...Hex[]], data: l.data });
      out.push({ depositId: e.args.depositId, destinationChainId: e.args.destinationChainId, recipient: bytes32ToAddress(e.args.recipient), outputToken: bytes32ToAddress(e.args.outputToken), inputAmount: e.args.inputAmount, outputAmount: e.args.outputAmount });
    } catch {
      /* another SpokePool event */
    }
  }
  return out;
}
