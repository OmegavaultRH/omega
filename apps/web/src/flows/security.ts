/**
 * Security Center logic: allowance scan (bounded, with source + freshness), revoke = real approve(spender, 0)
 * signed in the user's wallet, local transaction analyzer with fixtures, and address-poisoning checks.
 */
import { keccak256, encodeFunctionData, parseAbi, type Hex } from 'viem';
import { z } from 'zod';
import { simulateCall, type ReadClient } from '@omega/chain';
import {
  analyzeTransaction,
  buildRevokeTx,
  envelopeSimulation,
  findLookalikes,
  isKnownAddress,
  scanAllowances,
  currentAllowancesFromLogs,
  type ExplorerApprovalLog,
  MAX_UINT256,
  type AddressBookEntry,
  type AllowanceEntry,
  type AllowanceScan,
  type AnalysisReport,
  type Finding,
  type PrivacyKnownAddresses,
  type TxInput,
} from '@omega/security';
import type { Material } from '@omega/domain';
import { createStore } from '../lib/store.ts';
import { load, save } from '../lib/persist.ts';
import { knownContract } from './swap.ts';
import type { BuiltTx } from './swap.ts';
import type { Fresh } from '../data/queryCache.ts';
import { ROBINHOOD_MAINNET } from '@omega/chain';

/** Block ranges the user can choose. Robinhood Chain produces ~10 blocks/s, so ranges are labeled in time too. */
export const SCAN_RANGES = [
  { id: 'recent', blocks: 250_000n, label: 'Last 250,000 blocks (about 7 hours)' },
  { id: 'day', blocks: 1_000_000n, label: 'Last 1,000,000 blocks (about 1 day)' },
  { id: 'week', blocks: 6_000_000n, label: 'Last 6,000,000 blocks (about 1 week)' },
] as const;
export type ScanRangeId = (typeof SCAN_RANGES)[number]['id'];

const BLOCKSCOUT_4663 = 'https://robinhoodchain.blockscout.com';

/** The explorer's free limit is used up for this IP; `minutes` until it resets. */
export class ExplorerBusy extends Error {
  readonly minutes: number;
  constructor(minutes: number) {
    super(`explorer rate limit, resets in ${minutes} min`);
    this.minutes = minutes;
  }
}
const APPROVAL_TOPIC0 = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';

/**
 * Every ERC-20 Approval the owner ever gave on Robinhood Chain, from Blockscout's log API (whole history in a few
 * requests; the public RPC only allows small block ranges). 1000 logs per page, oldest first: the next page starts
 * at the last page's block. Hints only: the amounts are read again on-chain.
 */
export async function explorerApprovalLogs(owner: `0x${string}`, fetchImpl: typeof fetch = fetch, retryPauseMs = 800): Promise<{ logs: ExplorerApprovalLog[]; complete: boolean }> {
  const topic1 = `0x${owner.slice(2).toLowerCase().padStart(64, '0')}`;
  const seen = new Set<string>();
  const logs: ExplorerApprovalLog[] = [];
  let from = 0n;
  for (let page = 0; page < 25; page++) {
    const url = `${BLOCKSCOUT_4663}/api?module=logs&action=getLogs&fromBlock=${from}&toBlock=latest&topic0=${APPROVAL_TOPIC0}&topic1=${topic1}&topic0_1_opr=and`;
    let res: Response | null = null;
    for (let i = 0; i < 3; i++) {
      res = await fetchImpl(url, { credentials: 'omit', referrerPolicy: 'no-referrer', headers: { accept: 'application/json' } });
      if (res.status !== 429 && res.status < 500) break;
      // Keyless Blockscout allows a few searches per IP and window; x-ratelimit-reset says how long (ms). Wait only
      // when it is short, otherwise say when to come back (retries would only use up the next window).
      const reset = Number(res.headers.get('x-ratelimit-reset') ?? '0');
      if (res.status === 429 && reset > 5_000) throw new ExplorerBusy(Math.ceil(reset / 60_000));
      await new Promise((r) => setTimeout(r, Math.max(retryPauseMs * 2 ** i, res!.status === 429 ? reset : 0)));
    }
    if (!res || !res.ok) throw new Error(`The explorer answered ${res?.status ?? 'nothing'}.`);
    const j = (await res.json()) as { result?: unknown };
    const rows = Array.isArray(j.result) ? (j.result as Record<string, unknown>[]) : [];
    let last = from;
    for (const r of rows) {
      try {
        const l: ExplorerApprovalLog = { address: String(r.address), topics: Array.isArray(r.topics) ? (r.topics as (string | null)[]) : [], blockNumber: BigInt(String(r.blockNumber)), transactionHash: String(r.transactionHash), logIndex: Number(BigInt(String(r.logIndex ?? '0x0'))) };
        if (l.blockNumber > last) last = l.blockNumber;
        const k = `${l.transactionHash}:${l.logIndex}`;
        if (seen.has(k)) continue;
        seen.add(k);
        logs.push(l);
      } catch {
        // malformed row: skip (hints only)
      }
    }
    if (rows.length < 1000) return { logs, complete: true };
    if (last === from) return { logs, complete: false };
    from = last;
  }
  return { logs, complete: false };
}

