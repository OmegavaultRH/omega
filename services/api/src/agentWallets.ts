/**
 * Read models for /v1/agent-wallets/*: an owner's agent wallets and a v2 agent wallet's requests (proposals) and
 * notes, from the indexer (services/indexer config.ts agentFactorySources / agentWalletSources, kind 'agents').
 *
 * For clients whose RPC refuses eth_getLogs (Base's public RPC). The index is a pointer, not an authority: every item
 * carries the transaction that emitted it, and clients fetch that receipt and decode the log themselves (calldata of a
 * request is never served here), then re-read ownership and request status on chain. A dishonest or stale index can
 * only leave entries out, not forge them.
 */
import { sourceHeads, type Db } from '@omega/indexer';
import { encodeCursor, type CursorPos } from './data.ts';

export const AGENT_FACTORY_CONTRACTS = { OmegaAgentWalletFactory: 1, OmegaAgentWalletFactoryV2: 2 } as const;
const WALLET = 'OmegaAgentWalletV2';
const STATUS_BY_EVENT: Readonly<Record<string, 'executed' | 'rejected' | 'cancelled'>> = { ProposalApproved: 'executed', ProposalRejected: 'rejected', ProposalCancelled: 'cancelled' };

export type ProposalStatus = 'pending' | 'executed' | 'rejected' | 'cancelled';

export interface AgentWalletItem {
  wallet: string;
  factory: string;
  version: 1 | 2;
  blockNumber: string;
  txHash: string;
}
export interface AgentProposalItem {
  hash: string;
  id: string;
  agent: string;
  expiresAt: string;
  blockNumber: string;
  txHash: string;
  status: ProposalStatus;
}
export interface AgentNoteItem {
  note: string;
  allowed: boolean;
  used: boolean;
  blockNumber: string;
  txHash: string;
}
export interface AgentPage<T> {
  chainId: number;
  items: T[];
  nextCursor: string | null;
  /** Last block every source behind this answer is indexed to (inclusive). Newer activity is not in `items` yet. */
  indexedTo: string;
}

