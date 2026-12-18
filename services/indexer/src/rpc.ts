/**
 * Minimal RPC surface the indexer needs, a polite rate limiter, and retry/backoff classification.
 * Read-only: no method here can sign or send a transaction.
 */
import { createPublicClient, http, type PublicClient, type Hex } from 'viem';
import { requireChain, toViemChain } from '@omega/chain';

export interface BlockHeader {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  timestamp: bigint;
}

export interface RawLog {
  address: Hex;
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: number;
  removed?: boolean;
  /** Some nodes (geth ≥ 1.16 based) include the block timestamp in logs. */
  blockTimestamp?: bigint;
}

export interface IndexerRpc {
  chainId(): Promise<number>;
  getBlock(tag: bigint | 'latest' | 'finalized' | 'safe'): Promise<BlockHeader | null>;
  getLogs(q: { address: Hex | Hex[]; fromBlock: bigint; toBlock: bigint }): Promise<RawLog[]>;
  getCode?(address: Hex, block: bigint): Promise<Hex | undefined>;
}

// ---------------------------------------------------------------- rate limiter

/** Token bucket. `take()` resolves when a token is available. Deterministic with an injected clock. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  readonly ratePerSec: number;
  readonly burst: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(
    ratePerSec: number,
    burst: number,
    now: () => number = () => Date.now(),
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    if (ratePerSec <= 0 || burst < 1) throw new Error('invalid token bucket');
    this.ratePerSec = ratePerSec;
    this.burst = burst;
    this.now = now;
    this.sleep = sleep;
    this.tokens = burst;
    this.last = now();
  }
  private refill() {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.ratePerSec);
    this.last = t;
  }
  tryTake(n = 1): boolean {
    this.refill();
    if (this.tokens >= n) {
      this.tokens -= n;
      return true;
    }
    return false;
  }
  /** Seconds until `n` tokens are available (0 if now). */
  waitSeconds(n = 1): number {
    this.refill();
    return this.tokens >= n ? 0 : (n - this.tokens) / this.ratePerSec;
  }
  async take(n = 1): Promise<void> {
    for (;;) {
      if (this.tryTake(n)) return;
      await this.sleep(Math.ceil(this.waitSeconds(n) * 1000));
    }
  }
}

// ---------------------------------------------------------------- error classification

export type RpcErrorKind = 'rate_limited' | 'range_too_large' | 'timeout' | 'transient' | 'fatal';

export function classifyRpcError(e: unknown): RpcErrorKind {
  const msg = errorText(e).toLowerCase();
  const status = (e as { status?: number })?.status ?? (e as { cause?: { status?: number } })?.cause?.status;
  if (status === 429 || /429|too many requests|rate limit|exceeded.*(rate|limit)|capacity/.test(msg)) return 'rate_limited';
  if (/(block range|range (is )?too (large|wide)|too many (results|logs)|response size|more than \d+ (results|logs)|query returned more than|limit exceeded|log response size|exceed maximum block range|max(imum)? (block )?range|narrow the block range|only \d+ are allowed)/.test(msg)) return 'range_too_large';
  if (/timeout|timed out|aborted|etimedout/.test(msg)) return 'timeout';
  if (/econnreset|econnrefused|socket|network|fetch failed|502|503|504|bad gateway|service unavailable|internal error|header not found|unknown block/.test(msg)) return 'transient';
  return 'fatal';
}

export function errorText(e: unknown): string {
  if (e instanceof Error) {
    const details = (e as { details?: string; shortMessage?: string }).details ?? '';
    const short = (e as { shortMessage?: string }).shortMessage ?? '';
    return `${e.message} ${short} ${details}`;
  }
  return String(e);
}

