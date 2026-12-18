import { API_URL } from '../config.ts';

/**
 * Minimal read-only client for the public transparency API (contract: services/api/openapi.json, v1).
 * Kept dependency-free for the site bundle: amounts arrive as base-unit decimal strings and become bigint; anything
 * that does not match the contract is rejected, never coerced. No address is ever sent.
 */
export class ApiUnavailable extends Error {}

const isUint = (s: unknown): s is string => typeof s === 'string' && /^\d+$/.test(s);
const big = (s: unknown, what: string): bigint => { if (!isUint(s)) throw new Error(`bad ${what}`); return BigInt(s); };
const bigOrNull = (s: unknown, what: string) => (s === null || s === undefined ? null : big(s, what));
const hex = (s: unknown) => (typeof s === 'string' && /^0x[0-9a-fA-F]{64}$/.test(s) ? s : null);
export const isEmpty = (d: Dataset) => d.receipts.length === 0 && d.allocations.length === 0 && d.summary.byAsset.every((a) => a.received === 0n && a.pending === 0n);

export interface Asset { assetId: string; symbol: string; decimals: number }
export interface Provenance { source: string; chainId: number; fromBlock: string; toBlock: string; finalizedBlock: string; generatedAt: string; indexed?: boolean }
export interface AssetSummary { asset: Asset; received: bigint; refunded: bigint; realized: bigint; pending: bigint; allocated: { hoodlock: bigint; lockers: bigint; team: bigint; dust: bigint }; byProduct: { product: string; amount: bigint }[] }
export interface Summary { provenance: Provenance; byAsset: AssetSummary[] }
export interface Receipt { receiptId: string; productId: string; chainId: number; asset: Asset; amount: bigint | null; status: string; block: string; blockTimestamp: number | null; txHash: string | null }
export interface Allocation { settlementId: string; asset: string; receiptCount: number; amount: bigint; toBuyback: bigint; toRewards: bigint; toTeam: bigint; dustCarried: bigint; block: string; txHash: string | null }
export interface BuybackEvent { type: string; amountIn: bigint | null; lockOut: bigint | null; txHash: string | null }
export interface BurnEvent { type: string; kind: string; amount: bigint | null; txHash: string | null }
export interface TeamEvent { type: string; asset: string | null; amount: bigint | null; destination: string | null; txHash: string | null }
export interface Epoch { epoch: number; status: string; computed: Record<string, unknown> | null; onchainRoot: Record<string, unknown> | null; perAsset: unknown[] }
export interface Freshness { chainId: number; indexedTo: string; finalizedBlock: string; lagBlocks: number; lastUpdated: string; ageSeconds: number }
export interface Dataset {
  summary: Summary; receipts: Receipt[]; allocations: Allocation[]; buybacks: BuybackEvent[]; burns: BurnEvent[]; team: TeamEvent[]; epochs: Epoch[];
  freshness: Freshness | null; demo: boolean;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const asset = (a: any): Asset => {
  if (!a || typeof a.symbol !== 'string' || typeof a.assetId !== 'string' || !Number.isInteger(a.decimals)) throw new Error('bad asset');
  return { assetId: a.assetId, symbol: a.symbol, decimals: a.decimals };
};

async function get(path: string, signal?: AbortSignal): Promise<any> {
  let res: Response;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6000);
  signal?.addEventListener('abort', () => ctrl.abort());
  try {
    res = await fetch(API_URL.replace(/\/$/, '') + path, { signal: ctrl.signal, headers: { accept: 'application/json' }, credentials: 'omit' });
  } catch {
    throw new ApiUnavailable(`No response from ${API_URL}`);
  } finally { clearTimeout(t); }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const b = await res.json(); if (b?.error?.message) msg += ` · ${b.error.code}: ${b.error.message}`; } catch { /* not json */ }
    throw new ApiUnavailable(msg);
  }
  return res.json();
}

