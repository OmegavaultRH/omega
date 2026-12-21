/**
 * One keeper pass on Base:
 *   1. read the forwarder and refuse unless it matches the pins (SpokePool, 4663, Robinhood payments sink, routes);
 *   2. flush each OmegaFeeSink balance worth a transaction into the FeeCollector (one receipt each);
 *   3. find open FeeCollector receipts (sink enumeration + FeeReceived logs);
 *   4. per asset: receipts past the 1 h refund window → batch → minimum size → Across quote → forwarder bounds and
 *      the keeper's fee ceiling → `settleAndBridge` (simulated first; printed in dry-run, sent in send mode);
 *   5. forwarder balances (Across refunds of expired deposits) → `bridgeBalance` under the same checks;
 *   6. track every bridge (this keeper's or anyone's, from Bridged logs) to its fill on Robinhood Chain.
 * Every call is permissionless; whoever sends pays Base gas and nothing else. Funds can only go to the pinned sink.
 */
import { encodeFunctionData, formatUnits, type Address, type Hex, type Log, type PublicClient } from 'viem';
import { acrossDepositStatus, type AcrossStatus, type FetchLike } from '@omega/chain';
import { FEE_SINK_ABI, FORWARDER_ABI } from './abi.ts';
import { BASE_CHAIN_ID, FEE_ASSETS, PINS, type BaseFeeContracts, type FeeAsset, type KeeperPolicy } from './config.ts';
import { balanceOf, collectorPending, depositsInLogs, enumerateSinkReceipts, readForwarder, readOpenReceipts, scanLogs, type ForwarderInfo } from './chain.ts';
import { checkQuote, gasOk, nextReadyAt, pickBatch, settlementIdFor, worthBridging, worthFlushing, type ForwarderQuote, type PendingReceipt } from './decide.ts';
import { fetchForwarderQuote, type KeeperQuote, type QuoteContext } from './quote.ts';
import { FINAL_STATUSES, upsertBridge, type KeeperState } from './state.ts';

export interface TxRequest {
  to: Address;
  data: Hex;
  value: bigint;
  label: string;
}

export interface SubmitResult {
  kind: 'printed' | 'mined' | 'reverted' | 'simulation_failed';
  hash?: Hex;
  block?: bigint;
  gasUsed?: bigint;
  effectiveGasPrice?: bigint;
  logs?: readonly Log[];
  error?: string;
}

export interface Submitter {
  mode: 'dry-run' | 'send';
  from: Address;
  submit(tx: TxRequest): Promise<SubmitResult>;
}

export interface KeeperDeps {
  client: PublicClient;
  contracts: BaseFeeContracts;
  policy: KeeperPolicy;
  submitter: Submitter;
  state: KeeperState;
  fetchFn?: FetchLike;
  /** Quote source (tests). Defaults to the Across API. */
  getQuote?: (asset: FeeAsset, amount: bigint, ctx: QuoteContext) => Promise<KeeperQuote>;
  /** Fill status source (tests). Defaults to the Across API. */
  getStatus?: (txHash: Hex) => Promise<AcrossStatus>;
  logChunk?: bigint;
  skipLogScan?: boolean;
  log?: (line: string) => void;
}

export interface Action {
  step: 'flush' | 'settleAndBridge' | 'bridgeBalance';
  asset: string;
  target?: string;
  amount?: string;
  result: SubmitResult['kind'] | 'skipped';
  reason?: string;
  tx?: { to: Address; data: Hex; value: string };
  hash?: Hex;
  gasUsed?: string;
  costWei?: string;
  settlementId?: string;
  quote?: { outputAmount: string; feeBps: number; fillDeadline: number; quoteTimestamp: number; exclusiveRelayer: Address };
  deposit?: { depositId: string; destinationChainId: string; recipient: string | null; outputToken: string | null };
}

export interface RunReport {
  chainNow: number;
  block: string;
  mode: 'dry-run' | 'send';
  from: Address;
  gasPriceGwei: string;
  actions: Action[];
  waiting: { asset: string; reason: string }[];
  scanError?: string;
  tracked: { txHash: Hex; asset: string; amount: string; status: string; fillTx?: Hex }[];
}

