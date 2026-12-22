/**
 * Token search directory: `GET /v1/tokens/search?chain=4663&q=…`.
 *
 * Why on the server: the swap picker must find tokens by ticker or name across ~130k launchpad launches, which a
 * browser cannot enumerate. This module keeps an in-memory directory of
 *
 *  1. Pons launches on Robinhood Chain (4663), read from the factories' launch logs: v3 `TokenLaunchedInstant` and
 *     v2 `TokenLaunched` (current, archived and legacy v2 factories). The token is topic 1 in both events (checked
 *     against live logs, 2026-12-16). Pons v1 (~270k launches, off since Aug 2026) is not enumerated;
 *  2. tokens locked in HoodLock (distinct `token` of indexed RobinhoodLocker `Locked` events), which brings in v1 and
 *     any other token people actually lock;
 *
 * with symbol, name and decimals read through Multicall3 in batches. It is built in the background and refreshed
 * incrementally (new blocks, new tokens only); requests never wait for it and answer with what is there
 * (`index.ready` is false until the first full pass is done).
 *
 * Names and symbols are chosen by token creators: control, zero-width and bidi characters are stripped
 * (`sanitizeTokenText` from @omega/chain) and lengths capped. Tokens with no code or no readable symbol or decimals
 * are left out. Being listed here says nothing about a token's safety; the apps still show their own warnings.
 */
import { sanitizeTokenText } from '@omega/chain';
import type { Db } from '@omega/indexer';
import { decodeAbiParameters, decodeFunctionResult, encodeFunctionData, hexToString, parseAbi, type Hex } from 'viem';
import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { PONS_FACTORIES } from './tokenLogo.ts';

// ---------------------------------------------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------------------------------------------

export const TOPIC_TOKEN_LAUNCHED_V2 = '0x8d4aad4953d0ca700d468f3753aa14432d1b35b43ec6409f051fb6aa43a89607';
export const TOPIC_TOKEN_LAUNCHED_V3 = '0x842c5bda411a0e2bd89d5c6ff6127908991b5ace838b8ffea29341800846f331';
export const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';

export interface LaunchSource {
  /** Label returned in `sources` (e.g. 'pons-v3'). */
  id: string;
  factory: string;
  topic0: string;
  /** First block worth scanning (at or before the factory's first launch). */
  startBlock: bigint;
}

const factory = (id: string) => PONS_FACTORIES.v2Struct.find((f) => f.id === id)!.address;
/** Pons launch logs on 4663. First launches seen: v3 123,312,336; v2 27,027,321; v2-archived 24,364,906. */
export const PONS_LAUNCH_SOURCES: readonly LaunchSource[] = [
  { id: 'pons-v3', factory: factory('pons-v3'), topic0: TOPIC_TOKEN_LAUNCHED_V3, startBlock: 123_000_000n },
  { id: 'pons-v2', factory: factory('pons-v2'), topic0: TOPIC_TOKEN_LAUNCHED_V2, startBlock: 27_000_000n },
  { id: 'pons-v2-archived', factory: factory('pons-v2-archived'), topic0: TOPIC_TOKEN_LAUNCHED_V2, startBlock: 24_000_000n },
  { id: 'pons-v2-legacy', factory: factory('pons-v2-legacy'), topic0: TOPIC_TOKEN_LAUNCHED_V2, startBlock: 0n },
];

/** Distinct tokens of indexed HoodLock `Locked` events after `afterBlock`, with the block of their latest lock. */
export function hoodlockLockedTokens(db: Db, chainId: number, afterBlock: number): { token: string; block: number }[] {
  const rows = db
    .prepare(
      `SELECT lower(json_extract(args, '$.token')) AS token, MAX(block_number) AS block FROM events
       WHERE chain_id = ? AND contract = 'RobinhoodLocker' AND name = 'Locked' AND block_number > ?
       GROUP BY lower(json_extract(args, '$.token'))`,
    )
    .all(chainId, afterBlock) as { token: string | null; block: number }[];
  return rows.filter((r): r is { token: string; block: number } => typeof r.token === 'string' && /^0x[0-9a-f]{40}$/.test(r.token));
}

// ---------------------------------------------------------------------------------------------------------------
// JSON-RPC plumbing (raw, so range / size errors can be told apart from transient ones)
// ---------------------------------------------------------------------------------------------------------------

/** Raw JSON-RPC call. Rejects with an Error whose message carries the RPC/HTTP error text. */
export type JsonRpc = (method: string, params: unknown[]) => Promise<unknown>;