/** Who can spend the wallet's tokens right now: the explorer's Approval history, then today's allowance() on-chain. */
export async function runAllowanceCheckNow(rc: ReadClient, owner: `0x${string}`): Promise<Fresh<AllowanceScan>> {
  let found: { logs: ExplorerApprovalLog[]; complete: boolean };
  try {
    found = await explorerApprovalLogs(owner);
  } catch (e) {
    const why = e instanceof ExplorerBusy ? `busy:${e.minutes}` : `explorer: ${(e as Error).message}`;
    const scan = await currentAllowancesFromLogs(rc, owner, [], { complete: false, errors: [why] });
    return { data: scan, source: scan.provider, block: scan.stateBlock };
  }
  const scan = await currentAllowancesFromLogs(rc, owner, found.logs, { complete: found.complete, ...(found.complete ? {} : { errors: ['explorer: more approvals than we could page through'] }) });
  return { data: scan, source: `Blockscout + ${scan.provider}`, block: scan.stateBlock };
}

export async function runAllowanceScan(rc: ReadClient, owner: `0x${string}`, range: ScanRangeId): Promise<Fresh<AllowanceScan>> {
  const r = SCAN_RANGES.find((x) => x.id === range)!;
  const latest = await rc.client.getBlockNumber();
  const fromBlock = latest > r.blocks ? latest - r.blocks : 0n;
  const pageSize = 25_000n;
  const maxPages = Number(r.blocks / pageSize) + 4;
  const scan = await scanAllowances(rc, owner, { fromBlock, pageSize, maxPages });
  return { data: scan, source: scan.provider, block: scan.stateBlock };
}

export function revokeMaterial(owner: `0x${string}`, chainId: number, entry: AllowanceEntry): { tx: BuiltTx; material: Material; description: string } {
  const r = buildRevokeTx(chainId, entry);
  const tx: BuiltTx = { chainId, to: r.to, data: r.data, value: 0n };
  return {
    tx,
    description: r.description,
    material: { chainId, from: owner.toLowerCase() as `0x${string}`, to: r.to, assetId: `${chainId}:${entry.token}`, amountRaw: '0', valueRaw: '0', calldataHash: keccak256(r.data), recipient: entry.spender },
  };
}

// ---- address book (local only, public data) ----
const BookSchema = z.array(z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), label: z.string().min(1).max(64), source: z.enum(['user', 'history']) }));
export const addressBookStore = createStore<AddressBookEntry[]>(load('addressBook', BookSchema, []));
addressBookStore.subscribe(() => save('addressBook', addressBookStore.get()));

/** Verified contracts from the support matrix, used as lookalike references (never as "safe" labels). */
export function registryBook(): AddressBookEntry[] {
  return Object.entries(ROBINHOOD_MAINNET.contracts).map(([name, c]) => ({ address: c.address, label: `${name} (registry)`, source: 'history' as const }));
}

export function fullBook(): AddressBookEntry[] {
  return [...addressBookStore.get(), ...registryBook()];
}

export interface PoisoningResult {
  candidate: string;
  valid: boolean;
  known?: AddressBookEntry;
  lookalikes: ReturnType<typeof findLookalikes>;
}

export function checkPoisoning(candidate: string, book: readonly AddressBookEntry[] = fullBook()): PoisoningResult {
  const c = candidate.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(c)) return { candidate: c, valid: false, lookalikes: [] };
  const known = isKnownAddress(c, book);
  return { candidate: c, valid: true, ...(known ? { known } : {}), lookalikes: known ? [] : findLookalikes(c, book) };
}

// ---- analyzer ----
export type AnalyzerInput =
  | { kind: 'calldata'; to: string; data: string; from?: string; value?: string }
  | { kind: 'txhash'; hash: string };

