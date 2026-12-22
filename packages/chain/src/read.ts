/**
 * Read-only chain access: client creation, balances, fee estimates, simulation and finality.
 * Uses viem with an HTTP transport (works in browsers, extension service workers, React Native and Node).
 */
import {
  createPublicClient,
  fallback,
  http,
  keccak256,
  type Hex,
  type PublicClient,
  BaseError,
  ContractFunctionRevertedError,
  type Transport,
} from 'viem';
import { getReadableChain, toViemChain, UnsupportedNetworkError, type OmegaChain } from './chains.ts';

function requireReadable(chainId: number): OmegaChain {
  const c = getReadableChain(chainId);
  if (!c) throw new UnsupportedNetworkError(chainId);
  return c;
}

export interface ReadClientOptions {
  rpcUrl?: string;
  timeoutMs?: number;
  /** Read-only retries (never used for writes). */
  retryCount?: number;
  /** How long a verified `eth_chainId` answer is trusted before it is asked again. Default 5 minutes. */
  chainIdTtlMs?: number;
  /**
   * Endpoints tried, in order, when `rpcUrl` fails (rate limit, quota, outage). A keyed provider URL ships in the web
   * bundle, so anyone can exhaust its quota; without a fallback that took every read on the chain down (red team
   * WEB-B1).
   */
  fallbackRpcUrls?: readonly string[];
}

/**
 * An RPC URL safe to show: path segments that look like API keys (16+ characters of key alphabet) become `***`, the
 * query and credentials are dropped. viem's error messages carry the full URL, and the app shows error text.
 */
export function redactRpcUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.split('/').map((seg) => (/^[A-Za-z0-9_-]{16,}$/.test(seg) ? '***' : seg)).join('/');
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return '(rpc)';
  }
}

/** Replace every given URL in an error's text fields (and its causes) with its redacted form. */
export function scrubRpcUrls<E>(e: E, urls: readonly string[]): E {
  const pairs = urls.filter((u) => redactRpcUrl(u) !== u).map((u) => [u, redactRpcUrl(u)] as const);
  if (!pairs.length) return e;
  const fix = (v: unknown) => (typeof v === 'string' ? pairs.reduce((s, [a, b]) => s.split(a).join(b), v) : v);
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    const o = cur as Record<string, unknown>;
    for (const k of ['message', 'shortMessage', 'details', 'url', 'stack']) {
      if (typeof o[k] === 'string') {
        try {
          o[k] = fix(o[k]);
        } catch {
          /* read-only field */
        }
      }
    }
    if (Array.isArray(o.metaMessages)) o.metaMessages = o.metaMessages.map(fix);
    cur = o.cause;
  }
  return e;
}

function scrubbedTransport(inner: Transport, urls: readonly string[]): Transport {
  return (params) => {
    const t = inner(params);
    const request = (async (args: unknown, opts?: unknown) => {
      try {
        return await (t.request as (a: unknown, o?: unknown) => Promise<unknown>)(args, opts);
      } catch (e) {
        throw scrubRpcUrls(e, urls);
      }
    }) as typeof t.request;
    return { ...t, request };
  };
}