const CHAIN = 4663;
/** Fetches everything the Proof Machine prints (services/api/openapi.json, v1). */
export async function fetchDataset(signal?: AbortSignal): Promise<Dataset> {
  const q = `chain=${CHAIN}`;
  const [st, sm, rc, al, bb, bn, tl, ep] = await Promise.all([
    get(`/status?${q}`, signal).catch(() => null), get(`/revenue/summary?${q}&period=all`, signal), get(`/revenue/receipts?${q}&limit=50`, signal),
    get(`/allocations?${q}&limit=50`, signal), get(`/buybacks?${q}&limit=50`, signal), get(`/burns?${q}&limit=50`, signal),
    get(`/team-ledger?${q}&limit=50`, signal), get(`/epochs?${q}`, signal),
  ]);
  const fr = st?.chains?.find((c: any) => c.chainId === CHAIN) ?? null;
  return {
    demo: false,
    freshness: fr ? { chainId: fr.chainId, indexedTo: String(fr.indexedTo), finalizedBlock: String(fr.finalizedBlock), lagBlocks: Number(fr.lagBlocks), lastUpdated: String(fr.lastUpdated), ageSeconds: Number(fr.ageSeconds) } : null,
    summary: {
      provenance: sm.provenance,
      byAsset: (sm.byAsset ?? []).map((x: any) => ({
        asset: asset(x.asset), received: big(x.received ?? '0', 'received'), refunded: big(x.refunded ?? '0', 'refunded'), realized: big(x.realized, 'realized'), pending: big(x.pending, 'pending'),
        allocated: { hoodlock: big(x.allocated.hoodlock, 'hoodlock'), lockers: big(x.allocated.lockers, 'lockers'), team: big(x.allocated.team, 'team'), dust: big(x.allocated.dust, 'dust') },
        byProduct: (x.byProduct ?? []).map((p: any) => ({ product: String(p.product), amount: big(p.amount, 'product amount') })),
      })),
    },
    receipts: (rc.items ?? []).map((r: any) => ({ receiptId: String(r.receiptId), productId: String(r.productId), chainId: Number(r.chainId), asset: asset(r.asset), amount: bigOrNull(r.asset?.amount ?? null, 'amount'), status: String(r.status), block: String(r.block), blockTimestamp: Number.isFinite(r.blockTimestamp) ? r.blockTimestamp : null, txHash: hex(r.txHash) })),
    allocations: (al.items ?? []).map((a: any) => ({ settlementId: String(a.settlementId), asset: String(a.asset), receiptCount: Number(a.receiptCount), amount: big(a.amount, 'amount'), toBuyback: big(a.toBuyback, 'toBuyback'), toRewards: big(a.toRewards, 'toRewards'), toTeam: big(a.toTeam, 'toTeam'), dustCarried: big(a.dustCarried, 'dust'), block: String(a.block), txHash: hex(a.txHash) })),
    buybacks: (bb.items ?? []).map((b: any) => ({ type: String(b.type), amountIn: bigOrNull(b.amountIn, 'amountIn'), lockOut: bigOrNull(b.lockOut, 'lockOut'), txHash: hex(b.txHash) })),
    burns: (bn.items ?? []).map((b: any) => ({ type: String(b.type), kind: String(b.kind), amount: bigOrNull(b.amount, 'amount'), txHash: hex(b.txHash) })),
    team: (tl.items ?? []).map((t: any) => ({ type: String(t.type), asset: t.asset ?? null, amount: bigOrNull(t.amount, 'amount'), destination: t.destination ?? null, txHash: hex(t.txHash) })),
    epochs: (ep.items ?? []).map((e: any) => ({ epoch: Number(e.epoch), status: String(e.status), computed: e.computed ?? null, onchainRoot: e.onchainRoot ?? null, perAsset: Array.isArray(e.perAsset) ? e.perAsset : [] })),
  };
}

export function formatUnits(raw: bigint, decimals: number, maxFrac = 6): string {
  const neg = raw < 0n; const a = neg ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const i = a / base; let f = (a % base).toString().padStart(decimals, '0').slice(0, maxFrac);
  f = f.replace(/0+$/, '');
  return `${neg ? '−' : ''}${i.toLocaleString('en-US')}${f ? '.' + f : ''}`;
}
export const EXPLORER = 'https://robinhoodchain.blockscout.com';

/** HoodLock locker facts reconstructed by the indexer from finalized events (GET /v1/hoodlock/stats). Real data. */
export interface HoodLockStats {
  chainId: number; locker: string; indexed: boolean;
  totals: { locksCreated: number; withdrawals: number; extensions: number; ownershipTransfers: number; notWithdrawn: number; stillLockedAtIndexedHead: number; distinctTokens: number } | null;
  indexedRange: { fromBlock: string; toBlock: string; toBlockTimestamp: string; firstEventBlock: string; lastEventBlock: string } | null;
  freshness: { indexedTo: string; finalizedBlock: string; lagBlocks: string | number; lastUpdated: string; ageSeconds: number } | null;
  cutoff?: string; notes?: string[];
}
const isAddr = (x: unknown) => typeof x === 'string' && /^0x[0-9a-fA-F]{40}$/.test(x);
const isInt = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
export async function fetchHoodLockStats(signal?: AbortSignal): Promise<HoodLockStats> {
  const s = await get(`/hoodlock/stats?chain=${CHAIN}`, signal);
  if (!s || s.chainId !== CHAIN || !isAddr(s.locker) || typeof s.indexed !== 'boolean') throw new Error('unexpected shape');
  if (s.totals && !['locksCreated', 'withdrawals', 'extensions', 'notWithdrawn', 'stillLockedAtIndexedHead', 'distinctTokens'].every((k) => isInt(s.totals[k]))) throw new Error('unexpected totals');
  if (s.indexedRange && !['fromBlock', 'toBlock', 'firstEventBlock', 'lastEventBlock'].every((k) => isUint(s.indexedRange[k]))) throw new Error('unexpected range');
  return s as HoodLockStats;
}

