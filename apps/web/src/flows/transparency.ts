/**
 * Transparency explorer data (brief §14). Live data comes only from the OMEGA public API (services/api) when it is
 * running; otherwise every section shows an honest empty state. Demo data exists only behind the explicit
 * "Demo dataset" toggle, is generated here deterministically, and every number it produces carries a DEMO flag.
 */
import { splitRevenue, ZERO_CARRY, formatUnits, type RevenueCarry } from '@omega/domain';
import { ApiError, type ApiMetaT, type BuybackRecordT, type RevenueReceiptT, type RevenueSummaryT, type RewardEpochT, type RevenueApiClient } from '@omega/sdk';
import { CHAINS, omegaDeployment } from '@omega/chain';
import { FEATURES } from '@omega/domain';
import { z } from 'zod';
import type { Fresh } from '../data/queryCache.ts';

export const PERIODS = [
  { id: '7d', label: '7 days', days: 7 },
  { id: '30d', label: '30 days', days: 30 },
  { id: '90d', label: '90 days', days: 90 },
  { id: 'all', label: 'All time', days: null },
] as const;
export type PeriodId = (typeof PERIODS)[number]['id'];

export function periodRange(id: PeriodId, now: number): { from?: string; to: string } {
  const p = PERIODS.find((x) => x.id === id)!;
  const to = new Date(now).toISOString();
  return p.days === null ? { to } : { from: new Date(now - p.days * 86_400_000).toISOString(), to };
}

export interface TransparencyData {
  mode: 'live' | 'demo';
  meta: ApiMetaT;
  summary: RevenueSummaryT;
  receipts: RevenueReceiptT[];
  buybacks: BuybackRecordT[];
  epochs: RewardEpochT[];
  fetchedAt: number;
  source: string;
}

export type ApiAvailability = { state: 'available'; meta: ApiMetaT } | { state: 'unreachable' | 'not_deployed' | 'error'; message: string };

export async function probeApi(api: RevenueApiClient): Promise<ApiAvailability> {
  try {
    return { state: 'available', meta: await api.meta() };
  } catch (e) {
    if (e instanceof ApiError && e.code === 'not_deployed') return { state: 'not_deployed', message: e.message };
    if (e instanceof ApiError && (e.code === 'network' || e.status === 0)) return { state: 'unreachable', message: 'The Omega API is not answering right now.' };
    return { state: 'error', message: e instanceof Error ? e.message : String(e) };
  }
}

export async function loadLive(api: RevenueApiClient, base: string, period: PeriodId, now = Date.now()): Promise<TransparencyData> {
  const range = periodRange(period, now);
  const [meta, summary, receipts, buybacks, epochs] = await Promise.all([api.meta(), api.revenueSummary(range), api.revenueReceipts({ limit: 100 }), api.buybacks({ limit: 100 }), api.rewardEpochs({ limit: 52 })]);
  return { mode: 'live', meta, summary, receipts: receipts.items, buybacks: buybacks.items, epochs: epochs.items, fetchedAt: now, source: base };
}

/** True when the live dataset has nothing printed yet. */
export function isEmptyLive(d: TransparencyData): boolean {
  return d.summary.byAsset.length === 0 && d.receipts.length === 0 && d.buybacks.length === 0 && d.epochs.length === 0;
}

// ---------------- DEMO dataset (isolated; never mixed with live data) ----------------

/** Synthetic demo token (not a real contract): labeled 'demo address' wherever it is shown. */
export const DEMO_TOKEN_ADDRESS = '0x00000000000000000000000000000000000de0d1';
const DEMO_ASSET = { assetId: `4663:${DEMO_TOKEN_ADDRESS}`, symbol: 'dUSD', decimals: 6 };
const DEMO_ETH = { assetId: '4663:native', symbol: 'ETH', decimals: 18 };

function demoHash(i: number, salt: number): string {
  let h = '';
  let x = (i * 2654435761 + salt * 40503) >>> 0;
  for (let k = 0; k < 64; k++) {
    x = (x * 1103515245 + 12345) >>> 0;
    h += (x >>> 24).toString(16).padStart(2, '0').slice(-1);
  }
  return `0x${h}`;
}

