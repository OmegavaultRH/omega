/**
 * Omega privacy relay core. Two modes:
 *   - anvil (default): local anvil 31337 only; Robinhood Chain ids are refused; sends from an anvil unlocked account.
 *   - live: exactly one configured chain id (e.g. 4663); the RPC's eth_chainId must equal it; a local signer
 *     (wallet.ts) signs and sends raw transactions and the relay waits for the receipt.
 *
 * The relay accepts exactly one kind of job: `withdraw(w, proof, pub)` on an allowlisted classical privacy pool,
 * optionally a shielded action (non-empty `w.data`, recipient = an allowlisted action adapter). It never sees note
 * secrets (the client proves locally). Callers are a scoped bearer token, or, with public jobs enabled, anyone
 * (limited per IP by the server; the proof binds recipient, fee and data, so the relay can only lose its own gas).
 * Checks, in order: scope → chain id → pool allowlist → (action: scope allows actions, adapter allowlisted, swap
 * deadline ≥ now + 120 s) → caller's revert budget (per client IP hash and per scope) → processor / fee recipient are
 * ours → fee ≥ quote (actions: higher minimum) and ≤ withdrawn value → signer balance not empty → RPC chain → context
 * recomputed and equal to public signal 5 → ASP root current → nullifier not seen locally → nullifier not spent onchain
 * → eth_call simulation → (live) fee ≥ estimated gas × min(2 × base fee, cap) × 1.2 → submit (→ receipt in live mode;
 * receipts that time out are reconciled later by `reconcilePending`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { decodeAbiParameters, getAddress, isAddress, keccak256, toHex, type Hex } from 'viem';
import { z } from 'zod';
import { computeContext, isAction, MAX_ACTION_DATA_BYTES, type Withdrawal } from './context.ts';
import { encodeWithdraw, type PlonkProof, type PublicSignals, type RelayerChain } from './chain.ts';
import type { ReplayStore } from './store.ts';
import type { Logger } from './log.ts';

export const LOCAL_CHAIN_ID = 31337;
export type RelayMode = 'anvil' | 'live';
export type Maturity = 'local-prototype' | 'live';
export const REFUSED_CHAIN_IDS = [4663, 46630] as const;
const UINT256_MAX = (1n << 256n) - 1n;

export class RelayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;
  constructor(status: number, code: string, message: string, retryAfter?: number) {
    super(message);
    this.name = 'RelayError';
    this.status = status;
    this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

export interface TokenScope {
  /** hex sha256 of the bearer token; the token itself is never stored server side. */
  hash: string;
  pools: string[];
  action: 'withdraw';
  /** Shielded actions (spend into an allowlisted adapter). Default false: plain withdrawals only. */
  actions?: boolean;
  /** unix seconds */
  expiresAt: number;
}

export interface RelayerConfig {
  poolAllowlist: string[];
  processor: string;
  feeRecipient: string;
  /** Minimum relay fee for pools without an entry in `minFees` (pool asset base units). */
  minFee: bigint;
  /**
   * Minimum relay fee per pool (lowercase address → pool asset base units). Pools hold different assets (ETH in wei,
   * USDG in 6-decimal units), so one number cannot be right for all of them (red team RT3-REL-01).
   */
  minFees?: Record<string, bigint>;
  /**
   * After a job's transaction reverts on chain, the same nullifier is refused for this long (default 10 min). Without
   * it a proof that passes simulation but reverts when mined (a swap deadline of "now", a tight minAmountOut) could be
   * re-sent in a loop at the relay's gas cost (red team RT3-REL-02).
   */
  revertCooldownMs?: number;
  /**
   * Reverted jobs allowed per hour per client (IP hash) and per scope (token, or the public caller) before further jobs
   * from them are refused (default 2). Each revert costs the relay gas and the caller nothing, so a few notes with
   * proofs built to revert would otherwise burn the hourly gas budget indefinitely (red team M1).
   */
  maxRevertsPerHour?: number;
  /**
   * A job sent but not yet known mined counts against its caller's revert budget for at most this long (default
   * 15 min), so a dropped transaction cannot lock a caller out forever.
   */
  pendingHoldMs?: number;
  /**
   * ShieldedSwapAdapter addresses (subset of `actionAdapters`): their action data is decoded and a swap whose deadline
   * is less than `minActionDeadlineS` (default 120 s) away is refused, because it can pass simulation and revert when
   * mined.
   */
  swapAdapters?: string[];
  minActionDeadlineS?: number;
  /** Minimum fee for shielded actions, in percent of the pool's minimum fee (default 300: three times). */
  actionFeePct?: number;
  /** Gas-indexed minimum fee (live mode). Absent: only the static per-pool minimum applies. */
  gasFee?: GasFeeConfig;
  tokens: TokenScope[];
  /** Shielded-action adapters (ShieldedSwap/Send/BridgeAdapter) this relay will submit actions to. Default none. */
  actionAdapters?: string[];
  quoteTtlSeconds?: number;
  /**
   * OmegaFeeConfig address. When set, the quote shows the live RELAY_MARGIN (the Omega fee on private sends and
   * bridge-outs). That fee is NOT paid to this relay: the send / bridge adapter takes it on chain and pushes it to the
   * privacy OmegaFeeSink → FeeCollector (40/50/10). `relayFee` (to `feeRecipient`) covers network cost only.
   */
  feeConfig?: string;
  /** 'anvil' (default) or 'live'. */
  mode?: RelayMode;
  /** Live mode: the one chain id accepted (jobs and RPC). Ignored in anvil mode (31337). */
  chainId?: number;
  /** Accept jobs without a bearer token (per-IP limits in the server). Public callers may use allowlisted adapters. */
  publicJobs?: boolean;
  /** Gate checked before any RPC work, e.g. the signer balance. Return an error to refuse new jobs. */
  jobGate?: () => RelayError | null;
  /** Live mode: wait for the receipt before answering (default true when the chain supports it). */
  waitForReceipt?: boolean;
  /** Live quotes held at once (default 10,000). When full, new quotes are refused; existing ones are never dropped. */
  maxQuotes?: number;
  now?: () => number;
}

