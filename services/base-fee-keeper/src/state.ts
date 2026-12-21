/**
 * Local cache of the keeper (JSON file). Everything in it can be rebuilt from Base: it only saves rescanning logs and
 * remembers transactions in flight so a run never sends a second settlement for a batch whose first is unmined.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Address, Hex } from 'viem';
import type { AcrossFillStatus } from '@omega/chain';

export interface BridgeRecord {
  txHash: Hex;
  block: string;
  asset: Address;
  amount: string;
  outputAmount: string;
  settlementId: string;
  depositId?: string;
  /** Across indexer status; 'filled' / 'refunded' are final. */
  status: AcrossFillStatus | 'sent';
  fillTx?: Hex;
  refundTx?: Hex;
  checkedAt?: number;
}

export interface InflightTx {
  txHash: Hex;
  kind: 'flush' | 'settleAndBridge' | 'bridgeBalance';
  /** settlement id (settleAndBridge) or `${sink}:${asset}` (flush) or asset (bridgeBalance). */
  ref: string;
  sentAt: number;
}

export interface KeeperState {
  version: 1;
  /** Next block to scan for FeeReceived / Bridged logs. */
  logCursor: string;
  /** Per sink: flush receipts already enumerated (OmegaFeeSink.flushCount). */
  sinkFlushes: Record<string, number>;
  /** FeeCollector receipt keys not yet seen settled or refunded. */
  openKeys: Hex[];
  bridges: BridgeRecord[];
  inflight: InflightTx[];
}

export function emptyState(scanFrom: bigint): KeeperState {
  return { version: 1, logCursor: scanFrom.toString(), sinkFlushes: {}, openKeys: [], bridges: [], inflight: [] };
}

export function loadState(path: string, scanFrom: bigint): KeeperState {
  if (!existsSync(path)) return emptyState(scanFrom);
  const s = JSON.parse(readFileSync(path, 'utf8')) as KeeperState;
  if (s.version !== 1) throw new Error(`unknown keeper state version in ${path}`);
  return { ...emptyState(scanFrom), ...s };
}

export function saveState(path: string, s: KeeperState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, path);
}

export const FINAL_STATUSES: ReadonlySet<string> = new Set(['filled', 'refunded']);

/** Add or update a bridge record by transaction hash; newest last; keeps the last 200. */
export function upsertBridge(s: KeeperState, b: BridgeRecord): void {
  const i = s.bridges.findIndex((x) => x.txHash.toLowerCase() === b.txHash.toLowerCase());
  if (i >= 0) s.bridges[i] = { ...s.bridges[i]!, ...b, status: FINAL_STATUSES.has(s.bridges[i]!.status) ? s.bridges[i]!.status : b.status };
  else s.bridges.push(b);
  s.bridges.sort((a, b2) => Number(BigInt(a.block) - BigInt(b2.block)));
  if (s.bridges.length > 200) s.bridges.splice(0, s.bridges.length - 200);
}