const asJsonTx = (t: TxRequest) => ({ to: t.to, data: t.data, value: t.value.toString() });

export function flushTx(sink: Address, asset: Address, label: string): TxRequest {
  return { to: sink, data: encodeFunctionData({ abi: FEE_SINK_ABI, functionName: 'flush', args: [asset] }), value: 0n, label };
}

export function settleTx(forwarder: Address, asset: Address, keys: readonly Hex[], notAfter: number, settlementId: bigint, q: ForwarderQuote): TxRequest {
  return {
    to: forwarder,
    data: encodeFunctionData({ abi: FORWARDER_ABI, functionName: 'settleAndBridge', args: [asset, keys, BigInt(notAfter), settlementId, { outputAmount: q.outputAmount, exclusiveRelayer: q.exclusiveRelayer, quoteTimestamp: q.quoteTimestamp, fillDeadline: q.fillDeadline, exclusivityDeadline: q.exclusivityDeadline }] }),
    value: 0n,
    label: `settleAndBridge ${asset}`,
  };
}

export function bridgeBalanceTx(forwarder: Address, asset: Address, q: ForwarderQuote): TxRequest {
  return {
    to: forwarder,
    data: encodeFunctionData({ abi: FORWARDER_ABI, functionName: 'bridgeBalance', args: [asset, { outputAmount: q.outputAmount, exclusiveRelayer: q.exclusiveRelayer, quoteTimestamp: q.quoteTimestamp, fillDeadline: q.fillDeadline, exclusivityDeadline: q.exclusivityDeadline }] }),
    value: 0n,
    label: `bridgeBalance ${asset}`,
  };
}

/** Drop in-flight entries that are mined or older than 15 minutes; true when `ref` still has one pending. */
async function inflightPending(client: PublicClient, state: KeeperState, ref: string): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const keep = [];
  for (const t of state.inflight) {
    const receipt = await client.getTransactionReceipt({ hash: t.txHash }).catch(() => null);
    if (!receipt && now - t.sentAt < 900) keep.push(t);
  }
  state.inflight = keep;
  return keep.some((t) => t.ref === ref);
}

function fmt(asset: FeeAsset, v: bigint): string {
  return `${formatUnits(v, asset.decimals)} ${asset.symbol}`;
}

async function quoteAndCheck(deps: KeeperDeps, fwd: ForwarderInfo, asset: FeeAsset, amount: bigint, chainNow: number): Promise<{ ok: true; q: KeeperQuote; feeBps: number } | { ok: false; reason: string }> {
  const ctx: QuoteContext = { forwarder: deps.contracts.feeForwarder, spokePool: fwd.spokePool, destinationSink: fwd.destinationSink, outputToken: fwd.outputTokenFor[asset.address.toLowerCase()]! };
  let q: KeeperQuote;
  try {
    q = deps.getQuote ? await deps.getQuote(asset, amount, ctx) : await fetchForwarderQuote(asset, amount, ctx, deps.fetchFn);
  } catch (e) {
    return { ok: false, reason: `no usable Across quote: ${(e as Error).message}` };
  }
  const c = checkQuote(amount, q, chainNow, deps.policy.maxFeeBps, fwd.bounds);
  return c.ok ? { ok: true, q, feeBps: c.feeBps } : { ok: false, reason: c.reason };
}

function recordSubmit(deps: KeeperDeps, a: Action, tx: TxRequest, r: SubmitResult, kind: 'flush' | 'settleAndBridge' | 'bridgeBalance', ref: string): void {
  a.result = r.kind;
  a.tx = asJsonTx(tx);
  if (r.error) a.reason = r.error;
  if (r.hash) {
    a.hash = r.hash;
    deps.state.inflight.push({ txHash: r.hash, kind, ref, sentAt: Math.floor(Date.now() / 1000) });
  }
  if (r.gasUsed !== undefined) a.gasUsed = r.gasUsed.toString();
  if (r.gasUsed !== undefined && r.effectiveGasPrice !== undefined) a.costWei = (r.gasUsed * r.effectiveGasPrice).toString();
  if (r.logs) {
    const d = depositsInLogs(r.logs as never)[0];
    if (d) a.deposit = { depositId: d.depositId.toString(), destinationChainId: d.destinationChainId.toString(), recipient: d.recipient, outputToken: d.outputToken };
  }
}