export type PoolAsset = { kind: 'eth' } | { kind: 'usd'; decimals: number };

/**
 * relayFee ≥ estimatedGas × min(baseFee × 2, maxGasPriceWei) × marginPct / 100, converted to the pool asset: exact for
 * ETH pools; USD pools use `ethUsdMicro` (USD per ETH × 10⁶, set at or above the market price).
 */
export interface GasFeeConfig {
  maxGasPriceWei: bigint;
  /** Default 120. */
  marginPct?: number;
  /** lowercase pool → asset. A pool without an entry is refused. */
  poolAssets: Record<string, PoolAsset>;
  ethUsdMicro?: bigint;
  /** Gas assumed by /v1/quote (no transaction yet): plain withdrawal / shielded action. Defaults 600k / 1.5M. */
  quoteGas?: { withdraw: bigint; action: bigint };
}

/** ABI of ShieldedSwapAdapter.SwapAction (contracts/src/privacy/actions/ShieldedSwapAdapter.sol). */
const SWAP_ACTION = [
  {
    type: 'tuple',
    components: [
      { name: 'router', type: 'address' },
      { name: 'poolFee', type: 'uint24' },
      { name: 'minAmountOut', type: 'uint256' },
      { name: 'deadline', type: 'uint64' },
      { name: 'outputPool', type: 'address' },
      { name: 'outputPrecommitment', type: 'uint256' },
      { name: 'exitCommitment', type: 'bytes32' },
      { name: 'maxFeeBps', type: 'uint16' },
    ],
  },
] as const;

/** Deadline (unix s) of ShieldedSwapAdapter action data, or null when the data does not decode as a SwapAction. */
export function swapDeadline(data: Hex): bigint | null {
  try {
    const [a] = decodeAbiParameters(SWAP_ACTION, data);
    return a.deadline;
  } catch {
    return null;
  }
}

/** Minimum fee in pool-asset base units for `gas` at `baseFee` (see GasFeeConfig). */
export function networkFee(g: GasFeeConfig, asset: PoolAsset, gas: bigint, baseFee: bigint): bigint {
  const double = baseFee * 2n;
  const price = double < g.maxGasPriceWei ? double : g.maxGasPriceWei;
  const pct = BigInt(g.marginPct ?? 120);
  const wei = (gas * price * pct + 99n) / 100n;
  if (asset.kind === 'eth') return wei;
  if (!g.ethUsdMicro || g.ethUsdMicro <= 0n) throw new RelayError(503, 'fee_price_unset', 'the relay has no ETH/USD price for this pool');
  const den = 10n ** 24n; // 1e18 wei per ETH × 1e6 micro-USD per USD
  return (wei * g.ethUsdMicro * 10n ** BigInt(asset.decimals) + den - 1n) / den;
}

/** keccak256("RELAY_MARGIN"), the OmegaFeeConfig product id of the private send / bridge-out fee. */
export const RELAY_MARGIN_PRODUCT = keccak256(toHex('RELAY_MARGIN'));
const MAX_FEE_BPS = 100;

