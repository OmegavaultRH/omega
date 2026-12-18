/**
 * OMEGA governed fees (contracts/src/economics/OmegaFeeConfig.sol, docs/economics/fees.md).
 *
 * One on-chain fee table keyed by product id (keccak256 of the product name). The Omega multisig (owner) can change
 * any fee, within rules fixed in the contract:
 *   - hard ceiling 1.00 % (100 bps) for every product, forever;
 *   - a decrease applies immediately;
 *   - an increase (or a new product) is queued and applies only after the timelock (48 h default, 24 h – 14 d);
 *   - the guardian (or owner) can set every fee to 0 at once in an emergency.
 * Fee income goes to the FeeCollector (directly or through an ownerless OmegaFeeSink) and is split 40 / 50 / 10 by
 * the RevenueRouter.
 *
 * Nothing in this module signs or sends. The `build*` helpers return plain calls `{ to, data, value }` for the
 * multisig to review and sign in its own wallet (e.g. the Safe Transaction Builder JSON from `safeBatchJson`).
 */
import { encodeFunctionData, getAddress, keccak256, parseAbi, toHex, type Address, type Hex } from 'viem';
import { FEE_SCHEDULE, FREE_PRODUCTS, formatFeeBps, type FeeKey, type FeeScheduleEntry } from '@omega/domain/fees';
import type { ReadClient } from './read.ts';

export { FEE_CAP_BPS as FEE_HARD_CAP_BPS } from '@omega/domain/fees';
import { FEE_CAP_BPS as FEE_HARD_CAP_BPS } from '@omega/domain/fees';
import { omegaDeploymentMap } from './deployments.ts';
export const FEE_TIMELOCK_DEFAULT_SECONDS = 48 * 3600;
export const FEE_TIMELOCK_MIN_SECONDS = 24 * 3600;
export const FEE_TIMELOCK_MAX_SECONDS = 14 * 24 * 3600;

export type FeeProductKey = FeeKey;

export interface FeeProduct extends FeeScheduleEntry {
  key: FeeProductKey;
  /** keccak256(utf8(key)), the on-chain product id. */
  id: Hex;
}

/** Every governed fee, in display order, with the founder-approved starting values (@omega/domain FEE_SCHEDULE). */
export const FEE_PRODUCTS: readonly FeeProduct[] = FEE_SCHEDULE.map((e) => ({ ...e, id: keccak256(toHex(e.key)) }));

export { FREE_PRODUCTS };

export const feeProduct = (key: FeeProductKey): FeeProduct => FEE_PRODUCTS.find((p) => p.key === key)!;
export const feeProductById = (id: Hex): FeeProduct | undefined => FEE_PRODUCTS.find((p) => p.id.toLowerCase() === id.toLowerCase());

/** Default shielded-action `maxFeeBps` = the starting values, used when the live rate cannot be read. */
export const SHIELDED_DEFAULT_MAX_FEE_BPS = { swap: 50, send: 10, bridge: 10 } as const;

export const OMEGA_FEE_CONFIG_ABI = parseAbi([
  'function feeBps(bytes32 product) view returns (uint16)',
  'function pendingFee(bytes32 product) view returns (uint16 bps, uint64 eta)',
  'function swapFeeBps(address tokenIn, address tokenOut) view returns (uint16)',
  'function swapProduct(address tokenIn, address tokenOut) view returns (bytes32)',
  'function products() view returns (bytes32[])',
  'function stables() view returns (address[])',
  'function isStable(address token) view returns (bool)',
  'function stableRemovalEta(address token) view returns (uint64)',
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function guardian() view returns (address)',
  'function feeRecipient() view returns (address)',
  'function timelock() view returns (uint64)',
  'function pendingTimelock() view returns (uint64)',
  'function pendingTimelockEta() view returns (uint64)',
  'function MAX_FEE_BPS() view returns (uint16)',
  'function setFee(bytes32 product, uint16 bps) returns (uint64 eta)',
  'function applyFee(bytes32 product)',
  'function cancelFee(bytes32 product)',
  'function zeroAll()',
  'function setTimelock(uint64 delay) returns (uint64 eta)',
  'function applyTimelock()',
  'function cancelTimelock()',
  'function addStable(address token)',
  'function queueStableRemoval(address token) returns (uint64 eta)',
  'function applyStableRemoval(address token)',
  'function cancelStableRemoval(address token)',
  'function setGuardian(address g)',
  'function transferOwnership(address next)',
  'event FeeSet(bytes32 indexed product, uint16 oldBps, uint16 newBps)',
  'event FeeIncreaseQueued(bytes32 indexed product, uint16 currentBps, uint16 newBps, uint64 eta)',
  'event FeeChangeCancelled(bytes32 indexed product, uint16 bps, uint64 eta)',
  'event AllFeesZeroed(address indexed by)',
  'event TimelockSet(uint64 oldDelay, uint64 newDelay)',
  'event StableAdded(address indexed token)',
  'event StableRemovalQueued(address indexed token, uint64 eta)',
  'event StableRemoved(address indexed token)',
]);