/** GET /v1/fees: the fee table replayed from OmegaFeeConfig events, the rates the deployed contract started with
 *  ('deployment-start', before the indexer has read its events), or the approved starting values (labelled). */
export interface FeeRowLive { key: string | null; productId: string; label: string; appliesTo: string | null; bps: number; pending: { bps: number; eta: number } | null }
export interface FeeTableLive {
  chainId: number; source: 'onchain-events' | 'deployment-start' | 'approved-defaults'; charged: boolean; address: string | null;
  timelockSeconds: number; rows: FeeRowLive[]; lastChange: { block: string; blockTimestamp: number; txHash: string } | null;
  provenance: { finalizedBlock: string; toBlock: string } | null;
}
const isBps = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 100;
export async function fetchFees(signal?: AbortSignal): Promise<FeeTableLive> {
  const f = await get(`/fees?chain=${CHAIN}`, signal);
  if (!f || f.chainId !== CHAIN || !['onchain-events', 'deployment-start', 'approved-defaults'].includes(f.source) || typeof f.charged !== 'boolean' || !Array.isArray(f.rows)) throw new Error('unexpected fee table');
  if (f.source !== 'approved-defaults' && !isAddr(f.address)) throw new Error('fee table without contract address');
  const rows: FeeRowLive[] = f.rows.map((r: any) => {
    if (typeof r?.label !== 'string' || !isBps(r.bps) || typeof r.productId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(r.productId)) throw new Error('bad fee row');
    const pending = r.pending && isBps(r.pending.bps) && isInt(r.pending.eta) ? { bps: r.pending.bps as number, eta: r.pending.eta as number } : null;
    return { key: typeof r.key === 'string' ? r.key : null, productId: r.productId, label: r.label, appliesTo: typeof r.appliesTo === 'string' ? r.appliesTo : null, bps: r.bps, pending };
  });
  const lc = f.lastChange && hex(f.lastChange.txHash) && isUint(f.lastChange.block) ? { block: f.lastChange.block as string, blockTimestamp: Number(f.lastChange.blockTimestamp), txHash: f.lastChange.txHash as string } : null;
  const pv = f.provenance && isUint(f.provenance.finalizedBlock) && isUint(f.provenance.toBlock) ? { finalizedBlock: f.provenance.finalizedBlock as string, toBlock: f.provenance.toBlock as string } : null;
  return { chainId: CHAIN, source: f.source, charged: f.charged, address: f.address ?? null, timelockSeconds: isInt(f.timelockSeconds) ? f.timelockSeconds : 172_800, rows, lastChange: lc, provenance: pv };
}

/** GET /v1/health + /v1/status: what the public status page prints. Nothing is inferred when a call fails. */
export interface ChainFreshness { chainId: number; indexedTo: string | null; finalizedBlock: string | null; lagBlocks: string | null; lastUpdated: string | null; ageSeconds: number | null; reorgsHandled: number }
export interface LiveStatus { health: { status: 'ok'; version: string; time: string }; chains: ChainFreshness[]; schemaVersion: number | null; generatedAt: string }
const uintOrNull = (x: unknown) => (x === null ? null : isUint(x) ? (x as string) : (() => { throw new Error('bad block'); })());
export async function fetchLiveStatus(signal?: AbortSignal): Promise<LiveStatus> {
  const h = await get('/health', signal);
  if (!h || h.status !== 'ok' || typeof h.time !== 'string') throw new Error('unexpected health');
  const s = await get('/status', signal);
  if (!s || !Array.isArray(s.chains)) throw new Error('unexpected status');
  const chains: ChainFreshness[] = s.chains.map((c: any) => {
    if (!isInt(c?.chainId)) throw new Error('bad chain');
    return { chainId: c.chainId, indexedTo: uintOrNull(c.indexedTo), finalizedBlock: uintOrNull(c.finalizedBlock), lagBlocks: uintOrNull(c.lagBlocks), lastUpdated: typeof c.lastUpdated === 'string' ? c.lastUpdated : null, ageSeconds: isInt(c.ageSeconds) ? c.ageSeconds : null, reorgsHandled: isInt(c.reorgsHandled) ? c.reorgsHandled : 0 };
  });
  return { health: { status: 'ok', version: String(h.version ?? ''), time: h.time }, chains, schemaVersion: isInt(s.schemaVersion) ? s.schemaVersion : null, generatedAt: typeof s.generatedAt === 'string' ? s.generatedAt : h.time };
}