const addr = z.string().refine((s) => isAddress(s, { strict: false }), 'invalid address').transform((s) => getAddress(s));
const hexData = z
  .string()
  .regex(/^0x([0-9a-fA-F]{2})*$/, 'even-length 0x hex expected')
  .refine((s) => (s.length - 2) / 2 <= MAX_ACTION_DATA_BYTES, `data exceeds ${MAX_ACTION_DATA_BYTES} bytes`)
  .transform((s) => s.toLowerCase() as `0x${string}`);
const u256 = z
  .string()
  .regex(/^\d{1,78}$/, 'decimal string expected')
  .transform((s) => BigInt(s))
  .refine((v) => v <= UINT256_MAX, 'exceeds uint256');

const BN254_R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const fe = u256.refine((v) => v < BN254_R, 'not a BN254 field element');

export const JobBody = z
  .object({
    chainId: z.number().int().positive(),
    pool: addr,
    withdrawal: z
      .object({ processor: addr, recipient: addr, feeRecipient: addr, relayFee: u256, data: hexData.default('0x') })
      .strict(),
    // PLONK proof: uint256[24] (snarkjs plonk.exportSolidityCallData order).
    proof: z.array(u256).length(24),
    // The pool rejects public signals >= the BN254 scalar field (InvalidPublicSignal); refuse them here first.
    publicSignals: z.tuple([fe, fe, fe, fe, fe, fe]),
    quoteId: z.string().uuid().optional(),
  })
  .strict();
export type JobInput = z.input<typeof JobBody>;

export const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');

export interface Quote {
  quoteId: string;
  chainId: number;
  pool: string;
  /** Minimum relayFee for a plain withdrawal (max of the configured floor and the current network cost). */
  minFee: string;
  /** Minimum relayFee for a shielded action. */
  actionMinFee: string;
  /** Network part of the minimum at the current base fee (null when not gas-indexed or unreadable). */
  networkFee: { withdraw: string; action: string; baseFeeWei: string } | null;
  feeRecipient: string;
  processor: string;
  expiresAt: string;
  /** What `minFee` (paid to `feeRecipient`) is for: network cost only, no margin. */
  relayFeeCovers: 'network_cost_only';
  /**
   * Omega fee on top of network cost for private sends and bridge-outs (RELAY_MARGIN), read from OmegaFeeConfig.
   * Taken on chain by the adapter, sent to the FeeCollector, never to this relay. Sign `maxFeeBps` ≥ `bps` in the
   * action data, or the adapter refuses and the note stays unspent. bps = null when the rate could not be read.
   */
  omegaFee: { product: 'RELAY_MARGIN'; bps: number | null; source: 'onchain' | 'not_configured' | 'unavailable'; appliesTo: 'private send and private bridge-out'; paidTo: 'FeeCollector (via privacy fee sink)' };
  maturity: Maturity;
}

export interface JobResult {
  jobId: string;
  status: 'submitted';
  txHash: string;
  replayed: boolean;
  /** Live mode: 'success' once mined, 'pending' if the receipt did not arrive in time (see GET /v1/jobs/{jobId}). */
  receipt?: 'success' | 'pending';
}

/** Scope used for public (tokenless) jobs: every allowlisted pool, shielded actions to allowlisted adapters. */
export const PUBLIC_SCOPE_PREFIX = 'public:';