export async function runOnce(deps: KeeperDeps): Promise<RunReport> {
  const { client, contracts, policy, submitter, state } = deps;
  const log = deps.log ?? (() => {});
  const fwd = await readForwarder(client, contracts);
  await inflightPending(client, state, ''); // forget in-flight transactions that are mined or abandoned
  const head = await client.getBlock({ blockTag: 'latest' });
  const chainNow = Number(head.timestamp);
  const gasPrice = await client.getGasPrice();
  const report: RunReport = { chainNow, block: head.number.toString(), mode: submitter.mode, from: submitter.from, gasPriceGwei: formatUnits(gasPrice, 9), actions: [], waiting: [], tracked: [] };
  const canSend = gasOk(gasPrice, policy.maxGasWei);
  if (!canSend) report.waiting.push({ asset: '*', reason: `Base gas ${formatUnits(gasPrice, 9)} gwei is above KEEPER_MAX_GAS_GWEI; nothing sent this run` });

  // 2. flush sinks
  for (const s of contracts.sinks) {
    for (const asset of FEE_ASSETS) {
      const bal = await balanceOf(client, asset.address, s.address);
      if (!worthFlushing(bal, policy.minFlush[asset.symbol])) {
        if (bal > 0n) report.waiting.push({ asset: asset.symbol, reason: `${s.name} sink holds ${fmt(asset, bal)}, below the flush minimum` });
        continue;
      }
      const ref = `${s.address}:${asset.address}`.toLowerCase();
      const a: Action = { step: 'flush', asset: asset.symbol, target: `${s.name} sink`, amount: bal.toString(), result: 'skipped' };
      if (!canSend) a.reason = 'gas price above limit';
      else if (await inflightPending(client, state, ref)) a.reason = 'a flush for this sink and asset is still in flight';
      else {
        const tx = flushTx(s.address, asset.address, `flush ${s.name} ${asset.symbol}`);
        recordSubmit(deps, a, tx, await submitter.submit(tx), 'flush', ref);
        log(`flush ${s.name} ${fmt(asset, bal)}: ${a.result}`);
      }
      report.actions.push(a);
    }
  }

  // 3. open receipts
  await enumerateSinkReceipts(client, contracts, state);
  if (!deps.skipLogScan) {
    const latest = await client.getBlockNumber();
    const scan = await scanLogs(client, contracts, state, latest, deps.logChunk ?? 2000n);
    if (scan.error) report.scanError = scan.error;
    for (const b of scan.newBridges) upsertBridge(state, b);
  }
  const open: PendingReceipt[] = await readOpenReceipts(client, contracts, state);

  // 4. settle and bridge per asset
  const nowAfterFlush = Number((await client.getBlock({ blockTag: 'latest' })).timestamp);
  for (const asset of FEE_ASSETS) {
    const mine = open.filter((r) => r.asset.toLowerCase() === asset.address.toLowerCase());
    const pending = await collectorPending(client, contracts, asset.address);
    const known = mine.reduce((s, r) => s + r.amount, 0n);
    if (pending > known) report.waiting.push({ asset: asset.symbol, reason: `${fmt(asset, pending - known)} pending in the FeeCollector under receipts this keeper has not found yet (log scan incomplete?)` });
    const batch = pickBatch(mine, asset.address, nowAfterFlush, fwd.refundWindow, policy.maxKeys, policy.windowMarginSec);
    if (!batch) {
      const at = nextReadyAt(mine, asset.address, fwd.refundWindow, policy.windowMarginSec);
      if (at) report.waiting.push({ asset: asset.symbol, reason: `${fmt(asset, known)} in the refund window; first releasable at ${new Date(at * 1000).toISOString()}` });
      continue;
    }
    const worth = worthBridging(batch.total, policy.minBridge[asset.symbol]);
    if (worth.action === 'wait') {
      report.waiting.push({ asset: asset.symbol, reason: `${fmt(asset, batch.total)} releasable: ${worth.reason}` });
      continue;
    }
    const settlementId = settlementIdFor(asset.address, batch.keys);
    const a: Action = { step: 'settleAndBridge', asset: asset.symbol, amount: batch.total.toString(), settlementId: settlementId.toString(), result: 'skipped' };
    report.actions.push(a);
    if (!canSend) {
      a.reason = 'gas price above limit';
      continue;
    }
    if (await inflightPending(client, state, settlementId.toString())) {
      a.reason = 'this batch is already in flight';
      continue;
    }
    const qc = await quoteAndCheck(deps, fwd, asset, batch.total, nowAfterFlush);
    if (!qc.ok) {
      a.reason = qc.reason;
      continue;
    }
    a.quote = { outputAmount: qc.q.outputAmount.toString(), feeBps: qc.feeBps, fillDeadline: qc.q.fillDeadline, quoteTimestamp: qc.q.quoteTimestamp, exclusiveRelayer: qc.q.exclusiveRelayer };
    const tx = settleTx(contracts.feeForwarder, asset.address, batch.keys, batch.notAfter, settlementId, qc.q);
    const r = await submitter.submit(tx);
    recordSubmit(deps, a, tx, r, 'settleAndBridge', settlementId.toString());
    log(`settleAndBridge ${fmt(asset, batch.total)} (${batch.keys.length} receipts) → ${a.result}`);
    if (r.kind === 'mined' && r.hash) upsertBridge(state, { txHash: r.hash, block: String(r.block ?? 0n), asset: asset.address, amount: batch.total.toString(), outputAmount: qc.q.outputAmount.toString(), settlementId: settlementId.toString(), ...(a.deposit ? { depositId: a.deposit.depositId } : {}), status: 'sent' });
  }

  // 5. forwarder balances (Across refunds of expired deposits, or anything sent there)
  for (const asset of FEE_ASSETS) {
    const bal = await balanceOf(client, asset.address, contracts.feeForwarder);
    if (bal === 0n) continue;
    const worth = worthBridging(bal, policy.minBridge[asset.symbol]);
    if (worth.action === 'wait') {
      report.waiting.push({ asset: asset.symbol, reason: `forwarder holds ${fmt(asset, bal)} (refund?): ${worth.reason}` });
      continue;
    }
    const a: Action = { step: 'bridgeBalance', asset: asset.symbol, amount: bal.toString(), result: 'skipped' };
    report.actions.push(a);
    if (!canSend) {
      a.reason = 'gas price above limit';
      continue;
    }
    if (await inflightPending(client, state, `balance:${asset.address}`.toLowerCase())) {
      a.reason = 'already in flight';
      continue;
    }
    const qc = await quoteAndCheck(deps, fwd, asset, bal, nowAfterFlush);
    if (!qc.ok) {
      a.reason = qc.reason;
      continue;
    }
    a.quote = { outputAmount: qc.q.outputAmount.toString(), feeBps: qc.feeBps, fillDeadline: qc.q.fillDeadline, quoteTimestamp: qc.q.quoteTimestamp, exclusiveRelayer: qc.q.exclusiveRelayer };
    const tx = bridgeBalanceTx(contracts.feeForwarder, asset.address, qc.q);
    const r = await submitter.submit(tx);
    recordSubmit(deps, a, tx, r, 'bridgeBalance', `balance:${asset.address}`.toLowerCase());
    if (r.kind === 'mined' && r.hash) upsertBridge(state, { txHash: r.hash, block: String(r.block ?? 0n), asset: asset.address, amount: bal.toString(), outputAmount: qc.q.outputAmount.toString(), settlementId: '0', ...(a.deposit ? { depositId: a.deposit.depositId } : {}), status: 'sent' });
  }

  // 6. track
  report.tracked = await trackBridges(deps);
  return report;
}