export function httpJsonRpc(url: string, timeoutMs = 20_000): JsonRpc {
  let id = 0;
  return async (method, params) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    const j = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
    if (j.error) throw Object.assign(new Error(String(j.error.message ?? 'rpc error')), { rpcCode: j.error.code });
    return j.result;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Range errors are answered by narrowing the query, never by retrying it as is. */
const tooManyLogs = (m: string) => /exceeds limit|more than \d+ (results|logs)|too many (results|logs)|response size|query returned more/i.test(m);
const spanLimit = (m: string) => {
  const x = /only (\d+) are allowed/i.exec(m) ?? /(?:block range|range) (?:is )?(?:too (?:large|wide)|exceeds|limit)[^\d]*(\d+)/i.exec(m);
  return x ? BigInt(x[1]!) : null;
};

/** Worth retrying as is: HTTP errors (429, 5xx), timeouts, network failures, rate-limit RPC errors. */
const isTransient = (e: unknown) => {
  const x = e as { status?: number; name?: string; rpcCode?: number; message?: string };
  if (x?.status !== undefined) return true;
  if (x?.rpcCode !== undefined) return /rate|too many requests|busy|timeout|try again|temporar/i.test(x.message ?? '');
  return x?.name === 'AbortError' || x?.name === 'TimeoutError' || x?.name === 'TypeError' || /fetch failed|network|ECONN|socket/i.test(x?.message ?? '');
};

async function withRetry<T>(fn: () => Promise<T>, tries: number, baseMs: number, isFatal: (e: Error) => boolean = () => false): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (isFatal(e as Error) || !isTransient(e) || i + 1 >= tries) throw e;
      await sleep(baseMs * 2 ** i + Math.floor(Math.random() * baseMs));
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Metadata via Multicall3
// ---------------------------------------------------------------------------------------------------------------

const MULTICALL_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const ERC20_ABI = parseAbi(['function symbol() view returns (string)', 'function name() view returns (string)', 'function decimals() view returns (uint8)']);
const CALL_SYMBOL = encodeFunctionData({ abi: ERC20_ABI, functionName: 'symbol' });
const CALL_NAME = encodeFunctionData({ abi: ERC20_ABI, functionName: 'name' });
const CALL_DECIMALS = encodeFunctionData({ abi: ERC20_ABI, functionName: 'decimals' });

export const MAX_SYMBOL = 32;
export const MAX_NAME = 100;

/** A string return value: ABI `string`, or a bytes32 (older tokens). null when unreadable. */
export function decodeTokenString(ok: boolean, data: Hex): string | null {
  if (!ok || !data || data === '0x') return null;
  try {
    return decodeAbiParameters([{ type: 'string' }], data)[0];
  } catch {
    if (data.length === 66) {
      try {
        return hexToString(data, { size: 32 }).replace(/\u0000+$/, '');
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** Untrusted text → display text: hidden characters stripped, whitespace collapsed, at most `max` code points. */
export function cleanTokenText(raw: string, max: number): string {
  // Truncate here rather than in sanitizeTokenText, which would append '…' past the cap.
  return [...sanitizeTokenText(raw, Number.MAX_SAFE_INTEGER).text].slice(0, max).join('').trim();
}

export interface TokenMeta {
  symbol: string;
  name: string;
  decimals: number;
}

/** Decode one token's three results; null = leave it out (no code, unreadable symbol or decimals). */
export function decodeTokenMeta(sym: { success: boolean; returnData: Hex }, name: { success: boolean; returnData: Hex }, dec: { success: boolean; returnData: Hex }): TokenMeta | null {
  const rawSym = decodeTokenString(sym.success, sym.returnData);
  if (rawSym === null) return null;
  const symbol = cleanTokenText(rawSym, MAX_SYMBOL);
  if (!symbol) return null;
  let decimals: number;
  try {
    if (!dec.success || dec.returnData.length !== 66) return null;
    const d = BigInt(dec.returnData);
    if (d > 36n) return null;
    decimals = Number(d);
  } catch {
    return null;
  }
  const rawName = decodeTokenString(name.success, name.returnData);
  return { symbol, name: rawName === null ? '' : cleanTokenText(rawName, MAX_NAME), decimals };
}

// ---------------------------------------------------------------------------------------------------------------
// Directory
// ---------------------------------------------------------------------------------------------------------------

export interface TokenSearchItem {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  sources: string[];
}

export interface TokenSearchResult {
  items: TokenSearchItem[];
  index: { tokens: number; ready: boolean; toBlock: string | null };
}

interface Entry extends TokenSearchItem {
  symbolL: string;
  nameL: string;
  /** Recency for tie-breaks: launch (block, log index) or latest lock block, whichever is newer. */
  rank: number;
}

export interface TokenDirectoryOptions {
  chainId: number;
  rpc: JsonRpc;
  /** Launch log sources (default: Pons on 4663). */
  launchSources?: readonly LaunchSource[];
  /** HoodLock-locked tokens after a block (default: none). */
  lockedTokens?: (afterBlock: number) => { token: string; block: number }[];
  /** Max tokens kept (default 200k). Metadata is read newest launch first, so a full directory holds the newest. */
  maxEntries?: number;
  /** eth_getLogs span to start with; narrowed on range / size errors (default 10M blocks). */
  maxLogSpan?: bigint;
  /** Tokens per Multicall3 batch (3 calls each; default 150). */
  batchSize?: number;
  /** Multicall batches in flight (default 3). */
  concurrency?: number;
  /** Attempts per RPC request on transient errors (default 6) and base backoff (default 500 ms). */
  retries?: number;
  backoffMs?: number;
  /** Background refresh interval (default 3 min). */
  refreshMs?: number;
  /** Blocks behind head to stop the log scan at (reorg margin; default 20). */
  confirmations?: bigint;
  log?: (line: Record<string, unknown>) => void;
  now?: () => number;
  /**
   * File the directory is saved to after full passes and restored from on start (RT6-API-02): without it every
   * restart or deploy serves an empty search (`index.ready` false) for the minutes a full rebuild takes. Written
   * atomically (temp file + rename); validated on load like RPC data (text re-sanitised, shapes checked). Not the
   * indexer database: the API still never writes that.
   */
  snapshotPath?: string;
  /** Minimum time between snapshot writes (default 10 min; the first full pass is always saved). */
  snapshotEveryMs?: number;
}

/** Snapshot format version. A file with another version (or chain) is ignored and the directory is rebuilt. */
export const SNAPSHOT_VERSION = 1;

const tierOf = (e: Entry, q: string): number => {
  if (e.symbolL === q) return 0;
  if (e.symbolL.startsWith(q)) return 1;
  if (e.nameL === q) return 2;
  if (e.nameL.startsWith(q)) return 3;
  if (e.symbolL.includes(q) || e.nameL.includes(q)) return 4;
  return -1;
};

export class TokenDirectory {
  readonly chainId: number;
  private readonly o: Required<Omit<TokenDirectoryOptions, 'lockedTokens' | 'log' | 'snapshotPath'>> & Pick<TokenDirectoryOptions, 'lockedTokens' | 'log' | 'snapshotPath'>;
  private readonly entries = new Map<string, Entry>();
  /** Tokens discovered but without metadata yet: address → sources and recency. */
  private readonly pending = new Map<string, { sources: Set<string>; rank: number }>();
  /** Tokens whose metadata is unreadable (no code, no symbol): not retried. Bounded like entries. */
  private readonly rejected = new Set<string>();
  /** Next block to scan per launch source. */
  private readonly nextBlock = new Map<string, bigint>();
  private span: bigint;
  private lockedAfter = -1;
  private scannedTo: bigint | null = null;
  private sorted: Entry[] = [];
  /** Cached oldest entry of a full directory (evictOlderThan). */
  private oldest: { entry: Entry; rank: number } | null = null;
  private view: SearchView = EMPTY_VIEW;
  private dirty = false;
  private sortedAt = 0;
  private version = 0;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private savedAt = -Infinity;
  private saving: Promise<void> | null = null;
  ready = false;

  constructor(o: TokenDirectoryOptions) {
    this.chainId = o.chainId;
    this.o = { launchSources: PONS_LAUNCH_SOURCES, maxEntries: 200_000, maxLogSpan: 10_000_000n, batchSize: 150, concurrency: 3, retries: 6, backoffMs: 500, refreshMs: 180_000, confirmations: 20n, now: Date.now, snapshotEveryMs: 600_000, ...o };
    this.span = this.o.maxLogSpan;
    for (const s of this.o.launchSources) this.nextBlock.set(s.id, s.startBlock);
  }

  get size(): number {
    return this.entries.size;
  }

  get stats() {
    return { tokens: this.entries.size, pending: this.pending.size, rejected: this.rejected.size, ready: this.ready, toBlock: this.scannedTo?.toString() ?? null, logSpan: this.span.toString() };
  }

  /** Start the background build and refresh loop. Never throws; errors are logged and retried next cycle. */
  start(): void {
    this.stopped = false;
    if (this.o.snapshotPath && !this.entries.size) this.restore(this.o.snapshotPath);
    const tick = async () => {
      if (this.stopped) return;
      await this.refresh().catch((e) => this.o.log?.({ t: new Date().toISOString(), level: 'warn', msg: 'token_directory_refresh_failed', error: String((e as Error)?.message ?? e).slice(0, 200) }));
      if (this.stopped) return;
      this.timer = setTimeout(tick, this.o.refreshMs);
      this.timer.unref?.();
    };
    void tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  /** One incremental pass: new launch logs, new locked tokens, metadata for everything pending. Concurrent calls share it. */
  refresh(): Promise<void> {
    this.running ??= this.pass().finally(() => (this.running = null));
    return this.running;
  }

  private async pass(): Promise<void> {
    const t0 = this.o.now();
    const head = BigInt((await this.call('eth_blockNumber', [])) as string);
    const to = head - this.o.confirmations;
    for (const s of this.o.launchSources) await this.scanSource(s, to);
    this.scannedTo = to;
    if (this.o.lockedTokens) {
      const locked = this.o.lockedTokens(this.lockedAfter);
      for (const l of locked) {
        this.discover(l.token, 'hoodlock', l.block * 100_000);
        if (l.block > this.lockedAfter) this.lockedAfter = l.block;
      }
    }
    await this.fillMetadata();
    this.resort(true);
    this.ready = true;
    this.o.log?.({ t: new Date().toISOString(), level: 'info', msg: 'token_directory_pass', ...this.stats, ms: this.o.now() - t0 });
    if (this.o.snapshotPath && this.o.now() - this.savedAt >= this.o.snapshotEveryMs) await this.save(this.o.snapshotPath);
  }

  /** Serialise the directory and its scan progress (compact rows). */
  snapshot(): string {
    return JSON.stringify({
      v: SNAPSHOT_VERSION,
      chainId: this.chainId,
      savedAt: new Date(this.o.now()).toISOString(),
      scannedTo: this.scannedTo?.toString() ?? null,
      lockedAfter: this.lockedAfter,
      nextBlock: Object.fromEntries([...this.nextBlock].map(([k, b]) => [k, b.toString()])),
      entries: [...this.entries.values()].map((e) => [e.address, e.symbol, e.name, e.decimals, e.sources.join(','), e.rank]),
      pending: [...this.pending].map(([a, p]) => [a, [...p.sources].join(','), p.rank]),
      rejected: [...this.rejected],
    });
  }

  /** Write the snapshot atomically. Never throws (a failed write is logged; the directory keeps working). */
  save(path: string): Promise<void> {
    this.saving ??= (async () => {
      const t0 = this.o.now();
      try {
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, this.snapshot(), { mode: 0o600 });
        await rename(tmp, path);
        this.savedAt = this.o.now();
        this.o.log?.({ t: new Date().toISOString(), level: 'info', msg: 'token_directory_saved', tokens: this.entries.size, ms: this.o.now() - t0 });
      } catch (e) {
        this.o.log?.({ t: new Date().toISOString(), level: 'warn', msg: 'token_directory_save_failed', error: String((e as NodeJS.ErrnoException)?.code ?? (e as Error)?.name ?? 'error') });
      }
    })().finally(() => (this.saving = null));
    return this.saving;
  }

  /**
   * Load a snapshot written by `save` (same chain, same format). Everything in it is checked again: addresses,
   * decimals, ranks, source labels, block numbers; names and symbols are re-sanitised. Returns false (and leaves the
   * directory empty) when the file is missing or unusable.
   */
  restore(path: string): boolean {
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch {
      return false;
    }
    try {
      const j = JSON.parse(raw) as Record<string, unknown>;
      if (j.v !== SNAPSHOT_VERSION || j.chainId !== this.chainId) throw new Error('version or chain mismatch');
      const ADDR = /^0x[0-9a-f]{40}$/;
      const BLOCK = /^(0|[1-9]\d{0,18})$/;
      const known = new Set([...this.o.launchSources.map((s) => s.id), 'hoodlock']);
      const srcs = (x: unknown) => (typeof x === 'string' ? x.split(',').filter((s) => known.has(s)) : []);
      const rankOk = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
      const next = new Map<string, bigint>();
      const nb = (j.nextBlock ?? {}) as Record<string, unknown>;
      for (const s of this.o.launchSources) {
        const b = nb[s.id];
        if (typeof b !== 'string' || !BLOCK.test(b)) throw new Error('bad nextBlock');
        next.set(s.id, BigInt(b) < s.startBlock ? s.startBlock : BigInt(b));
      }
      if (j.scannedTo !== null && (typeof j.scannedTo !== 'string' || !BLOCK.test(j.scannedTo))) throw new Error('bad scannedTo');
      if (!Number.isSafeInteger(j.lockedAfter) || (j.lockedAfter as number) < -1) throw new Error('bad lockedAfter');
      if (!Array.isArray(j.entries) || !Array.isArray(j.pending) || !Array.isArray(j.rejected)) throw new Error('bad shape');
      for (const row of j.entries as unknown[]) {
        if (this.entries.size >= this.o.maxEntries) break;
        if (!Array.isArray(row)) continue;
        const [a, sym, name, dec, sources, rank] = row as unknown[];
        if (typeof a !== 'string' || !ADDR.test(a) || typeof sym !== 'string' || typeof name !== 'string' || !rankOk(rank)) continue;
        if (typeof dec !== 'number' || !Number.isInteger(dec) || dec < 0 || dec > 36) continue;
        const symbol = cleanTokenText(sym, MAX_SYMBOL);
        const sl = srcs(sources);
        if (!symbol || !sl.length) continue;
        const nm = cleanTokenText(name, MAX_NAME);
        this.entries.set(a, { address: a, symbol, name: nm, decimals: dec, sources: [...new Set(sl)].sort(), symbolL: symbol.toLowerCase(), nameL: nm.toLowerCase(), rank });
      }
      for (const row of j.pending as unknown[]) {
        if (this.pending.size >= this.o.maxEntries * 4) break;
        if (!Array.isArray(row)) continue;
        const [a, sources, rank] = row as unknown[];
        const sl = srcs(sources);
        if (typeof a !== 'string' || !ADDR.test(a) || !rankOk(rank) || !sl.length || this.entries.has(a)) continue;
        this.pending.set(a, { sources: new Set(sl), rank });
      }
      for (const a of j.rejected as unknown[]) {
        if (this.rejected.size >= this.o.maxEntries) break;
        if (typeof a === 'string' && ADDR.test(a) && !this.entries.has(a)) this.rejected.add(a);
      }
      for (const [k, b] of next) this.nextBlock.set(k, b);
      this.scannedTo = j.scannedTo === null ? null : BigInt(j.scannedTo as string);
      this.lockedAfter = j.lockedAfter as number;
      this.oldest = null;
      this.dirty = true;
      this.resort(true);
      this.ready = this.entries.size > 0;
      this.savedAt = this.o.now();
      this.o.log?.({ t: new Date().toISOString(), level: 'info', msg: 'token_directory_restored', ...this.stats });
      return true;
    } catch (e) {
      this.entries.clear();
      this.oldest = null;
      this.pending.clear();
      this.rejected.clear();
      for (const s of this.o.launchSources) this.nextBlock.set(s.id, s.startBlock);
      this.scannedTo = null;
      this.lockedAfter = -1;
      this.o.log?.({ t: new Date().toISOString(), level: 'warn', msg: 'token_directory_restore_failed', error: String((e as Error)?.message ?? e).slice(0, 120) });
      return false;
    }
  }

  private call(method: string, params: unknown[]) {
    return withRetry(() => this.o.rpc(method, params), this.o.retries, this.o.backoffMs, (e) => tooManyLogs(e.message) || spanLimit(e.message) !== null);
  }

  /** Scan [next, to] of one source in adaptive chunks: halve on "too many logs", clamp to the node's span limit. */
  private async scanSource(s: LaunchSource, to: bigint): Promise<void> {
    let from = this.nextBlock.get(s.id)!;
    let span = this.span;
    while (from <= to && !this.stopped) {
      const end = from + span - 1n < to ? from + span - 1n : to;
      let logs: { topics: string[]; blockNumber: string; logIndex: string }[];
      try {
        logs = (await this.call('eth_getLogs', [{ address: s.factory, topics: [s.topic0], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${end.toString(16)}` }])) as typeof logs;
      } catch (e) {
        const m = (e as Error).message;
        const lim = spanLimit(m);
        if (lim !== null && lim > 0n && lim < span) {
          span = lim;
          this.span = lim;
          continue;
        }
        if (tooManyLogs(m) && end > from) {
          span = (end - from + 1n) / 2n || 1n;
          continue;
        }
        throw e;
      }
      for (const l of logs) {
        const t = l.topics?.[1];
        if (typeof t !== 'string' || t.length !== 66) continue;
        const token = `0x${t.slice(26)}`.toLowerCase();
        this.discover(token, s.id, Number(BigInt(l.blockNumber)) * 100_000 + Math.min(99_999, Number(BigInt(l.logIndex))));
      }
      from = end + 1n;
      this.nextBlock.set(s.id, from);
      // Sparse ranges: widen again (up to the span the node allows).
      if (logs.length < 2_000 && span < this.span) span = span * 2n > this.span ? this.span : span * 2n;
    }
  }

  private discover(token: string, source: string, rank: number): void {
    if (!/^0x[0-9a-f]{40}$/.test(token) || this.rejected.has(token)) return;
    const e = this.entries.get(token);
    if (e) {
      if (!e.sources.includes(source)) e.sources = [...e.sources, source].sort();
      if (rank > e.rank) e.rank = rank;
      this.dirty = true;
      return;
    }
    const p = this.pending.get(token);
    if (p) {
      p.sources.add(source);
      if (rank > p.rank) p.rank = rank;
      return;
    }
    // Pending entries are small; allow some headroom so the newest launches can still win the capped directory.
    if (this.pending.size >= this.o.maxEntries * 4) return;
    this.pending.set(token, { sources: new Set([source]), rank });
  }

  private async fillMetadata(): Promise<void> {
    // Newest first, so a capped directory keeps recent launches and the first results come in early.
    const todo = [...this.pending.entries()].sort((a, b) => b[1].rank - a[1].rank).map(([a]) => a);
    const batches: string[][] = [];
    for (let i = 0; i < todo.length; i += this.o.batchSize) batches.push(todo.slice(i, i + this.o.batchSize));
    let next = 0;
    const worker = async () => {
      while (next < batches.length && !this.stopped) {
        const b = batches[next++]!;
        await this.readBatch(b).catch(() => {}); // transient: stays pending, retried next pass
        this.resort(false);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.o.concurrency, batches.length) }, worker));
  }

  /** One Multicall3 aggregate3 for a batch; a batch that fails as a whole is split until the culprit is alone. */
  private async readBatch(tokens: string[]): Promise<void> {
    const calls = tokens.flatMap((t) => [CALL_SYMBOL, CALL_NAME, CALL_DECIMALS].map((callData) => ({ target: t as Hex, allowFailure: true, callData })));
    let out: readonly { success: boolean; returnData: Hex }[];
    try {
      const data = encodeFunctionData({ abi: MULTICALL_ABI, functionName: 'aggregate3', args: [calls] });
      const raw = (await this.call('eth_call', [{ to: MULTICALL3, data }, 'latest'])) as Hex;
      out = decodeFunctionResult({ abi: MULTICALL_ABI, functionName: 'aggregate3', data: raw });
      if (out.length !== calls.length) throw new Error('multicall length mismatch');
    } catch (e) {
      // Transient (rate limit, timeout): the batch stays pending for the next pass.
      if (isTransient(e)) throw e;
      // Otherwise one token broke the whole call (e.g. burnt all the gas): split until it is alone, then drop it.
      if (tokens.length === 1) {
        this.reject(tokens[0]!);
        return;
      }
      const mid = Math.ceil(tokens.length / 2);
      const halves = await Promise.allSettled([this.readBatch(tokens.slice(0, mid)), this.readBatch(tokens.slice(mid))]);
      const bad = halves.find((h) => h.status === 'rejected');
      if (bad) throw (bad as PromiseRejectedResult).reason;
      return;
    }
    tokens.forEach((t, i) => {
      const p = this.pending.get(t);
      if (!p) return;
      const meta = decodeTokenMeta(out[i * 3]!, out[i * 3 + 1]!, out[i * 3 + 2]!);
      if (!meta) return this.reject(t);
      this.pending.delete(t);
      if (this.entries.size >= this.o.maxEntries && !this.evictOlderThan(p.rank)) return;
      this.entries.set(t, { address: t, ...meta, sources: [...p.sources].sort(), symbolL: meta.symbol.toLowerCase(), nameL: meta.name.toLowerCase(), rank: p.rank });
      this.dirty = true;
    });
  }

  /**
   * A full directory makes room for a token at `rank` by dropping its oldest entry, when that one is older. Without
   * this the directory stopped growing once full and no launch after that point could be found.
   */
  private evictOlderThan(rank: number): boolean {
    // The oldest entry is cached (the older launches left in a first pass are each compared with it); it is found
    // again only when it was dropped or its rank changed (a newer HoodLock lock).
    let c = this.oldest;
    if (!c || this.entries.get(c.entry.address) !== c.entry || c.entry.rank !== c.rank) {
      let o: Entry | null = null;
      for (const e of this.entries.values()) if (!o || e.rank < o.rank) o = e;
      c = this.oldest = o ? { entry: o, rank: o.rank } : null;
    }
    if (!c || c.rank >= rank) return false;
    this.entries.delete(c.entry.address);
    this.oldest = null;
    this.dirty = true;
    return true;
  }

  private reject(t: string) {
    this.pending.delete(t);
    if (this.rejected.size >= this.o.maxEntries) this.rejected.delete(this.rejected.values().next().value!);
    this.rejected.add(t);
  }

  /** Rebuild the recency-ordered view: always at the end of a pass, at most every 10 s while building. */
  private resort(force: boolean) {
    if (!this.dirty) return;
    const t = this.o.now();
    if (!force && t - this.sortedAt < 10_000) return;
    this.sorted = [...this.entries.values()].sort((a, b) => b.rank - a.rank || (a.address < b.address ? -1 : 1));
    this.view = buildSearchView(this.sorted);
    this.sortedAt = t;
    this.dirty = false;
    this.version++;
  }

  /** Test / ops hook: add tokens directly (already-read metadata). */
  seed(items: { address: string; symbol: string; name: string; decimals: number; sources: string[]; rank?: number }[]): void {
    for (const it of items) {
      const a = it.address.toLowerCase();
      const symbol = cleanTokenText(it.symbol, MAX_SYMBOL);
      if (!symbol) continue;
      const name = cleanTokenText(it.name, MAX_NAME);
      this.entries.set(a, { address: a, symbol, name, decimals: it.decimals, sources: [...it.sources].sort(), symbolL: symbol.toLowerCase(), nameL: name.toLowerCase(), rank: it.rank ?? 0 });
    }
    this.oldest = null;
    this.dirty = true;
    this.resort(true);
  }

  /** Version of the searchable view (changes whenever results may change). */
  get viewVersion(): number {
    return this.version;
  }

  /** `probe` (tests, ops): counts the entries the walk looked at. */
  search(query: string, limit: number, probe?: { examined: number }): TokenSearchResult {
    const index = { tokens: this.entries.size, ready: this.ready, toBlock: this.scannedTo?.toString() ?? null };
    const q = cleanTokenText(query, 64).toLowerCase();
    if (!q) return { items: [], index };
    const pub = (e: Entry): TokenSearchItem => ({ address: e.address, symbol: e.symbol, name: e.name, decimals: e.decimals, sources: [...e.sources] });
    if (/^0x[0-9a-f]{40}$/.test(q)) {
      const e = this.entries.get(q);
      return { items: e ? [pub(e)] : [], index };
    }
    return { items: searchView(this.view, q, limit, probe).map(pub), index };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Search view (red team RT6-API-01)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Precomputed form of the recency-ordered directory, rebuilt with it (at most every 10 s while building).
 *
 * The first version tested every entry with `includes` on each search (130k entries: one full pass per request, and a
 * query that matches nothing, e.g. a random string, never ends early). Distinct queries miss the memo, so a handful of
 * clients within their rate limit could keep the event loop busy. Now:
 *  - candidates come from `indexOf` over one string of every `symbol \x01 name \x02` in recency order (native search,
 *    and only entries that contain the query are ever looked at; a miss costs one scan of that string);
 *  - how many entries are in tiers 0–3 (exact / prefix symbol, exact / prefix name) is read from two sorted key arrays
 *    by binary search, so the walk stops as soon as no later entry can change the answer.
 * Control characters are stripped from names, symbols and queries, so the separators never occur in either.
 */
interface SearchView {
  entries: Entry[];
  hay: string;
  /** Offset of each entry's text in `hay` (ascending). */
  starts: Int32Array;
  symKeys: string[];
  nameKeys: string[];
  /** Exact symbol / exact name → entries, newest first (tiers 0 and 2 are read here, never waited for in the walk). */
  bySym: Map<string, Entry[]>;
  byName: Map<string, Entry[]>;
}

const EMPTY_VIEW: SearchView = { entries: [], hay: '', starts: new Int32Array(0), symKeys: [], nameKeys: [], bySym: new Map(), byName: new Map() };

function buildSearchView(entries: Entry[]): SearchView {
  const starts = new Int32Array(entries.length);
  const parts: string[] = new Array(entries.length);
  let off = 0;
  const bySym = new Map<string, Entry[]>();
  const byName = new Map<string, Entry[]>();
  const add = (m: Map<string, Entry[]>, k: string, e: Entry) => {
    const l = m.get(k);
    if (l) l.push(e);
    else m.set(k, [e]);
  };
  entries.forEach((e, i) => {
    add(bySym, e.symbolL, e);
    if (e.nameL) add(byName, e.nameL, e);
    starts[i] = off;
    parts[i] = `${e.symbolL}\u0001${e.nameL}\u0002`;
    off += parts[i]!.length;
  });
  const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return { entries, hay: parts.join(''), starts, symKeys: entries.map((e) => e.symbolL).sort(byCodeUnit), nameKeys: entries.map((e) => e.nameL).sort(byCodeUnit), bySym, byName };
}

/** First index in sorted `keys` whose key is >= q (exclusive = false) or > q (true). */
function lowerBound(keys: string[], q: string, exclusive = false): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (exclusive ? keys[mid]! <= q : keys[mid]! < q) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** [exact, prefix-but-not-exact] counts of `q` in sorted keys. */
function prefixCounts(keys: string[], q: string): [number, number] {
  const a = lowerBound(keys, q);
  const b = lowerBound(keys, q, true);
  // Keys starting with q are exactly those in [q, q with its last code unit incremented).
  const last = q.charCodeAt(q.length - 1);
  const c = last === 0xffff ? keys.length : lowerBound(keys, q.slice(0, -1) + String.fromCharCode(last + 1));
  return [b - a, Math.max(0, c - b)];
}

function entryAt(starts: Int32Array, off: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (starts[mid]! <= off) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Same ranking as before: tiers 0..4, each newest first, cut at `limit`. `q` is cleaned and lower-cased. */
function searchView(v: SearchView, q: string, limit: number, probe?: { examined: number }): Entry[] {
  const [, preSym] = prefixCounts(v.symKeys, q);
  const [, preName] = prefixCounts(v.nameKeys, q);
  const exactSym = (v.bySym.get(q) ?? []).slice(0, limit);
  const exactName = (v.byName.get(q) ?? []).filter((e) => tierOf(e, q) === 2).slice(0, limit);
  // Tiers 0 and 2 are complete already. For tiers 1 and 3 these are upper bounds (tier 3 may count entries that rank
  // in tiers 0–2: conservative, it only delays the early stop). Tier 4 is unbounded.
  const totals = [exactSym.length, preSym, exactName.length, preName, Infinity];
  const buckets: Entry[][] = [exactSym, [], exactName, [], []];
  const settled = () => {
    let have = 0;
    for (let t = 0; t < 5; t++) {
      const b = buckets[t]!.length;
      if (b < Math.min(limit, totals[t]!)) return false; // more entries of this tier may still come
      have += b;
      if (have >= limit) return true;
    }
    return true;
  };
  for (let off = settled() ? -1 : v.hay.indexOf(q); off >= 0; ) {
    const i = entryAt(v.starts, off);
    const e = v.entries[i]!;
    if (probe) probe.examined++;
    const t = tierOf(e, q);
    if (t >= 0 && t !== 0 && t !== 2 && buckets[t]!.length < limit) {
      buckets[t]!.push(e);
      if (settled()) break;
    }
    const next = i + 1 < v.starts.length ? v.starts[i + 1]! : v.hay.length;
    off = v.hay.indexOf(q, next);
  }
  return buckets.flat().slice(0, limit);
}

/** Directories by chain, as the route sees them. Only chains listed here are served; others answer 404. */
export class TokenSearchService {
  private readonly dirs: Map<number, TokenDirectory>;
  constructor(dirs: TokenDirectory[]) {
    this.dirs = new Map(dirs.map((d) => [d.chainId, d]));
  }
  get chains(): number[] {
    return [...this.dirs.keys()];
  }
  directory(chainId: number): TokenDirectory | undefined {
    return this.dirs.get(chainId);
  }
  start(): void {
    for (const d of this.dirs.values()) d.start();
  }
  stop(): void {
    for (const d of this.dirs.values()) d.stop();
  }
}