/** OmegaFeeSink (ownerless; anyone may flush a balance into the FeeCollector). */
export const OMEGA_FEE_SINK_ABI = parseAbi([
  'function flush(address asset) returns (bytes32 key)',
  'function PRODUCT_ID() view returns (bytes32)',
  'function COLLECTOR() view returns (address)',
  'event Flushed(address indexed asset, uint256 amount, bytes32 indexed receiptId, bytes32 key)',
]);

/**
 * Deployed OmegaFeeConfig per chain. Empty until the contracts are deployed (docs/deployment/mainnet-runbook.md);
 * the app then shows the approved starting values, labelled "not yet on-chain".
 */
export const OMEGA_FEE_CONFIG_DEPLOYMENTS: Readonly<Record<number, Address>> = omegaDeploymentMap('feeConfig');

// ------------------------------------------------------------------------------------------------ formatting

/** 30 → "0.30%". */
export const formatBps = formatFeeBps;

/** "0.25" or "0.25%" → 25. Refuses more than 2 decimals, negatives and anything above the 1 % hard ceiling. */
export function parsePercentToBps(input: string): number {
  const s = input.trim().replace(/%$/, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error('Enter a percentage like 0.25 (at most two decimals).');
  const [i, f = ''] = s.split('.');
  const bps = Number(i) * 100 + Number(f.padEnd(2, '0'));
  if (bps > FEE_HARD_CAP_BPS) throw new Error('Fees can never be above 1.00%.');
  return bps;
}

/** fee = floor(amount × bps / 10000), as every Omega contract computes it. */
export function feeOf(amount: bigint, bps: number): bigint {
  if (bps < 0 || bps > FEE_HARD_CAP_BPS) throw new Error('bps out of range');
  return (amount * BigInt(bps)) / 10_000n;
}

/** "in 1 d 4 h", "in 3 h 12 min", "now". */
export function formatCountdown(seconds: number): string {
  if (seconds <= 0) return 'now';
  const d = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `in ${d} d ${h} h`;
  if (h > 0) return `in ${h} h ${m} min`;
  return `in ${Math.max(1, m)} min`;
}

// ------------------------------------------------------------------------------------------------ reading

export interface FeeRow {
  product: FeeProduct;
  bps: number;
  /** A queued change, public until `eta` (unix seconds). */
  pending?: { bps: number; eta: number };
}

export interface FeeTable {
  chainId: number;
  address: Address;
  owner: Address;
  guardian: Address;
  feeRecipient: Address;
  timelockSeconds: number;
  pendingTimelock?: { seconds: number; eta: number };
  rows: FeeRow[];
  stables: Address[];
  /** Where the numbers come from: 'onchain' (read now) or 'approved-defaults' (not deployed yet). */
  source: 'onchain' | 'approved-defaults';
  readAt: number;
}

/** The founder-approved starting table, shown until OmegaFeeConfig is deployed. */
export function defaultFeeTable(chainId: number, now = Date.now()): FeeTable {
  const z = '0x0000000000000000000000000000000000000000' as Address;
  return {
    chainId,
    address: z,
    owner: z,
    guardian: z,
    feeRecipient: z,
    timelockSeconds: FEE_TIMELOCK_DEFAULT_SECONDS,
    rows: FEE_PRODUCTS.map((p) => ({ product: p, bps: p.startingBps })),
    stables: [],
    source: 'approved-defaults',
    readAt: now,
  };
}

/** Read the live table (read-only). */
export async function readFeeTable(rc: ReadClient, address: Address, now = Date.now()): Promise<FeeTable> {
  const a = getAddress(address);
  const r = <T>(functionName: string, args: readonly unknown[] = []) =>
    rc.client.readContract({ address: a, abi: OMEGA_FEE_CONFIG_ABI, functionName: functionName as never, args: args as never }) as Promise<T>;
  const [owner, guardian, feeRecipient, timelock, ptl, ptlEta, stables] = await Promise.all([
    r<Address>('owner'),
    r<Address>('guardian'),
    r<Address>('feeRecipient'),
    r<bigint>('timelock'),
    r<bigint>('pendingTimelock'),
    r<bigint>('pendingTimelockEta'),
    r<readonly Address[]>('stables'),
  ]);
  const rows = await Promise.all(
    FEE_PRODUCTS.map(async (p): Promise<FeeRow> => {
      const [bps, pend] = await Promise.all([r<number>('feeBps', [p.id]), r<readonly [number, bigint]>('pendingFee', [p.id])]);
      const row: FeeRow = { product: p, bps: Number(bps) };
      if (pend[1] !== 0n) row.pending = { bps: Number(pend[0]), eta: Number(pend[1]) };
      return row;
    }),
  );
  return {
    chainId: rc.chain.id,
    address: a,
    owner: getAddress(owner),
    guardian: getAddress(guardian),
    feeRecipient: getAddress(feeRecipient),
    timelockSeconds: Number(timelock),
    ...(ptlEta !== 0n ? { pendingTimelock: { seconds: Number(ptl), eta: Number(ptlEta) } } : {}),
    rows,
    stables: stables.map((s) => getAddress(s)),
    source: 'onchain',
    readAt: now,
  };
}

export interface ScheduledFeeChange {
  label: string;
  fromBps: number;
  toBps: number;
  /** unix seconds */
  eta: number;
  /** Plain sentence, e.g. "Swap fee: 0.30% → 0.40% on 16 Dec 2026, 14:00 UTC (in 1 d 4 h)". */
  text: string;
}

const utc = (s: number) => new Date(s * 1000).toUTCString().replace(/:\d\d GMT$/, ' UTC').replace(/^\w+, /, '');

/** Queued changes, soonest first, in plain language. */
export function scheduledFeeChanges(t: FeeTable, nowSeconds = Math.floor(Date.now() / 1000)): ScheduledFeeChange[] {
  return t.rows
    .filter((r) => r.pending)
    .map((r) => {
      const p = r.pending!;
      const when = p.eta <= nowSeconds ? 'can apply now' : `on ${utc(p.eta)} (${formatCountdown(p.eta - nowSeconds)})`;
      return { label: r.product.label, fromBps: r.bps, toBps: p.bps, eta: p.eta, text: `${r.product.label}: ${formatBps(r.bps)} → ${formatBps(p.bps)} ${when}` };
    })
    .sort((a, b) => a.eta - b.eta);
}

// ------------------------------------------------------------------------------------------------ building (never sending)

export interface FeeCall {
  to: Address;
  data: Hex;
  value: 0n;
  /** What the multisig is about to sign, in plain language. */
  summary: string;
  /** For changes: 'immediate' or the earliest time it can take effect (unix seconds). */
  effect: 'immediate' | { queuedUntil: number } | 'n/a';
}

const call = (config: Address, functionName: string, args: readonly unknown[], summary: string, effect: FeeCall['effect']): FeeCall => ({
  to: getAddress(config),
  data: encodeFunctionData({ abi: OMEGA_FEE_CONFIG_ABI, functionName: functionName as never, args: args as never }),
  value: 0n,
  summary,
  effect,
});

/**
 * setFee for one product. Same or lower: applies when the multisig transaction executes. Higher: queued, applies after
 * the timelock (someone then sends `applyFee`, which anyone may do).
 */
export function buildSetFee(config: Address, key: FeeProductKey, currentBps: number, nextBps: number, timelockSeconds: number, nowSeconds = Math.floor(Date.now() / 1000)): FeeCall {
  if (!Number.isInteger(nextBps) || nextBps < 0 || nextBps > FEE_HARD_CAP_BPS) throw new Error('Fees can never be above 1.00%.');
  const p = feeProduct(key);
  const lower = nextBps <= currentBps;
  const summary = lower
    ? `${p.label}: ${formatBps(currentBps)} → ${formatBps(nextBps)}. Takes effect as soon as the multisig transaction executes.`
    : `${p.label}: ${formatBps(currentBps)} → ${formatBps(nextBps)}. Announced now; takes effect ${formatCountdown(timelockSeconds)} after execution (timelock), then anyone can apply it.`;
  return call(config, 'setFee', [p.id, nextBps], summary, lower ? 'immediate' : { queuedUntil: nowSeconds + timelockSeconds });
}

export const buildApplyFee = (config: Address, key: FeeProductKey): FeeCall =>
  call(config, 'applyFee', [feeProduct(key).id], `Apply the announced ${feeProduct(key).label.toLowerCase()} change (allowed once its date has passed; anyone may send this).`, 'n/a');

export const buildCancelFee = (config: Address, key: FeeProductKey): FeeCall =>
  call(config, 'cancelFee', [feeProduct(key).id], `Cancel the announced ${feeProduct(key).label.toLowerCase()} change. The current fee stays.`, 'immediate');

export const buildZeroAll = (config: Address): FeeCall =>
  call(config, 'zeroAll', [], 'Emergency: set every Omega fee to 0.00% now and cancel every announced increase. Restoring fees later needs the timelock again.', 'immediate');

export function buildSetTimelock(config: Address, currentSeconds: number, nextSeconds: number): FeeCall {
  if (nextSeconds < FEE_TIMELOCK_MIN_SECONDS || nextSeconds > FEE_TIMELOCK_MAX_SECONDS) throw new Error('The notice period must be between 24 hours and 14 days.');
  const longer = nextSeconds >= currentSeconds;
  const h = (s: number) => `${Math.round(s / 3600)} h`;
  return call(config, 'setTimelock', [BigInt(nextSeconds)], longer ? `Notice period for fee increases: ${h(currentSeconds)} → ${h(nextSeconds)}. Takes effect at once.` : `Notice period for fee increases: ${h(currentSeconds)} → ${h(nextSeconds)}. Shortening waits the current ${h(currentSeconds)} first.`, longer ? 'immediate' : { queuedUntil: Math.floor(Date.now() / 1000) + currentSeconds });
}

export const buildAddStable = (config: Address, token: Address): FeeCall =>
  call(config, 'addStable', [getAddress(token)], `Add ${getAddress(token)} to the stablecoin list (lower fee for stablecoin pairs). Takes effect at once.`, 'immediate');

export const buildQueueStableRemoval = (config: Address, token: Address, timelockSeconds: number): FeeCall =>
  call(config, 'queueStableRemoval', [getAddress(token)], `Remove ${getAddress(token)} from the stablecoin list. Its pairs pay the normal swap fee after the notice period.`, { queuedUntil: Math.floor(Date.now() / 1000) + timelockSeconds });

/**
 * Safe Transaction Builder batch JSON (version 1.0) for the multisig to import and review. Built only; nothing is sent.
 */
export function safeBatchJson(chainId: number, calls: readonly FeeCall[], name = 'Omega fee change'): string {
  return JSON.stringify(
    {
      version: '1.0',
      chainId: String(chainId),
      createdAt: Date.now(),
      meta: { name, description: calls.map((c) => c.summary).join(' | ') },
      transactions: calls.map((c) => ({ to: c.to, value: '0', data: c.data, contractMethod: null, contractInputsValues: null })),
    },
    null,
    2,
  );
}