/** Deterministic demo dataset. Split amounts are computed with the real 40/50/10 rule (cumulative floor). */
export function demoDataset(now = Date.parse('2026-12-14T00:00:00Z')): TransparencyData {
  const receiptsRaw: { amount: bigint; asset: typeof DEMO_ASSET; product: string; status: RevenueReceiptT['status'] }[] = [
    { amount: 12_500_000n, asset: DEMO_ASSET, product: 'swap', status: 'settled' },
    { amount: 3_333_333n, asset: DEMO_ASSET, product: 'bridge', status: 'settled' },
    { amount: 7_000_001n, asset: DEMO_ASSET, product: 'swap', status: 'settled' },
    { amount: 950_000n, asset: DEMO_ASSET, product: 'privacy', status: 'received' },
    { amount: 4_100_000n, asset: DEMO_ASSET, product: 'swap', status: 'pending' },
  ];
  let carry: RevenueCarry = ZERO_CARRY;
  const alloc = { hoodlock: 0n, lockers: 0n, team: 0n, dust: 0n };
  let realized = 0n;
  let pending = 0n;
  const byProduct = new Map<string, bigint>();
  const receipts: RevenueReceiptT[] = receiptsRaw.map((r, i) => {
    if (r.status === 'settled') {
      const s = splitRevenue(r.amount, carry);
      carry = s.carry;
      alloc.hoodlock += s.hoodlock;
      alloc.lockers += s.lockers;
      alloc.team += s.team;
      alloc.dust = s.dust;
      realized += r.amount;
    } else pending += r.amount;
    byProduct.set(r.product, (byProduct.get(r.product) ?? 0n) + r.amount);
    return { receiptId: `demo-${i + 1}`, chainId: 4663, asset: { ...r.asset, amount: r.amount }, sourceProduct: r.product, status: r.status, block: String(9_000_000 + i * 4_321), txHash: demoHash(i, 1), logIndex: i % 4 };
  });
  const summary: RevenueSummaryT = {
    apiVersion: '1',
    provenance: { source: 'onchain', chainId: 4663, fromBlock: '9000000', toBlock: '9017284', finalizedBlock: '9017284', generatedAt: new Date(now).toISOString() },
    byAsset: [{ asset: DEMO_ASSET, realized, pending, allocated: alloc, byProduct: [...byProduct.entries()].map(([product, amount]) => ({ product, amount })) }],
    fiat: null,
  };
  const buybacks: BuybackRecordT[] = [
    { id: 'demo-bb-1', reserved: { ...DEMO_ASSET, amount: alloc.hoodlock }, purchased: null, burn: { status: 'none', txHash: null, block: null }, purchaseTx: null, contract: null },
  ];
  const epochs: RewardEpochT[] = [0, 1, 2].map((k) => ({
    epoch: 100 + k,
    startsAt: new Date(now - (3 - k) * 7 * 86_400_000).toISOString(),
    endsAt: new Date(now - (2 - k) * 7 * 86_400_000).toISOString(),
    status: k === 2 ? 'open' : 'gated',
    totalEligibleWeight: null,
    allocation: k === 2 ? null : { ...DEMO_ASSET, amount: alloc.lockers / 2n },
    claimed: null,
    merkleRoot: null,
    methodologyUrl: null,
  }));
  return {
    mode: 'demo',
    meta: { apiVersion: '1', indexerLagBlocks: 0, finalizedBlock: '9017284', chains: [4663] },
    summary,
    receipts,
    buybacks,
    epochs,
    fetchedAt: now,
    source: 'Demo dataset (generated in this app; not from any chain)',
  };
}
export { DEMO_ETH };

// ---------------- exports ----------------