export interface BackoffPolicy {
  baseMs: number;
  maxMs: number;
  maxAttempts: number;
  /** 0..1, deterministic jitter source for tests. */
  random?: () => number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = { baseMs: 500, maxMs: 30_000, maxAttempts: 8 };

export function backoffDelay(attempt: number, p: BackoffPolicy): number {
  const exp = Math.min(p.maxMs, p.baseMs * 2 ** attempt);
  const r = (p.random ?? Math.random)();
  return Math.floor(exp / 2 + (exp / 2) * r); // "equal jitter"
}

export interface RpcStats {
  requests: number;
  retries: number;
  rateLimited: number;
  errors: number;
}

/**
 * Wrap an IndexerRpc with the token bucket and retry/backoff for rate limits, timeouts and transient errors.
 * `range_too_large` and `fatal` are re-thrown immediately (the caller adapts the page size).
 */
export function politeRpc(
  inner: IndexerRpc,
  opts: { maxRps: number; burst?: number; backoff?: BackoffPolicy; sleep?: (ms: number) => Promise<void>; now?: () => number } = { maxRps: 4 },
): IndexerRpc & { stats: RpcStats } {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const bucket = new TokenBucket(opts.maxRps, opts.burst ?? 1, opts.now, sleep);
  const backoff = opts.backoff ?? DEFAULT_BACKOFF;
  const stats: RpcStats = { requests: 0, retries: 0, rateLimited: 0, errors: 0 };
  async function call<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await bucket.take();
      stats.requests++;
      try {
        return await fn();
      } catch (e) {
        stats.errors++;
        const kind = classifyRpcError(e);
        if (kind === 'range_too_large' || kind === 'fatal' || attempt + 1 >= backoff.maxAttempts) throw e;
        if (kind === 'rate_limited') stats.rateLimited++;
        stats.retries++;
        await sleep(backoffDelay(kind === 'rate_limited' ? attempt + 2 : attempt, backoff));
      }
    }
  }
  const wrapped: IndexerRpc & { stats: RpcStats } = {
    stats,
    chainId: () => call(() => inner.chainId()),
    getBlock: (t) => call(() => inner.getBlock(t)),
    getLogs: (q) => call(() => inner.getLogs(q)),
  };
  if (inner.getCode) {
    const gc = inner.getCode.bind(inner);
    wrapped.getCode = (a, b) => call(() => gc(a, b));
  }
  return wrapped;
}

// ---------------------------------------------------------------- viem adapter

export function viemRpc(client: PublicClient): IndexerRpc {
  return {
    chainId: () => client.getChainId(),
    async getBlock(tag) {
      try {
        const b = typeof tag === 'bigint' ? await client.getBlock({ blockNumber: tag }) : await client.getBlock({ blockTag: tag });
        if (b.hash == null || b.number == null) return null;
        return { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp };
      } catch (e) {
        if (/not found|could not be found/i.test(errorText(e))) return null;
        throw e;
      }
    },
    async getLogs(q) {
      const logs = await client.getLogs({ address: q.address, fromBlock: q.fromBlock, toBlock: q.toBlock });
      return logs.map((l) => {
        const ts = (l as unknown as { blockTimestamp?: bigint | Hex | null }).blockTimestamp;
        const out: RawLog = {
          address: l.address,
          topics: l.topics as Hex[],
          data: l.data,
          blockNumber: l.blockNumber as bigint,
          blockHash: l.blockHash as Hex,
          transactionHash: l.transactionHash as Hex,
          logIndex: l.logIndex as number,
          removed: l.removed,
        };
        if (ts != null) out.blockTimestamp = typeof ts === 'bigint' ? ts : BigInt(ts);
        return out;
      });
    },
    getCode: async (address, block) => client.getCode({ address, blockNumber: block }),
  };
}

/** Largest JSON-RPC response body the indexer reads (red team IDX-12). Bigger pages are split instead. */
export const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/**
 * fetch that stops reading a response body after `maxBytes` (red team IDX-12). viem's http transport buffers the
 * whole body and parses it; a huge `eth_getLogs` page (dense range, or a hostile provider streaming gigabytes) would
 * otherwise exhaust memory. The error text contains "response size", which `classifyRpcError` maps to
 * `range_too_large`, so the indexer halves the page and continues.
 */
export function boundedFetch(maxBytes: number, inner: typeof fetch = fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const res = await inner(input, init);
    const declared = Number(res.headers.get('content-length') ?? '0');
    const tooBig = () => new Error(`RPC response size exceeds ${maxBytes} bytes`);
    if (declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw tooBig();
    }
    if (!res.body) return res;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooBig();
      }
      chunks.push(value);
    }
    const body = new Uint8Array(size);
    let o = 0;
    for (const c of chunks) (body.set(c, o), (o += c.byteLength));
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as typeof fetch;
}

export function createViemRpc(chainId: number, url: string, timeoutMs = 30_000, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES): IndexerRpc {
  const chain = requireChain(chainId);
  // retryCount 0: retries are handled by politeRpc so they respect the rate limit.
  const client = createPublicClient({ chain: toViemChain(chain), transport: http(url, { timeout: timeoutMs, retryCount: 0, fetchFn: boundedFetch(maxResponseBytes) }) }) as PublicClient;
  return viemRpc(client);
}

export function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
}