export function parseAnalyzerInput(i: AnalyzerInput): { ok: true; tx: TxInput } | { ok: false; error: string } {
  if (i.kind === 'txhash') return { ok: false, error: 'use fetchTxForAnalysis for hashes' };
  const to = i.to.trim();
  const data = i.data.trim().replace(/\s+/g, '');
  if (!/^0x[0-9a-fA-F]{40}$/.test(to)) return { ok: false, error: 'Target must be a 0x-prefixed 20-byte address.' };
  if (!/^0x([0-9a-fA-F]{2})*$/.test(data)) return { ok: false, error: 'Calldata must be 0x-prefixed hex with an even number of digits.' };
  if (data.length > 2 + 2 * 128 * 1024) return { ok: false, error: 'Calldata is larger than 128 KiB.' };
  const from = (i.from?.trim() || '0x0000000000000000000000000000000000000000') as `0x${string}`;
  if (!/^0x[0-9a-fA-F]{40}$/.test(from)) return { ok: false, error: 'Sender must be an address (or leave it empty).' };
  let value = 0n;
  if (i.value?.trim()) {
    if (!/^\d+$/.test(i.value.trim())) return { ok: false, error: 'Value is in wei, digits only.' };
    value = BigInt(i.value.trim());
  }
  return { ok: true, tx: { from, to: to as `0x${string}`, data: data as Hex, value } };
}

export async function fetchTxForAnalysis(rc: ReadClient, hash: string): Promise<TxInput> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash.trim())) throw new Error('A transaction hash is 0x followed by 64 hex characters.');
  const tx = await rc.client.getTransaction({ hash: hash.trim() as Hex });
  if (!tx.to) throw new Error('Contract creation transactions are not analyzed.');
  return { from: tx.from.toLowerCase() as `0x${string}`, to: tx.to.toLowerCase() as `0x${string}`, data: tx.input, value: tx.value };
}

export function analyze(tx: TxInput, opts: { chainId: number; walletChainId?: number; now: number; simulation?: Parameters<typeof analyzeTransaction>[1]['simulation']; book?: readonly AddressBookEntry[]; privacy?: PrivacyKnownAddresses }): AnalysisReport {
  return analyzeTransaction(tx, {
    chainId: opts.chainId,
    ...(opts.privacy ? { privacy: opts.privacy } : {}),
    ...(opts.walletChainId !== undefined ? { walletChainId: opts.walletChainId } : {}),
    addressBook: opts.book ?? fullBook(),
    contractInfo: knownContract,
    ...(opts.simulation ? { simulation: opts.simulation } : {}),
    now: opts.now,
  });
}

export async function simulateForAnalysis(rc: ReadClient, tx: TxInput, now = Date.now()) {
  const r = await simulateCall(rc, { chainId: rc.chain.id, from: tx.from, to: tx.to, ...(tx.data ? { data: tx.data } : {}), value: tx.value ?? 0n });
  return envelopeSimulation(r, now);
}

/** Split findings: confirmed (decoded evidence) vs heuristic vs unknown. */
export function groupFindings(fs: readonly Finding[]): { confirmed: Finding[]; heuristic: Finding[]; unknown: Finding[] } {
  return { confirmed: fs.filter((f) => f.basis === 'evidence'), heuristic: fs.filter((f) => f.basis === 'heuristic'), unknown: fs.filter((f) => f.basis === 'unknown') };
}

// ---- fixtures (clearly labeled examples; contain no real user data) ----
const FIX_ABI = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',
  'function multicall(bytes[] data) returns (bytes[])',
]);
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as const;
/** Shares the first 4 and last 4 hex characters with SwapRouter02 (0xcaf6…5cb2): a classic poisoning lookalike. */
export const LOOKALIKE_ROUTER = '0xcaf6e1d0bad0000000000000000000000c0e5cb2' as const;

export const ANALYZER_FIXTURES: Record<'malicious' | 'benign' | 'unknown', { label: string; input: Extract<AnalyzerInput, { kind: 'calldata' }> }> = {
  malicious: {
    label: 'Example: unlimited approval to a lookalike router, bundled in a multicall',
    input: {
      kind: 'calldata',
      to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
      from: '0x1111111111111111111111111111111111111111',
      data: encodeFunctionData({
        abi: FIX_ABI,
        functionName: 'multicall',
        args: [[encodeFunctionData({ abi: FIX_ABI, functionName: 'approve', args: [LOOKALIKE_ROUTER, MAX_UINT256] }), encodeFunctionData({ abi: FIX_ABI, functionName: 'transferFrom', args: ['0x1111111111111111111111111111111111111111', LOOKALIKE_ROUTER, 1_000_000n] })]],
      }),
    },
  },
  benign: {
    label: 'Example: exact 25 USDG approval to the verified SwapRouter02',
    input: { kind: 'calldata', to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', from: '0x1111111111111111111111111111111111111111', data: encodeFunctionData({ abi: FIX_ABI, functionName: 'approve', args: [ROUTER, 25_000_000n] }) },
  },
  unknown: {
    label: 'Example: unrecognized function on an unknown contract',
    input: { kind: 'calldata', to: '0x9999999999999999999999999999999999999999', from: '0x1111111111111111111111111111111111111111', data: '0xdeadbeef000000000000000000000000000000000000000000000000000000000000002a' },
  },
};