const csvCell = (v: unknown): string => {
  const s = typeof v === 'bigint' ? v.toString() : v === null || v === undefined ? '' : String(v);
  // Neutralize spreadsheet formula injection and quote.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function receiptsCsv(d: TransparencyData): string {
  const head = ['mode', 'receiptId', 'chainId', 'assetId', 'symbol', 'decimals', 'amountRaw', 'sourceProduct', 'status', 'block', 'txHash', 'logIndex'];
  const rows = d.receipts.map((r) => [d.mode, r.receiptId, r.chainId, r.asset.assetId, r.asset.symbol, r.asset.decimals, r.asset.amount, r.sourceProduct, r.status, r.block, r.txHash, r.logIndex]);
  return [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

export function datasetJson(d: TransparencyData): string {
  return JSON.stringify(
    { mode: d.mode, warning: d.mode === 'demo' ? 'DEMO DATA, generated in the app, not from any chain' : undefined, source: d.source, fetchedAt: new Date(d.fetchedAt).toISOString(), meta: d.meta, summary: d.summary, receipts: d.receipts, buybacks: d.buybacks, epochs: d.epochs },
    (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
    2,
  );
}

export function exportFileName(d: TransparencyData, ext: 'csv' | 'json'): string {
  return `omega-transparency-${d.mode === 'demo' ? 'DEMO-' : ''}${new Date(d.fetchedAt).toISOString().slice(0, 10)}.${ext}`;
}

// ---------------- 40/50/10 flow ----------------

export interface FlowBranch {
  id: 'hoodlock' | 'lockers' | 'team' | 'dust';
  label: string;
  bps: number | null;
  amount: bigint;
  purpose: string;
}

export function flowBranches(a: RevenueSummaryT['byAsset'][number]): FlowBranch[] {
  return [
    { id: 'hoodlock', label: 'Buy and burn $LOCK', bps: 4000, amount: a.allocated.hoodlock, purpose: 'Buys $LOCK on HoodLock and destroys it for good. Never kept as savings.' },
    { id: 'lockers', label: 'People who lock $OMEGA', bps: 5000, amount: a.allocated.lockers, purpose: 'Lock $OMEGA on HoodLock, earn half of Omega’s product fees, paid out every week.' },
    { id: 'team', label: 'Team', bps: 1000, amount: a.allocated.team, purpose: 'Building and running Omega.' },
    { id: 'dust', label: 'Leftover from rounding', bps: null, amount: a.allocated.dust, purpose: 'A tiny remainder (at most 2 smallest units), added to next time.' },
  ];
}

export function fmt(raw: bigint, decimals: number): string {
  return formatUnits(raw, decimals);
}

// ---------------- contract registry ----------------

export interface RegistryRow {
  name: string;
  chainId: number;
  address: string | null;
  status: 'Deployed (external)' | 'Deployed' | 'Not deployed' | 'Local devnet only';
  evidence: string;
  admin: string;
}

/** Omega's own contracts on 4663: [shown name, deployments-file key, admin]. Order = how money flows. */
const OMEGA_REGISTRY: readonly (readonly [string, string, string])[] = [
  ['OmegaFeeConfig', 'feeConfig', 'Founder wallet (owner + guardian; can move to a Safe)'],
  ['FeeCollector', 'feeCollector', 'Founder wallet (roles; can move to a Safe)'],
  ['RevenueRouter', 'revenueRouter', 'No admin (fixed 40 / 50 / 10)'],
  ['BuybackReserve', 'buybackReserve', 'Founder wallet (roles; can move to a Safe)'],
  ['BuybackExecutor', 'buybackExecutor', 'Founder wallet (roles); 2-day wait to loosen any limit, guardian can stop at once'],
  ['OmegaV3BuybackAdapter', 'buybackAdapter', 'No admin (routes fixed at deployment)'],
  ['BurnVerifier', 'burnVerifier', 'No admin after deployment (burns to 0x…dEaD; anyone can trigger)'],
  ['RewardDistributor', 'rewardDistributor', 'Founder wallet (roles; can move to a Safe)'],
  ['HoodLockEligibilityAdapter', 'eligibilityAdapter', 'Needs the $OMEGA token address'],
  ['TeamTreasuryLedger', 'teamTreasuryLedger', 'Founder wallet (roles); 7-day wait to change where the team share goes'],
  ['AssetRegistry', 'assetRegistry', 'Founder wallet (roles; can move to a Safe)'],
  ['OmegaUniversalSwapAdapter', 'universalSwapAdapter', 'Founder wallet (venues; 2-day wait to add one)'],
  ['OmegaPonsV2Venue', 'ponsV2Venue', 'No admin'],
  ['OmegaSwapFeeAdapter', 'swapFeeAdapter', 'Founder wallet (routers; 2-day wait to add one)'],
  ['OmegaAcrossFeeWrapper', 'acrossFeeWrapper', 'No admin'],
  ['OmegaCanonicalWithdrawFeeWrapper', 'canonicalWithdrawFeeWrapper', 'No admin'],
  ['OmegaTransferFeeRouter', 'transferFeeRouter', 'No admin'],
  ['OmegaFeeSink (bridges)', 'bridgeFeeSink', 'No admin'],
  ['OmegaFeeSink (payments)', 'paymentsFeeSink', 'No admin'],
  ['OmegaFeeSink (privacy)', 'privacyFeeSink', 'No admin'],
  ['PoolRegistry', 'poolRegistry', 'Founder wallet (roles; can move to a Safe)'],
  ['OmegaVaultFactory', 'vaultFactory', 'No admin'],
  ['OmegaVaultFactory (recovery delay None allowed)', 'vaultFactoryV2', 'No admin'],
  ['MLDSA65Verifier', 'mldsaVerifier', 'No admin'],
];

/** Keys published by an add-on deployments file instead of the core omega.json. */
const ADDON_FILE: Readonly<Record<string, string>> = { buybackExecutor: 'economics.json', buybackAdapter: 'economics.json', burnVerifier: 'economics.json', eligibilityAdapter: 'rewards.json', vaultFactoryV2: 'vaultfactory.json' };

export function contractRegistry(): RegistryRow[] {
  const rows: RegistryRow[] = [];
  const main = CHAINS.find((c) => c.id === 4663)!;
  for (const [name, c] of Object.entries(main.contracts)) {
    rows.push({ name, chainId: 4663, address: c.address, status: 'Deployed (external)', evidence: c.evidence === 'D+C' ? 'Docs + verified by read-only call' : c.evidence === 'C' ? 'Verified by read-only call' : 'Listed in official docs', admin: name === 'hoodlockLocker' ? 'HoodLock admin (external; not Omega)' : 'External protocol' });
  }
  for (const [name, key, admin] of OMEGA_REGISTRY) {
    const a = omegaDeployment(4663, key);
    rows.push(a ? { name, chainId: 4663, address: a, status: 'Deployed', evidence: `Published deployments file (contracts/deployments/4663/${ADDON_FILE[key] ?? 'omega.json'})`, admin } : { name, chainId: 4663, address: null, status: 'Not deployed', evidence: 'Launching soon', admin });
  }
  return rows;
}

export const TRANSPARENCY_FEATURE = FEATURES.find((f) => f.id === 'transparency')!;

// ---------------- extra API reads (services/api, read-only) ----------------

export const HoodLockStatsSchema = z
  .object({
    chainId: z.number(),
    locker: z.string(),
    indexed: z.boolean(),
    totals: z.record(z.string(), z.number()).nullable(),
    indexedRange: z.object({ fromBlock: z.string(), toBlock: z.string() }).passthrough().nullable(),
    cutoff: z.string().optional(),
    freshness: z.object({ indexedTo: z.string().optional(), lagBlocks: z.string().optional(), lastUpdated: z.string().optional() }).passthrough().optional(),
    notes: z.array(z.string()).optional(),
  })
  .passthrough();
export type HoodLockStats = z.infer<typeof HoodLockStatsSchema>;

export const ApiContractSchema = z.object({ chainId: z.number(), name: z.string(), address: z.string().nullable(), status: z.string(), owner: z.string().nullable().optional(), upgradeable: z.boolean().nullable().optional(), sourceVerified: z.boolean().nullable().optional() }).passthrough();
export const LedgerSchema = z.object({ items: z.array(z.record(z.string(), z.unknown())), provenance: z.record(z.string(), z.unknown()).optional(), note: z.string().optional() }).passthrough();

async function getJson(base: string, path: string, timeoutMs = 6_000): Promise<unknown | null> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(new URL(path, base).toString(), { signal: ctl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** null = API not reachable (honest empty state, no substitute data). */
export async function fetchHoodLockStats(base: string): Promise<Fresh<HoodLockStats | null>> {
  const j = await getJson(base, '/v1/hoodlock/stats');
  return { data: j === null ? null : HoodLockStatsSchema.parse(j), source: base };
}

export async function fetchApiExtras(base: string): Promise<{ contracts: z.infer<typeof ApiContractSchema>[] | null; teamLedger: z.infer<typeof LedgerSchema> | null; burns: z.infer<typeof LedgerSchema> | null }> {
  const [c, t, b] = await Promise.all([getJson(base, '/v1/contracts'), getJson(base, '/v1/team-ledger'), getJson(base, '/v1/burns')]);
  const cp = c ? z.object({ items: z.array(ApiContractSchema) }).safeParse(c) : null;
  const tp = t ? LedgerSchema.safeParse(t) : null;
  const bp = b ? LedgerSchema.safeParse(b) : null;
  return { contracts: cp?.success ? cp.data.items : null, teamLedger: tp?.success ? tp.data : null, burns: bp?.success ? bp.data : null };
}
