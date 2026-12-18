/**
 * Allowance scanner + revoke builder.
 *
 * Approval logs are used only as hints for which (token, spender) pairs exist; the current allowance is then
 * read with `allowance(owner, spender)` at one pinned block, which is the source of truth. Scans are bounded
 * (block range + page cap) and default to the finalized cutoff for reorg safety. Revocation builds real
 * `approve(spender, 0)` / `setApprovalForAll(operator, false)` calldata for the user to sign in their own wallet;
 * nothing is sent here.
 */
import { encodeFunctionData, erc20Abi, getAddress, pad, parseAbi, toEventSelector, type Hex } from 'viem';
import { finalizedCutoff, type ReadClient } from '@omega/chain';
import { isUnlimited } from './decode.ts';

export const APPROVAL_TOPIC = toEventSelector('event Approval(address indexed owner, address indexed spender, uint256 value)');
export const APPROVAL_FOR_ALL_TOPIC = toEventSelector('event ApprovalForAll(address indexed owner, address indexed operator, bool approved)');
const SET_APPROVAL_ABI = parseAbi(['function setApprovalForAll(address operator, bool approved)', 'function isApprovedForAll(address owner, address operator) view returns (bool)']);

export interface ApprovalHint {
  token: `0x${string}`;
  spender: `0x${string}`;
  kind: 'erc20' | 'operator';
  lastBlock: bigint;
  lastTx: Hex;
  lastBlockHash: Hex;
}

export interface AllowanceEntry {
  token: `0x${string}`;
  spender: `0x${string}`;
  kind: 'erc20' | 'operator';
  /** ERC-20: current allowance. Operator: 1n if approved, 0n otherwise. */
  current: bigint;
  unlimited: boolean;
  lastApproval: { block: bigint; tx: Hex };
}

export interface AllowanceScan {
  owner: `0x${string}`;
  chainId: number;
  entries: AllowanceEntry[];
  /** Range actually scanned. Approvals outside it are not included: say so in the UI. */
  scannedFrom: bigint;
  scannedTo: bigint;
  complete: boolean;
  stateBlock: bigint;
  cutoffSource: 'finalized_tag' | 'depth_fallback' | 'explicit';
  provider: string;
  observedAt: number;
  errors: string[];
}

export interface ScanOptions {
  fromBlock: bigint;
  toBlock?: bigint;
  pageSize?: bigint;
  maxPages?: number;
  includeUnfinalized?: boolean;
  /** Skip pairs whose current allowance is zero (default true). */
  hideZero?: boolean;
}

/** Collapse raw logs into hints (latest per token/spender/kind). ERC-721 Approval (4 topics) is ignored. */
export function collectApprovalHints(logs: readonly { address: string; topics: readonly (Hex | null)[]; blockNumber: bigint | null; transactionHash: Hex | null; blockHash: Hex | null; logIndex: number | null }[]): ApprovalHint[] {
  const map = new Map<string, ApprovalHint & { li: number }>();
  for (const l of logs) {
    const t0 = l.topics[0];
    const kind = t0 === APPROVAL_TOPIC && l.topics.length === 3 ? 'erc20' : t0 === APPROVAL_FOR_ALL_TOPIC && l.topics.length === 3 ? 'operator' : null;
    if (!kind || l.blockNumber == null || !l.transactionHash || !l.blockHash || !l.topics[2]) continue;
    const spender = `0x${l.topics[2].slice(26)}`.toLowerCase() as `0x${string}`;
    const token = l.address.toLowerCase() as `0x${string}`;
    const key = `${kind}|${token}|${spender}`;
    const prev = map.get(key);
    const li = l.logIndex ?? 0;
    if (!prev || l.blockNumber > prev.lastBlock || (l.blockNumber === prev.lastBlock && li > prev.li)) {
      map.set(key, { token, spender, kind, lastBlock: l.blockNumber, lastTx: l.transactionHash, lastBlockHash: l.blockHash, li });
    }
  }
  return [...map.values()].map(({ li: _li, ...h }) => h);
}

/** One Approval log as an explorer returns it (hints only: every amount shown is read again from the chain). */
export interface ExplorerApprovalLog {
  address: string;
  topics: readonly (string | null)[];
  blockNumber: bigint;
  transactionHash: string;
  logIndex: number;
}

/**
 * "Who can spend my tokens right now": the owner's ERC-20 Approval logs (from an explorer, whole history) are only
 * hints; each token/spender pair is then read with allowance() at the latest block. A log that is wrong or forged
 * can only hide nothing and add nothing: a pair whose allowance reads 0 is dropped.
 */