const hasIndex = (db: Db, name: string) => db.prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = ?`).get(name) !== undefined;
const afterClause = (after?: CursorPos) => (after ? ' AND (block_number < ? OR (block_number = ? AND log_index < ?))' : '');
const afterParams = (after?: CursorPos) => (after ? [Number(after.block), Number(after.block), after.logIndex] : []);

function pageOf<R extends { block_number: number; log_index: number }, T>(rows: R[], limit: number, map: (r: R) => T) {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items: items.map(map), nextCursor: rows.length > limit && last ? encodeCursor({ blockNumber: BigInt(last.block_number), logIndex: last.log_index }) : null };
}

/**
 * Wallets the indexed agent wallet factories created FOR `owner` (WalletCreated.owner), newest first. Null when no
 * agent wallet factory is indexed on `chainId` (not deployed there, or indexing is off). Ownership can change after
 * creation: clients re-check `owner()` on chain.
 */
export function agentWalletsOf(db: Db, chainId: number, owner: string, limit: number, after?: CursorPos): AgentPage<AgentWalletItem> | null {
  const factories = sourceHeads(db).filter((s) => s.chainId === chainId && s.kind === 'agents' && s.contract in AGENT_FACTORY_CONTRACTS);
  if (!factories.length) return null;
  const hint = hasIndex(db, 'events_agent_wallets_by_owner') ? ' INDEXED BY events_agent_wallets_by_owner' : '';
  const sql = `SELECT address, contract, tx_hash, block_number, log_index, json_extract(args, '$.wallet') AS wallet FROM events${hint}
    WHERE chain_id = ? AND json_extract(args, '$.owner') = ? AND name = 'WalletCreated'
      AND contract IN (${factories.map(() => '?').join(', ')}) AND address IN (${factories.map(() => '?').join(', ')})${afterClause(after)}
    ORDER BY block_number DESC, log_index DESC LIMIT ?`;
  const rows = db.prepare(sql).all(chainId, owner.toLowerCase(), ...factories.map((s) => s.contract), ...factories.map((s) => s.address), ...afterParams(after), limit + 1) as unknown as {
    address: string;
    contract: keyof typeof AGENT_FACTORY_CONTRACTS;
    tx_hash: string;
    block_number: number;
    log_index: number;
    wallet: string;
  }[];
  const indexedTo = factories.reduce((m, s) => (s.checkpointBlock < m ? s.checkpointBlock : m), factories[0]!.checkpointBlock);
  return {
    chainId,
    ...pageOf(rows, limit, (r) => ({ wallet: r.wallet, factory: r.address, version: AGENT_FACTORY_CONTRACTS[r.contract], blockNumber: String(r.block_number), txHash: r.tx_hash })),
    indexedTo: (indexedTo < 0n ? 0n : indexedTo).toString(),
  };
}

/** The indexed v2 wallet source of `wallet`, or undefined (not a v2 wallet of an indexed factory, or not discovered yet). */
function walletSource(db: Db, chainId: number, wallet: string) {
  const id = `${chainId}:${WALLET}:${wallet.toLowerCase()}`;
  return sourceHeads(db).find((s) => s.id === id);
}

const walletHint = (db: Db) => (hasIndex(db, 'events_agent_wallet_by_address') ? ' INDEXED BY events_agent_wallet_by_address' : '');
const cp = (b: bigint) => (b < 0n ? 0n : b).toString();

/**
 * Requests (Proposed) of one v2 agent wallet, newest first, with the status the index has seen (an expired request
 * stays 'pending' here, as it does on chain). Null when the wallet is not an indexed v2 agent wallet.
 */
export function agentWalletProposals(db: Db, chainId: number, wallet: string, limit: number, after?: CursorPos): AgentPage<AgentProposalItem> | null {
  const src = walletSource(db, chainId, wallet);
  if (!src) return null;
  const hint = walletHint(db);
  const rows = db
    .prepare(
      `SELECT tx_hash, block_number, log_index, json_extract(args, '$.hash') AS hash, json_extract(args, '$.agent') AS agent, json_extract(args, '$.id') AS id, json_extract(args, '$.expiresAt') AS expiresAt
       FROM events${hint} WHERE chain_id = ? AND address = ? AND contract = '${WALLET}' AND name = 'Proposed'${afterClause(after)}
       ORDER BY block_number DESC, log_index DESC LIMIT ?`,
    )
    .all(chainId, src.address, ...afterParams(after), limit + 1) as unknown as { tx_hash: string; block_number: number; log_index: number; hash: string; agent: string; id: string; expiresAt: string }[];
  const page = rows.slice(0, limit);
  // Final status of the requests on this page only; the last terminal event wins (the contract allows one).
  const status = new Map<string, ProposalStatus>();
  if (page.length) {
    const ends = db
      .prepare(
        `SELECT name, json_extract(args, '$.hash') AS hash FROM events${hint}
         WHERE chain_id = ? AND address = ? AND contract = '${WALLET}' AND name IN ('ProposalApproved', 'ProposalRejected', 'ProposalCancelled')
           AND json_extract(args, '$.hash') IN (SELECT value FROM json_each(?)) ORDER BY block_number, log_index`,
      )
      .all(chainId, src.address, JSON.stringify(page.map((r) => r.hash))) as unknown as { name: string; hash: string }[];
    for (const e of ends) status.set(e.hash, STATUS_BY_EVENT[e.name]!);
  }
  return {
    chainId,
    ...pageOf(rows, limit, (r) => ({ hash: r.hash, id: String(r.id), agent: r.agent, expiresAt: String(r.expiresAt), blockNumber: String(r.block_number), txHash: r.tx_hash, status: status.get(r.hash) ?? 'pending' })),
    indexedTo: cp(src.checkpointBlock),
  };
}

/**
 * Notes of one v2 agent wallet (NoteSet, NoteUsed replayed in order): whether the note is allowed now, whether it
 * was ever used, and the transaction of its last change. Newest change first. Null when the wallet is not an indexed
 * v2 agent wallet.
 */
export function agentWalletNotes(db: Db, chainId: number, wallet: string, limit: number, after?: CursorPos): AgentPage<AgentNoteItem> | null {
  const src = walletSource(db, chainId, wallet);
  if (!src) return null;
  const rows = db
    .prepare(
      `SELECT name, tx_hash, block_number, log_index, json_extract(args, '$.note') AS note, json_extract(args, '$.allowed') AS allowed
       FROM events${walletHint(db)} WHERE chain_id = ? AND address = ? AND contract = '${WALLET}' AND name IN ('NoteSet', 'NoteUsed')
       ORDER BY block_number, log_index`,
    )
    .iterate(chainId, src.address) as Iterable<{ name: string; tx_hash: string; block_number: number; log_index: number; note: string; allowed: number | null }>;
  const notes = new Map<string, AgentNoteItem & { block_number: number; log_index: number }>();
  for (const r of rows) {
    const prev = notes.get(r.note);
    const used = (prev?.used ?? false) || r.name === 'NoteUsed';
    // NoteUsed clears the note (OmegaAgentWalletV2._applyCheck); NoteSet sets it to `allowed`.
    const allowed = r.name === 'NoteUsed' ? false : r.allowed === 1;
    notes.delete(r.note);
    notes.set(r.note, { note: String(r.note), allowed, used, blockNumber: String(r.block_number), txHash: r.tx_hash, block_number: r.block_number, log_index: r.log_index });
  }
  let list = [...notes.values()].reverse();
  if (after) list = list.filter((n) => BigInt(n.block_number) < after.block || (BigInt(n.block_number) === after.block && n.log_index < after.logIndex));
  list.sort((a, b) => b.block_number - a.block_number || b.log_index - a.log_index);
  return {
    chainId,
    ...pageOf(list.slice(0, limit + 1), limit, ({ note, allowed, used, blockNumber, txHash }) => ({ note, allowed, used, blockNumber, txHash })),
    indexedTo: cp(src.checkpointBlock),
  };
}