/** The RPC endpoint answered for a different chain than the one it is configured for (threat model G-R3). */
export class RpcChainMismatchError extends Error {
  readonly expected: number;
  readonly actual: number;
  constructor(expected: number, actual: number) {
    super(`RPC endpoint reports chain ${actual}, expected ${expected}; refusing to read from it`);
    this.name = 'RpcChainMismatchError';
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * Wrap a transport so that no request is sent before the endpoint has answered `eth_chainId` with the expected
 * chain, re-checked after `ttlMs`. A misconfigured or swapped endpoint (another chain behind the same URL) then
 * fails every read instead of showing another chain's balances. A failed check is never cached as success.
 */
export function chainCheckedTransport(inner: Transport, expectedChainId: number, ttlMs = 300_000, now: () => number = Date.now): Transport {
  return (params) => {
    const t = inner(params);
    let verified: Promise<void> | null = null;
    let verifiedAt = 0;
    const verify = (): Promise<void> => {
      if (verified && now() - verifiedAt < ttlMs) return verified;
      verifiedAt = now();
      const p = (async () => {
        const raw = (await t.request({ method: 'eth_chainId' })) as unknown;
        const actual = typeof raw === 'string' && /^0x[0-9a-fA-F]+$/.test(raw) ? Number(BigInt(raw)) : typeof raw === 'number' ? raw : NaN;
        if (actual !== expectedChainId) throw new RpcChainMismatchError(expectedChainId, actual);
      })();
      verified = p;
      p.catch(() => {
        if (verified === p) verified = null;
      });
      return p;
    };
    const request = (async (args: { method: string; params?: unknown }, opts?: unknown) => {
      await verify();
      if (args.method === 'eth_chainId') return `0x${expectedChainId.toString(16)}`;
      return (t.request as (a: unknown, o?: unknown) => Promise<unknown>)(args, opts);
    }) as typeof t.request;
    return { ...t, request };
  };
}

export interface ReadClient {
  chain: OmegaChain;
  client: PublicClient;
  /** Hostname of the RPC endpoint, recorded as provenance in results. */
  provider: string;
}

/** Read-only client for a support-matrix chain or a canonical-bridge parent chain (Ethereum, Sepolia). */
export function createReadClient(chainId: number, opts: ReadClientOptions = {}): ReadClient {
  const chain = requireReadable(chainId);
  const url = opts.rpcUrl ?? chain.rpcUrls[0];
  if (!url) throw new Error(`no RPC url for chain ${chainId}`);
  const urls = [url, ...(opts.fallbackRpcUrls ?? []).filter((u) => u && u !== url)];
  const one = (u: string) => http(u, { timeout: opts.timeoutMs ?? 15_000, retryCount: opts.retryCount ?? 2 });
  const inner = urls.length > 1 ? fallback(urls.map(one)) : one(url);
  const client = createPublicClient({
    chain: toViemChain(chain),
    transport: chainCheckedTransport(scrubbedTransport(inner, urls), chain.id, opts.chainIdTtlMs),
  }) as PublicClient;
  let provider = url;
  try {
    provider = new URL(url).host;
  } catch {
    /* keep raw */
  }
  return { chain, client, provider };
}

/** Wrap an existing viem client (e.g. tests, custom transports). */
export function wrapReadClient(chainId: number, client: PublicClient, provider = 'custom'): ReadClient {
  return { chain: requireReadable(chainId), client, provider };
}

export interface Freshness {
  chainId: number;
  blockNumber: bigint;
  /** Epoch ms when the read completed (local clock). */
  observedAt: number;
  provider: string;
}

export interface BalanceRead extends Freshness {
  address: `0x${string}`;
  assetId: string;
  raw: bigint;
}

export async function getNativeBalance(rc: ReadClient, address: `0x${string}`, blockNumber?: bigint): Promise<BalanceRead> {
  const bn = blockNumber ?? (await rc.client.getBlockNumber());
  const raw = await rc.client.getBalance({ address, blockNumber: bn });
  return { chainId: rc.chain.id, blockNumber: bn, observedAt: Date.now(), provider: rc.provider, address, assetId: `${rc.chain.id}:native`, raw };
}

// ---- fees ----
export interface FeeEstimate extends Freshness {
  baseFeePerGas: bigint;
  /** Suggested EIP-1559 values. Network fees are estimates and are not Omega fees. */
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  /** Basis: last N blocks fee history. */
  basis: string;
}

/**
 * EIP-1559 fee estimate from `eth_feeHistory`. maxFee = 2 × latest base fee + priority (standard headroom);
 * Arbitrum chains typically report 0 priority reward, which we pass through.
 */
export async function estimateFees(rc: ReadClient, blocks = 4): Promise<FeeEstimate> {
  const hist = await rc.client.getFeeHistory({ blockCount: blocks, rewardPercentiles: [50], blockTag: 'latest' });
  const base = hist.baseFeePerGas[hist.baseFeePerGas.length - 1] ?? 0n;
  const rewards = (hist.reward ?? []).map((r) => r[0] ?? 0n);
  const sorted = [...rewards].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const priority = sorted.length ? (sorted[Math.floor(sorted.length / 2)] ?? 0n) : 0n;
  const blockNumber = hist.oldestBlock + BigInt(hist.baseFeePerGas.length - 1);
  return {
    chainId: rc.chain.id,
    blockNumber,
    observedAt: Date.now(),
    provider: rc.provider,
    baseFeePerGas: base,
    maxPriorityFeePerGas: priority,
    maxFeePerGas: base * 2n + priority,
    basis: `eth_feeHistory(${blocks}, latest, [50])`,
  };
}

// ---- simulation ----
export const SIMULATION_LIMITATIONS = [
  'eth_call reports only success/revert and return data; it does not list token balance changes or events.',
  'State can change between this simulation and inclusion (time-of-check vs time-of-use).',
  'Result comes from a single RPC provider, which could be wrong, stale or compromised.',
  'Gas estimate is an estimate; the network may charge differently.',
] as const;

export interface SimulationRequest {
  chainId: number;
  from: `0x${string}`;
  to: `0x${string}`;
  data?: Hex;
  value?: bigint;
  blockNumber?: bigint;
}

export type SimulationStatus = 'success' | 'reverted' | 'rpc_error' | 'wrong_chain';

export interface SimulationResult extends Freshness {
  status: SimulationStatus;
  request: { from: `0x${string}`; to: `0x${string}`; value: bigint; dataHash: Hex };
  returnData?: Hex;
  revertReason?: string;
  gasEstimate?: bigint;
  errorMessage?: string;
  /** Asset changes are never inferred from eth_call. `null` means "not available", not "none". */
  assetChanges: null;
  limitations: readonly string[];
}

export async function simulateCall(rc: ReadClient, req: SimulationRequest): Promise<SimulationResult> {
  const value = req.value ?? 0n;
  const data = req.data ?? '0x';
  const base = {
    chainId: rc.chain.id,
    provider: rc.provider,
    request: { from: req.from, to: req.to, value, dataHash: keccak256(data) },
    assetChanges: null,
    limitations: SIMULATION_LIMITATIONS,
  };
  if (req.chainId !== rc.chain.id) {
    return { ...base, status: 'wrong_chain', blockNumber: 0n, observedAt: Date.now(), errorMessage: `request for ${req.chainId} on client for ${rc.chain.id}` };
  }
  let blockNumber: bigint;
  try {
    const rpcChain = await rc.client.getChainId();
    if (rpcChain !== rc.chain.id) {
      return { ...base, status: 'wrong_chain', blockNumber: 0n, observedAt: Date.now(), errorMessage: `RPC reports chain ${rpcChain}` };
    }
    blockNumber = req.blockNumber ?? (await rc.client.getBlockNumber());
  } catch (e) {
    return { ...base, status: 'rpc_error', blockNumber: 0n, observedAt: Date.now(), errorMessage: shortError(e) };
  }
  try {
    const res = await rc.client.call({ account: req.from, to: req.to, data, value, blockNumber });
    let gasEstimate: bigint | undefined;
    try {
      gasEstimate = await rc.client.estimateGas({ account: req.from, to: req.to, data, value, blockNumber });
    } catch {
      gasEstimate = undefined;
    }
    return { ...base, status: 'success', blockNumber, observedAt: Date.now(), returnData: res.data ?? '0x', ...(gasEstimate !== undefined ? { gasEstimate } : {}) };
  } catch (e) {
    const revert = extractRevert(e);
    if (revert !== undefined) return { ...base, status: 'reverted', blockNumber, observedAt: Date.now(), revertReason: revert };
    return { ...base, status: 'rpc_error', blockNumber, observedAt: Date.now(), errorMessage: shortError(e) };
  }
}

function extractRevert(e: unknown): string | undefined {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.reason ?? r.shortMessage;
    const msg = e.shortMessage || e.message;
    if (/revert/i.test(msg) || /execution reverted/i.test(e.details ?? '')) return e.details || msg;
  }
  const m = (e as { message?: string })?.message;
  if (m && /revert/i.test(m)) return m.slice(0, 300);
  return undefined;
}

export function shortError(e: unknown): string {
  if (e instanceof BaseError) return e.shortMessage.slice(0, 300);
  if (e instanceof Error) return e.message.slice(0, 300);
  return String(e).slice(0, 300);
}

// ---- finality ----
export interface FinalitySnapshot {
  chainId: number;
  provider: string;
  observedAt: number;
  latest: { number: bigint; timestamp: bigint };
  safe?: { number: bigint; timestamp: bigint };
  finalized?: { number: bigint; timestamp: bigint };
  /** Parent-chain block reported by Arbitrum-style RPCs in the block header (`l1BlockNumber`), if present. */
  parentChainBlock?: bigint;
  finalizedLagBlocks?: bigint;
  finalizedLagSeconds?: bigint;
  supports: { safe: boolean; finalized: boolean };
}

/** Robinhood Chain finality probe: queries latest, safe and finalized tags (read-only). */
export async function probeFinality(rc: ReadClient): Promise<FinalitySnapshot> {
  const [latest, safe, finalized] = await Promise.all([
    rc.client.getBlock({ blockTag: 'latest' }),
    rc.client.getBlock({ blockTag: 'safe' }).catch(() => undefined),
    rc.client.getBlock({ blockTag: 'finalized' }).catch(() => undefined),
  ]);
  const l1 = (latest as unknown as { l1BlockNumber?: Hex | bigint }).l1BlockNumber;
  const snap: FinalitySnapshot = {
    chainId: rc.chain.id,
    provider: rc.provider,
    observedAt: Date.now(),
    latest: { number: latest.number, timestamp: latest.timestamp },
    supports: { safe: safe !== undefined, finalized: finalized !== undefined },
  };
  if (l1 !== undefined) snap.parentChainBlock = typeof l1 === 'bigint' ? l1 : BigInt(l1);
  if (safe) snap.safe = { number: safe.number, timestamp: safe.timestamp };
  if (finalized) {
    snap.finalized = { number: finalized.number, timestamp: finalized.timestamp };
    snap.finalizedLagBlocks = latest.number - finalized.number;
    snap.finalizedLagSeconds = latest.timestamp - finalized.timestamp;
  }
  return snap;
}

/** Highest block considered final for indexing. Falls back to latest - `fallbackDepth` if no tag. */
export async function finalizedCutoff(rc: ReadClient, fallbackDepth = 1_000n): Promise<{ block: bigint; source: 'finalized_tag' | 'depth_fallback' }> {
  try {
    const b = await rc.client.getBlock({ blockTag: 'finalized' });
    return { block: b.number, source: 'finalized_tag' };
  } catch {
    const latest = await rc.client.getBlockNumber();
    return { block: latest > fallbackDepth ? latest - fallbackDepth : 0n, source: 'depth_fallback' };
  }
}

export type TxFinality = 'pending' | 'soft' | 'safe' | 'finalized' | 'not_found';

/** Classify a transaction's inclusion against safe/finalized tags. */
export async function txFinality(rc: ReadClient, hash: Hex): Promise<{ status: TxFinality; blockNumber?: bigint; reverted?: boolean }> {
  const receipt = await rc.client.getTransactionReceipt({ hash }).catch(() => undefined);
  if (!receipt) {
    const tx = await rc.client.getTransaction({ hash }).catch(() => undefined);
    return { status: tx ? 'pending' : 'not_found' };
  }
  const snap = await probeFinality(rc);
  const n = receipt.blockNumber;
  const reverted = receipt.status === 'reverted';
  if (snap.finalized && n <= snap.finalized.number) return { status: 'finalized', blockNumber: n, reverted };
  if (snap.safe && n <= snap.safe.number) return { status: 'safe', blockNumber: n, reverted };
  return { status: 'soft', blockNumber: n, reverted };
}