/** Ask the Across indexer about every bridge not yet final; returns the 10 most recent. */
export async function trackBridges(deps: Pick<KeeperDeps, 'state' | 'getStatus' | 'fetchFn'>, opts: { write?: boolean } = { write: true }): Promise<RunReport['tracked']> {
  const getStatus = deps.getStatus ?? ((h: Hex) => acrossDepositStatus(BASE_CHAIN_ID, h, deps.fetchFn ? { fetchFn: deps.fetchFn } : {}));
  const list = deps.state.bridges.slice(-10);
  const out: RunReport['tracked'] = [];
  for (const b of list) {
    let cur = b;
    if (!FINAL_STATUSES.has(b.status)) {
      try {
        const s = await getStatus(b.txHash);
        cur = { ...b, status: s.status, ...(s.depositId ? { depositId: s.depositId } : {}), ...(s.fillTx ? { fillTx: s.fillTx } : {}), ...(s.refundTx ? { refundTx: s.refundTx } : {}), checkedAt: s.observedAt };
        if (opts.write !== false) Object.assign(b, cur);
      } catch {
        /* Across API unreachable: keep the last known status */
      }
    }
    const sym = FEE_ASSETS.find((a) => a.address.toLowerCase() === cur.asset.toLowerCase());
    out.push({ txHash: cur.txHash, asset: sym?.symbol ?? cur.asset, amount: sym ? formatUnits(BigInt(cur.amount), sym.decimals) : cur.amount, status: cur.status, ...(cur.fillTx ? { fillTx: cur.fillTx } : {}) });
  }
  return out;
}