export function createRelayer(cfg: RelayerConfig, chain: RelayerChain, store: ReplayStore, log: Logger) {
  const now = cfg.now ?? Date.now;
  const mode: RelayMode = cfg.mode ?? 'anvil';
  const chainId: number = mode === 'live' ? (cfg.chainId ?? Number.NaN) : LOCAL_CHAIN_ID;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('live mode needs one chain id');
  if (mode === 'live' && chainId === LOCAL_CHAIN_ID) throw new Error('live mode refuses chain id 31337: use anvil mode');
  const maturity: Maturity = mode === 'live' ? 'live' : 'local-prototype';
  let rpcCheckedAt = -Infinity;
  const allow = new Set(cfg.poolAllowlist.map((p) => p.toLowerCase()));
  const adapters = new Set((cfg.actionAdapters ?? []).map((a) => a.toLowerCase()));
  const processor = getAddress(cfg.processor);
  const feeRecipient = getAddress(cfg.feeRecipient);
  const quotes = new Map<string, { pool: string; minFee: bigint; actionMinFee: bigint; expiresAt: number }>();
  const swapAdapters = new Set((cfg.swapAdapters ?? []).map((a) => a.toLowerCase()));
  const minDeadlineS = BigInt(cfg.minActionDeadlineS ?? 120);
  const actionFeePct = BigInt(cfg.actionFeePct ?? 300);
  const maxReverts = cfg.maxRevertsPerHour ?? 2;
  /** budget key → revert times (ms) in the last hour. */
  const reverts = new Map<string, number[]>();
  /** jobs sent but not yet known mined: jobId → budget keys charged if it reverts later. Bounded. */
  const pendingKeys = new Map<string, string[]>();
  /**
   * Red team RT6-REL-01: jobs that may still revert, per budget key. The budget used to count only reverts already
   * seen, so a caller could send N doomed jobs at once (or while earlier ones awaited receipts): all N passed the
   * check before the first revert was booked, i.e. N reverts per hour instead of `maxRevertsPerHour`. A job now holds
   * a slot from the check until its outcome is known: `active` while inside submitJob, `held` while its receipt is
   * pending (until reconciled, or `pendingHoldMs`).
   */
  const active = new Map<string, number>();
  const held = new Map<string, { keys: string[]; until: number }>();
  const heldCount = new Map<string, number>();
  const pendingHoldMs = cfg.pendingHoldMs ?? 15 * 60_000;
  let baseFeeMemo: { at: number; value: bigint } | null = null;
  const ttl = (cfg.quoteTtlSeconds ?? 300) * 1000;
  const maxQuotes = cfg.maxQuotes ?? 10_000;
  const revertCooldownMs = cfg.revertCooldownMs ?? 10 * 60_000;
  const minFees = new Map(Object.entries(cfg.minFees ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const minFeeFor = (poolLc: string): bigint => minFees.get(poolLc) ?? cfg.minFee;
  const actionMinFeeFor = (poolLc: string): bigint => (minFeeFor(poolLc) * actionFeePct + 99n) / 100n;

  const HOUR = 3_600_000;
  function revertTimes(key: string): number[] {
    const cut = now() - HOUR;
    const l = (reverts.get(key) ?? []).filter((t) => t > cut);
    if (l.length) reverts.set(key, l);
    else reverts.delete(key);
    return l;
  }
  function budgetKeys(scope: TokenScope, clientKey: string | null): string[] {
    const keys = [`scope:${scope.hash}`];
    if (clientKey) keys.push(`client:${sha256Hex(clientKey)}`);
    return keys;
  }
  function checkRevertBudget(keys: string[]) {
    for (const k of keys) {
      const l = revertTimes(k);
      if (l.length >= maxReverts) {
        throw new RelayError(429, 'revert_budget', 'too many of your recent jobs reverted on chain; retry later or submit it yourself', Math.max(1, Math.ceil((l[0]! + HOUR - now()) / 1000)));
      }
    }
  }
  const bump = (m: Map<string, number>, k: string, d: number) => {
    const n = (m.get(k) ?? 0) + d;
    if (n > 0) m.set(k, n);
    else m.delete(k);
  };
  function unhold(jobId: string) {
    const h = held.get(jobId);
    if (!h) return;
    held.delete(jobId);
    for (const k of h.keys) bump(heldCount, k, -1);
  }
  function inFlight(k: string): number {
    for (const [id, h] of held) {
      if (h.until > now()) break; // insertion order = expiry order
      unhold(id);
    }
    return (active.get(k) ?? 0) + (heldCount.get(k) ?? 0);
  }
  /** Take one in-flight slot per key, or refuse when outcomes still unknown could exceed the revert budget. */
  function claimSlot(keys: string[]) {
    for (const k of keys) {
      if (revertTimes(k).length + inFlight(k) >= maxReverts) {
        throw new RelayError(429, 'jobs_in_flight', 'wait for your earlier jobs to be mined before sending more', 15);
      }
    }
    for (const k of keys) bump(active, k, 1);
  }
  function chargeRevert(keys: string[]) {
    if (reverts.size > 50_000) for (const k of [...reverts.keys()]) revertTimes(k); // drop expired keys
    for (const k of keys) reverts.set(k, [...revertTimes(k), now()]);
  }
  function trackPending(jobId: string, keys: string[]) {
    if (pendingKeys.size >= 10_000) {
      const oldest = pendingKeys.keys().next().value!;
      pendingKeys.delete(oldest);
      unhold(oldest);
    }
    pendingKeys.set(jobId, keys);
    // Only hold the slot when the outcome can be learned later (reconciliation); otherwise it would never be freed.
    if (chain.receiptOf) {
      held.set(jobId, { keys, until: now() + pendingHoldMs });
      for (const k of keys) bump(heldCount, k, 1);
    }
  }

  /** Current base fee (memoised 10 s: the quote endpoint is unauthenticated). */
  async function currentBaseFee(): Promise<bigint> {
    if (!chain.baseFee) throw new RelayError(503, 'fee_unavailable', 'the relay cannot read the network fee');
    if (baseFeeMemo && now() - baseFeeMemo.at < 10_000) return baseFeeMemo.value;
    const value = await chain.baseFee();
    baseFeeMemo = { at: now(), value };
    return value;
  }
  function assetOf(poolLc: string): PoolAsset {
    const a = cfg.gasFee?.poolAssets[poolLc];
    if (!a) throw new RelayError(503, 'pool_asset_unknown', 'the relay has no fee asset for this pool');
    return a;
  }
  let lastSweep = -Infinity;
  let feeMemo: { at: number; value: Quote['omegaFee'] } | null = null;

  function authenticate(authorization: string | undefined): TokenScope {
    const m = /^Bearer ([A-Za-z0-9._~+/=-]{16,512})$/.exec(authorization ?? '');
    if (!m) throw new RelayError(401, 'unauthenticated', 'missing or malformed bearer token');
    const h = sha256Hex(m[1]!);
    const scope = cfg.tokens.find((t) => t.hash.toLowerCase() === h);
    if (!scope) throw new RelayError(401, 'unauthenticated', 'unknown token');
    if (scope.expiresAt * 1000 <= now()) throw new RelayError(401, 'token_expired', 'token expired');
    if (scope.action !== 'withdraw') throw new RelayError(403, 'scope_denied', 'token not scoped for withdraw');
    return scope;
  }

  /** Scope for a tokenless job (public mode), keyed by the caller's rate-limit key so idempotency keys do not mix. */
  function publicScope(clientKey: string): TokenScope {
    if (!cfg.publicJobs) throw new RelayError(401, 'unauthenticated', 'missing or malformed bearer token');
    return { hash: `${PUBLIC_SCOPE_PREFIX}${sha256Hex(clientKey)}`, pools: [...allow], action: 'withdraw', actions: true, expiresAt: Number.MAX_SAFE_INTEGER };
  }

  /**
   * The quote endpoint is unauthenticated: read the fee at most every 10 s so each quote request is not also an RPC
   * call (red team REL-03). Never trusted for safety: the adapters enforce the rate on chain.
   */
  async function omegaFee(): Promise<Quote['omegaFee']> {
    if (feeMemo && now() - feeMemo.at < 10_000) return feeMemo.value;
    const value = await readOmegaFee();
    feeMemo = { at: now(), value };
    return value;
  }

  async function readOmegaFee(): Promise<Quote['omegaFee']> {
    const base = { product: 'RELAY_MARGIN', appliesTo: 'private send and private bridge-out', paidTo: 'FeeCollector (via privacy fee sink)' } as const;
    if (!cfg.feeConfig || !chain.feeBps) return { ...base, bps: null, source: 'not_configured' };
    try {
      const bps = await chain.feeBps(getAddress(cfg.feeConfig), RELAY_MARGIN_PRODUCT);
      if (!Number.isInteger(bps) || bps < 0 || bps > MAX_FEE_BPS) return { ...base, bps: null, source: 'unavailable' };
      return { ...base, bps, source: 'onchain' };
    } catch {
      return { ...base, bps: null, source: 'unavailable' };
    }
  }

  async function quote(poolRaw: string): Promise<Quote> {
    const pool = addr.safeParse(poolRaw);
    if (!pool.success) throw new RelayError(400, 'invalid_request', 'pool must be an address');
    if (!allow.has(pool.data.toLowerCase())) throw new RelayError(403, 'pool_not_allowed', 'pool is not allowlisted');
    // Red team REL-01: this used to clear EVERY live quote once 10,000 existed, so anyone could flood
    // unauthenticated quote requests and make honest jobs fail with quote_unknown. Expired quotes are swept at
    // most once a second (the sweep is O(n)); when the table is still full, new quotes are refused instead.
    if (quotes.size >= maxQuotes || now() - lastSweep >= 1_000) {
      lastSweep = now();
      for (const [id, q] of quotes) if (q.expiresAt <= now()) quotes.delete(id);
    }
    if (quotes.size >= maxQuotes) throw new RelayError(503, 'quote_capacity', 'too many open quotes; retry later or submit without a quoteId', 30);
    const quoteId = randomUUID();
    const expiresAt = now() + ttl;
    const poolLc = pool.data.toLowerCase();
    let fee = minFeeFor(poolLc);
    let actionFee = actionMinFeeFor(poolLc);
    let net: Quote['networkFee'] = null;
    if (cfg.gasFee) {
      const g = cfg.gasFee;
      const asset = assetOf(poolLc);
      const base = await currentBaseFee().catch(() => {
        throw new RelayError(503, 'fee_unavailable', 'the relay cannot read the network fee; retry later', 10);
      });
      const qg = g.quoteGas ?? { withdraw: 600_000n, action: 1_500_000n };
      const w = networkFee(g, asset, qg.withdraw, base);
      const a = networkFee(g, asset, qg.action, base);
      net = { withdraw: w.toString(), action: a.toString(), baseFeeWei: base.toString() };
      if (w > fee) fee = w;
      if (a > actionFee) actionFee = a;
    }
    quotes.set(quoteId, { pool: poolLc, minFee: fee, actionMinFee: actionFee, expiresAt });
    return {
      quoteId,
      chainId,
      pool: pool.data,
      minFee: fee.toString(),
      actionMinFee: actionFee.toString(),
      networkFee: net,
      feeRecipient,
      processor,
      expiresAt: new Date(expiresAt).toISOString(),
      relayFeeCovers: 'network_cost_only',
      omegaFee: await omegaFee(),
      maturity,
    };
  }

  /**
   * `clientKey`: the caller's rate-limit key (IP); with the scope it keys the revert budget. Null for direct calls.
   */
  async function submitJob(body: unknown, scope: TokenScope, idempotencyKey: string | null, requestId: string, clientKey: string | null = null): Promise<JobResult> {
    if (idempotencyKey !== null && !/^[A-Za-z0-9_-]{8,128}$/.test(idempotencyKey)) {
      throw new RelayError(400, 'invalid_request', 'idempotency-key must be 8-128 chars [A-Za-z0-9_-]');
    }
    // Idempotent retry: same key returns the original result, nothing is resubmitted.
    if (idempotencyKey) {
      const prev = store.getByIdempotencyKey(sha256Hex(`${scope.hash}:${idempotencyKey}`));
      if (prev && (prev.status === 'submitted' || prev.status === 'confirmed') && prev.txHash) return { jobId: prev.jobId, status: 'submitted', txHash: prev.txHash, replayed: true };
    }
    const parsed = JobBody.safeParse(body);
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      throw new RelayError(400, 'invalid_request', `${i?.path.join('.') || 'body'}: ${i?.message ?? 'invalid'}`);
    }
    const j = parsed.data;
    if (mode === 'anvil') {
      if ((REFUSED_CHAIN_IDS as readonly number[]).includes(j.chainId)) {
        throw new RelayError(400, 'chain_refused', 'Robinhood Chain mainnet/testnet are refused: this relay runs in local anvil mode');
      }
      if (j.chainId !== LOCAL_CHAIN_ID) throw new RelayError(400, 'chain_refused', 'only local anvil (31337) is accepted');
    } else if (j.chainId !== chainId) {
      throw new RelayError(400, 'chain_refused', `only chain ${chainId} is accepted`);
    }
    const poolLc = j.pool.toLowerCase();
    if (!allow.has(poolLc) || !scope.pools.map((p) => p.toLowerCase()).includes(poolLc)) {
      throw new RelayError(403, 'pool_not_allowed', 'pool is not allowlisted for this token');
    }
    const w: Withdrawal = j.withdrawal as Withdrawal;
    const action = isAction(w);
    if (action) {
      if (!scope.actions) throw new RelayError(403, 'scope_denied', 'token not scoped for shielded actions');
      if (!adapters.has(w.recipient.toLowerCase())) {
        throw new RelayError(403, 'adapter_not_allowed', 'recipient is not an allowlisted shielded-action adapter');
      }
      if (swapAdapters.has(w.recipient.toLowerCase())) {
        const deadline = swapDeadline(w.data);
        if (deadline === null) throw new RelayError(400, 'invalid_action_data', 'swap action data does not decode');
        if (deadline < BigInt(Math.floor(now() / 1000)) + minDeadlineS) {
          throw new RelayError(400, 'deadline_too_soon', `swap deadline must be at least ${minDeadlineS} s after submission`);
        }
      }
    }
    const keys = budgetKeys(scope, clientKey);
    checkRevertBudget(keys);
    claimSlot(keys);
    try {
      return await submitChecked(j, w, action, poolLc, keys, idempotencyKey, scope, requestId);
    } finally {
      for (const k of keys) bump(active, k, -1);
    }
  }

  async function submitChecked(j: z.output<typeof JobBody>, w: Withdrawal, action: boolean, poolLc: string, keys: string[], idempotencyKey: string | null, scope: TokenScope, requestId: string): Promise<JobResult> {
    if (w.processor !== processor) throw new RelayError(400, 'processor_mismatch', 'withdrawal.processor must be this relay');
    if (w.feeRecipient !== feeRecipient) throw new RelayError(400, 'fee_recipient_mismatch', 'withdrawal.feeRecipient must be the quoted fee recipient');
    const [newCommitment, nullifierHash, withdrawnValue] = j.publicSignals;
    void newCommitment;
    let minFee = action ? actionMinFeeFor(poolLc) : minFeeFor(poolLc);
    if (j.quoteId) {
      const q = quotes.get(j.quoteId);
      if (!q || q.pool !== poolLc) throw new RelayError(400, 'quote_unknown', 'quote not found for this pool');
      if (q.expiresAt <= now()) throw new RelayError(400, 'quote_expired', 'quote expired; request a new one');
      minFee = action ? q.actionMinFee : q.minFee;
    }
    if (w.relayFee < minFee) throw new RelayError(400, 'fee_below_quote', 'relayFee is below the quoted minimum fee');
    if (w.relayFee > withdrawnValue) throw new RelayError(400, 'fee_exceeds_value', 'relayFee exceeds withdrawn value');
    const gate = cfg.jobGate?.();
    if (gate) throw gate;

    if (mode === 'anvil') {
      // RPC sanity: must be anvil 31337, never a live network.
      const [rpcChain, isAnvil] = await Promise.all([chain.chainId(), chain.isAnvil()]);
      if (rpcChain !== LOCAL_CHAIN_ID || !isAnvil) throw new RelayError(503, 'rpc_refused', 'configured RPC is not a local anvil node');
    } else if (now() - rpcCheckedAt > 30_000) {
      // Live: the RPC must still be the configured chain (re-checked at most every 30 s).
      if ((await chain.chainId()) !== chainId) throw new RelayError(503, 'rpc_refused', `configured RPC is not chain ${chainId}`);
      rpcCheckedAt = now();
    }

    // Fee/recipient binding: the proof's context signal must commit to exactly this withdrawal.
    const scopeValue = await chain.poolScope(j.pool);
    const expected = computeContext(chainId, j.pool, scopeValue, w);
    if (expected !== j.publicSignals[5]) {
      throw new RelayError(400, 'fee_not_bound', 'public context does not commit to this processor/recipient/fee/data');
    }
    // The pool accepts only its CURRENT ASP root (public signal 4). A stale one would revert; say so precisely.
    if (chain.aspRoot && (await chain.aspRoot(j.pool)) !== j.publicSignals[4]) {
      throw new RelayError(409, 'asp_root_stale', 'the ASP root changed since this proof was made; fetch /v1/asp again and re-prove');
    }

    const nKey = nullifierHash.toString();
    const prev = store.getByNullifier(nKey);
    if (prev?.status === 'reverted' || prev?.status === 'failed') {
      const wait = prev.createdAt + revertCooldownMs - now();
      if (wait > 0) throw new RelayError(409, 'recently_reverted', 'the last transaction for this note reverted on chain; make a new proof (for example a later deadline) and retry later, or submit it yourself', Math.ceil(wait / 1000));
      store.release(prev.jobId);
    } else if (prev) throw new RelayError(409, 'replay', 'a job for this nullifier was already accepted');
    if (await chain.isSpent(j.pool, nullifierHash)) throw new RelayError(409, 'nullifier_spent', 'nullifier already spent onchain');

    const data = encodeWithdraw(w, j.proof as PlonkProof, j.publicSignals as PublicSignals);
    const tx = { from: processor as `0x${string}`, to: j.pool as `0x${string}`, data };
    const sim = await chain.simulate(tx);
    if (!sim.ok) throw new RelayError(422, 'simulation_failed', action ? 'shielded action simulation reverted' : 'withdraw simulation reverted');
    if (cfg.gasFee) {
      // Gas-indexed floor (red team M2): what this exact transaction costs at the current base fee.
      if (!chain.estimateGas) throw new RelayError(503, 'fee_unavailable', 'the relay cannot estimate gas');
      const asset = assetOf(poolLc);
      let gas: bigint;
      let base: bigint;
      try {
        [gas, base] = await Promise.all([chain.estimateGas(tx), currentBaseFee()]);
      } catch (e) {
        if (e instanceof RelayError) throw e;
        throw new RelayError(503, 'fee_unavailable', 'the relay cannot read the network fee; retry later', 10);
      }
      if (w.relayFee < networkFee(cfg.gasFee, asset, gas, base)) {
        throw new RelayError(400, 'fee_below_network_cost', 'relayFee is below the current network cost of this job; request a new quote and re-prove');
      }
    }

    const jobId = randomUUID();
    const idemKey = idempotencyKey ? sha256Hex(`${scope.hash}:${idempotencyKey}`) : null;
    if (!store.reserve({ jobId, nullifierHash: nKey, idempotencyKey: idemKey, status: 'reserved', txHash: null, createdAt: now() })) {
      throw new RelayError(409, 'replay', 'a job for this nullifier was already accepted');
    }
    let txHash: `0x${string}`;
    try {
      txHash = await chain.send(tx);
      store.update(jobId, 'submitted', txHash);
      log('job_submitted', { requestId, jobId });
    } catch (e) {
      store.release(jobId); // allow a later retry of the same note
      const code = (e as { code?: string }).code;
      log('job_submit_failed', { requestId, jobId, code: typeof code === 'string' ? code : 'send_failed' });
      if (code === 'gas_price_too_high' || code === 'spend_cap_reached') throw new RelayError(503, code, code === 'gas_price_too_high' ? 'network gas price is above the relay cap; retry later' : 'the relay reached its hourly gas budget; retry later', 60);
      if (code === 'gas_limit_too_high') throw new RelayError(422, code, 'this job needs more gas than the relay allows per transaction');
      throw new RelayError(502, 'submit_failed', 'transaction submission failed');
    }
    if (!chain.waitForReceipt || cfg.waitForReceipt === false) {
      trackPending(jobId, keys);
      return { jobId, status: 'submitted', txHash, replayed: false };
    }
    let receipt: Awaited<ReturnType<NonNullable<RelayerChain['waitForReceipt']>>>;
    try {
      receipt = await chain.waitForReceipt(txHash);
    } catch {
      trackPending(jobId, keys);
      log('job_receipt_pending', { requestId, jobId });
      return { jobId, status: 'submitted', txHash, replayed: false, receipt: 'pending' };
    }
    if (receipt.status !== 'success') {
      // Reverted: the note is not spent. Keep the nullifier blocked for `revertCooldownMs` (RT3-REL-02), then a retry
      // is checked again from scratch. The caller's revert budget is charged (M1).
      store.update(jobId, 'reverted', txHash);
      chargeRevert(keys);
      log('job_reverted', { requestId, jobId });
      throw new RelayError(502, 'tx_reverted', 'the transaction was mined but reverted; your note was not spent');
    }
    store.update(jobId, 'confirmed', txHash);
    log('job_confirmed', { requestId, jobId });
    return { jobId, status: 'submitted', txHash, replayed: false, receipt: 'success' };
  }

  /**
   * Jobs whose receipt did not arrive in time stay 'submitted'. Look their receipts up again: mined and reverted →
   * 'reverted' (nullifier cooldown + revert budget, as if seen at once), mined and successful → 'confirmed'.
   * Returns the number of jobs settled. Called periodically in live mode.
   */
  async function reconcilePending(limit = 100): Promise<number> {
    if (!chain.receiptOf) return 0;
    let settled = 0;
    for (const r of store.listByStatus('submitted', limit)) {
      if (!r.txHash) continue;
      let receipt: Awaited<ReturnType<NonNullable<RelayerChain['receiptOf']>>>;
      try {
        receipt = await chain.receiptOf(r.txHash as Hex);
      } catch {
        continue;
      }
      if (!receipt) continue;
      settled++;
      const keys = pendingKeys.get(r.jobId) ?? [];
      pendingKeys.delete(r.jobId);
      unhold(r.jobId);
      if (receipt.status === 'success') {
        store.update(r.jobId, 'confirmed', r.txHash);
        log('job_confirmed', { jobId: r.jobId, reconciled: true });
      } else {
        store.update(r.jobId, 'reverted', r.txHash);
        chargeRevert(keys);
        log('job_reverted', { jobId: r.jobId, reconciled: true });
      }
    }
    return settled;
  }

  /** Status of a job by id (no request data is kept, only the status and tx hash). */
  function getJob(jobId: string): { jobId: string; status: string; txHash: string | null } {
    if (!/^[0-9a-f-]{36}$/.test(jobId)) throw new RelayError(400, 'invalid_request', 'jobId must be a UUID');
    const r = store.getById(jobId);
    if (!r) throw new RelayError(404, 'job_unknown', 'no such job');
    return { jobId: r.jobId, status: r.status, txHash: r.txHash };
  }

  return {
    authenticate,
    publicScope,
    quote,
    submitJob,
    getJob,
    reconcilePending,
    mode,
    chainId,
    maturity,
    publicJobs: cfg.publicJobs === true,
    config: { processor, feeRecipient, minFee: cfg.minFee, minFees: Object.fromEntries(minFees), actionAdapters: [...adapters], swapAdapters: [...swapAdapters], gasIndexedFee: cfg.gasFee !== undefined, feeConfig: cfg.feeConfig ? getAddress(cfg.feeConfig) : null },
  };
}
export type Relayer = ReturnType<typeof createRelayer>;