export async function currentAllowancesFromLogs(
  rc: ReadClient,
  owner: `0x${string}`,
  logs: readonly ExplorerApprovalLog[],
  opts: { retryPauseMs?: number; complete?: boolean; errors?: readonly string[] } = {},
): Promise<AllowanceScan> {
  const latest = await rc.client.getBlockNumber();
  const ownerTopic = pad(getAddress(owner).toLowerCase() as Hex, { size: 32 }).toLowerCase();
  const pause = opts.retryPauseMs ?? 600;
  const errors: string[] = [...(opts.errors ?? [])];
  const pairs = new Map<string, { token: `0x${string}`; spender: `0x${string}`; block: bigint; li: number; tx: `0x${string}` }>();
  for (const l of logs) {
    const t = l.topics.filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase());
    if (t.length !== 3 || t[0] !== APPROVAL_TOPIC || t[1] !== ownerTopic || !/^0x[0-9a-fA-F]{40}$/.test(l.address) || !/^0x[0-9a-fA-F]{64}$/.test(l.transactionHash)) continue;
    const token = l.address.toLowerCase() as `0x${string}`;
    const spender = `0x${t[2]!.slice(26)}` as `0x${string}`;
    const k = `${token}|${spender}`;
    const prev = pairs.get(k);
    if (!prev || l.blockNumber > prev.block || (l.blockNumber === prev.block && l.logIndex > prev.li)) pairs.set(k, { token, spender, block: l.blockNumber, li: l.logIndex, tx: l.transactionHash.toLowerCase() as `0x${string}` });
  }
  const entries: AllowanceEntry[] = [];
  const list = [...pairs.values()];
  // A few reads at a time; the public RPC answers 429 when asked too fast.
  const worker = async () => {
    for (let h = list.shift(); h; h = list.shift()) {
      try {
        let current: bigint | undefined;
        for (let i = 0; current === undefined; i++) {
          try {
            current = await rc.client.readContract({ address: getAddress(h.token), abi: erc20Abi, functionName: 'allowance', args: [getAddress(owner), getAddress(h.spender)] });
          } catch (e) {
            if (i >= 3) throw e;
            await new Promise((r) => setTimeout(r, pause * 2 ** i));
          }
        }
        if (current === 0n) continue;
        entries.push({ token: h.token, spender: h.spender, kind: 'erc20', current, unlimited: isUnlimited('erc20_approve', current), lastApproval: { block: h.block, tx: h.tx } });
      } catch (e) {
        errors.push(`state ${h.token}/${h.spender}: ${(e as Error).message.slice(0, 200)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  entries.sort((a, b) => Number(b.unlimited) - Number(a.unlimited) || (a.token < b.token ? -1 : a.token > b.token ? 1 : a.spender < b.spender ? -1 : 1));
  return { owner: owner.toLowerCase() as `0x${string}`, chainId: rc.chain.id, entries, scannedFrom: 0n, scannedTo: latest, complete: (opts.complete ?? true) && errors.length === 0, stateBlock: latest, cutoffSource: 'explicit', provider: rc.provider, observedAt: Date.now(), errors };
}

export async function scanAllowances(rc: ReadClient, owner: `0x${string}`, opts: ScanOptions): Promise<AllowanceScan> {
  // Robinhood Chain public RPC allows at most 30,000 blocks per address-less eth_getLogs (observed 2026-12-14).
  let pageSize = opts.pageSize ?? 25_000n;
  const maxPages = opts.maxPages ?? 50;
  let cutoff: bigint;
  let cutoffSource: AllowanceScan['cutoffSource'];
  if (opts.includeUnfinalized) {
    cutoff = await rc.client.getBlockNumber();
    cutoffSource = 'explicit';
  } else {
    const f = await finalizedCutoff(rc);
    cutoff = f.block;
    cutoffSource = f.source;
  }
  if (opts.toBlock !== undefined && opts.toBlock < cutoff) cutoff = opts.toBlock;
  const ownerTopic = pad(getAddress(owner).toLowerCase() as Hex, { size: 32 });
  const logs: Parameters<typeof collectApprovalHints>[0][number][] = [];
  const errors: string[] = [];
  let from = opts.fromBlock;
  let pages = 0;
  let halvings = 0;
  let scannedTo = opts.fromBlock - 1n;
  while (from <= cutoff && pages < maxPages) {
    const to = from + pageSize - 1n < cutoff ? from + pageSize - 1n : cutoff;
    try {
      const page = await rc.client.request({
        method: 'eth_getLogs',
        params: [{ fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`, topics: [[APPROVAL_TOPIC, APPROVAL_FOR_ALL_TOPIC], ownerTopic] }],
      } as never);
      for (const l of page as { address: string; topics: Hex[]; blockNumber: Hex; transactionHash: Hex; blockHash: Hex; logIndex: Hex }[]) {
        logs.push({ address: l.address, topics: l.topics, blockNumber: BigInt(l.blockNumber), transactionHash: l.transactionHash, blockHash: l.blockHash, logIndex: Number(BigInt(l.logIndex)) });
      }
    } catch (e) {
      const msg = (e as Error).message;
      // Read-only retry with a smaller range when the provider rejects the span or result size.
      if (/only \d+ are allowed|block range|more than \d+ results|too many|limit exceeded/i.test(msg) && pageSize > 1_000n && halvings < 6) {
        pageSize /= 2n;
        halvings++;
        continue;
      }
      errors.push(`logs ${from}-${to}: ${msg.slice(0, 200)}`);
      break; // stop: report partial range rather than skipping a gap
    }
    scannedTo = to;
    pages++;
    from = to + 1n;
  }
  const hints = collectApprovalHints(logs);
  const stateBlock = scannedTo >= opts.fromBlock ? scannedTo : cutoff;
  const entries: AllowanceEntry[] = [];
  for (const h of hints) {
    try {
      const read = async (at: bigint | undefined): Promise<bigint> => {
        const block = at !== undefined ? { blockNumber: at } : {};
        if (h.kind === 'erc20') return rc.client.readContract({ address: getAddress(h.token), abi: erc20Abi, functionName: 'allowance', args: [getAddress(owner), getAddress(h.spender)], ...block });
        return (await rc.client.readContract({ address: getAddress(h.token), abi: SET_APPROVAL_ABI, functionName: 'isApprovedForAll', args: [getAddress(owner), getAddress(h.spender)], ...block })) ? 1n : 0n;
      };
      // Public RPCs often keep no state at older blocks ("historical state … is not available"): then read today's
      // permission, which is the one that can be spent anyway.
      let current: bigint;
      try {
        current = await read(stateBlock);
      } catch {
        current = await read(undefined);
      }
      if (current === 0n && opts.hideZero !== false) continue;
      entries.push({ token: h.token, spender: h.spender, kind: h.kind, current, unlimited: h.kind === 'operator' ? current === 1n : isUnlimited('erc20_approve', current), lastApproval: { block: h.lastBlock, tx: h.lastTx } });
    } catch (e) {
      errors.push(`state ${h.token}/${h.spender}: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  entries.sort((a, b) => Number(b.unlimited) - Number(a.unlimited) || (a.token < b.token ? -1 : 1));
  return {
    owner: owner.toLowerCase() as `0x${string}`,
    chainId: rc.chain.id,
    entries,
    scannedFrom: opts.fromBlock,
    scannedTo,
    complete: scannedTo >= cutoff && errors.length === 0,
    stateBlock,
    cutoffSource,
    provider: rc.provider,
    observedAt: Date.now(),
    errors,
  };
}

/**
 * Reorg check for cached hints: if a hint's block hash is no longer canonical, the cache is invalid and the
 * range must be rescanned.
 */
export async function hintsStillCanonical(rc: ReadClient, hints: readonly ApprovalHint[]): Promise<{ ok: boolean; reorged: ApprovalHint[] }> {
  const reorged: ApprovalHint[] = [];
  for (const h of hints) {
    const b = await rc.client.getBlock({ blockNumber: h.lastBlock }).catch(() => undefined);
    if (!b || b.hash !== h.lastBlockHash) reorged.push(h);
  }
  return { ok: reorged.length === 0, reorged };
}

export interface RevokeTx {
  chainId: number;
  to: `0x${string}`;
  data: Hex;
  value: 0n;
  description: string;
}

/** Real approve(spender, 0) calldata. The user signs it in their own wallet. */
export function buildRevokeTx(chainId: number, entry: Pick<AllowanceEntry, 'token' | 'spender' | 'kind'>): RevokeTx {
  const to = entry.token.toLowerCase() as `0x${string}`;
  if (entry.kind === 'operator') {
    return { chainId, to, value: 0n, data: encodeFunctionData({ abi: SET_APPROVAL_ABI, functionName: 'setApprovalForAll', args: [getAddress(entry.spender), false] }), description: `Remove operator ${entry.spender} on ${to}` };
  }
  return { chainId, to, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [getAddress(entry.spender), 0n] }), description: `Set allowance of ${entry.spender} on ${to} to 0` };
}