export interface StatusReport {
  block: string;
  chainNow: number;
  forwarder: { address: Address; refundWindowSec: number; destinationChainId: number; destinationSink: Address; spokePool: Address };
  assets: {
    asset: string;
    paymentsSink: string;
    privacySink: string;
    collectorPending: string;
    releasableNow: string;
    inRefundWindow: string;
    forwarderBalance: string;
    arrivesAs: string;
  }[];
  scanError?: string;
  lastBridges: RunReport['tracked'];
}

/** Read-only status: pending fees per asset on Base and the last bridges. Does not write the state file. */
export async function status(deps: Omit<KeeperDeps, 'submitter' | 'policy'> & { policy: Pick<KeeperPolicy, 'windowMarginSec' | 'maxKeys'> }): Promise<StatusReport> {
  const { client, contracts } = deps;
  const state: KeeperState = structuredClone(deps.state);
  const fwd = await readForwarder(client, contracts);
  const head = await client.getBlock({ blockTag: 'latest' });
  const chainNow = Number(head.timestamp);
  let scanError: string | undefined;
  await enumerateSinkReceipts(client, contracts, state);
  if (!deps.skipLogScan) {
    const scan = await scanLogs(client, contracts, state, head.number, deps.logChunk ?? 2000n);
    scanError = scan.error;
    for (const b of scan.newBridges) upsertBridge(state, b);
  }
  const open = await readOpenReceipts(client, contracts, state);
  const assets: StatusReport['assets'] = [];
  for (const asset of FEE_ASSETS) {
    const [pay, priv, pend, fb] = await Promise.all([
      balanceOf(client, asset.address, contracts.sinks[0]!.address),
      balanceOf(client, asset.address, contracts.sinks[1]!.address),
      collectorPending(client, contracts, asset.address),
      balanceOf(client, asset.address, contracts.feeForwarder),
    ]);
    const mine = open.filter((r) => r.asset.toLowerCase() === asset.address.toLowerCase());
    const batch = pickBatch(mine, asset.address, chainNow, fwd.refundWindow, 256, deps.policy.windowMarginSec);
    const total = mine.reduce((s, r) => s + r.amount, 0n);
    const f = (v: bigint) => formatUnits(v, asset.decimals);
    assets.push({ asset: asset.symbol, paymentsSink: f(pay), privacySink: f(priv), collectorPending: f(pend), releasableNow: f(batch?.total ?? 0n), inRefundWindow: f(total - (batch?.total ?? 0n)), forwarderBalance: f(fb), arrivesAs: `${asset.outputSymbol} on Robinhood Chain` });
  }
  const lastBridges = await trackBridges({ ...deps, state }, { write: false });
  return {
    block: head.number.toString(),
    chainNow,
    forwarder: { address: contracts.feeForwarder, refundWindowSec: fwd.refundWindow, destinationChainId: fwd.destinationChainId, destinationSink: fwd.destinationSink, spokePool: PINS.acrossSpokePoolBase },
    assets,
    ...(scanError ? { scanError } : {}),
    lastBridges,
  };
}
