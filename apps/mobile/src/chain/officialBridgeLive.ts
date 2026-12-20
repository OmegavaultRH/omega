/**
 * Live side of the official bridge on the phone: read both chains for a kept transfer record and save what changed.
 * Read-only (the claim itself is signed in the sign sheet). Uses the app's RPCs: Robinhood Chain's official RPC and
 * the Ethereum public RPC (ethereum-rpc.publicnode.com), the same ones the bridge tracking already uses.
 */
import { useEffect } from 'react';
import { observeDeposit, observeWithdrawalClaim, type WithdrawalClaimObservation } from '@omega/chain';
import { applyDepositObservation, applyWithdrawalObservation, dueForCheck, newBridgeRecord, type BridgeRecord, type OfficialPlan } from '../lib/officialBridge';
import { getState, recordError, saveBridgeRecord, useApp } from '../state/store';
import { parentReadClient, readClient } from './reads';

/** Keep a record for a transfer the wallet just sent (idempotent: the same hash keeps its record). */
export async function keepSentTransfer(plan: Extract<OfficialPlan, { ok: true }>, account: `0x${string}`, hash: `0x${string}`): Promise<void> {
  const exists = getState().bridges.some((b) => b.sourceTxHash === hash.toLowerCase());
  if (exists) return;
  await saveBridgeRecord(newBridgeRecord({ direction: plan.direction, sourceTxHash: hash, account, amount: BigInt(plan.material.amountRaw), receive: plan.receive, viaOmega: plan.viaOmega, now: Date.now() }));
}

/** Read both chains for one record and save it. Returns the withdrawal observation (it carries the built claim). */
export async function checkBridgeRecord(r: BridgeRecord): Promise<{ record: BridgeRecord; withdrawal?: WithdrawalClaimObservation }> {
  if (r.direction === 'withdraw') {
    const obs = await observeWithdrawalClaim(parentReadClient(), readClient(), r.l2ChainId, r.sourceTxHash as `0x${string}`);
    const record = applyWithdrawalObservation(r, obs, Date.now());
    await saveBridgeRecord(record);
    return { record, withdrawal: obs };
  }
  const obs = await observeDeposit(parentReadClient(), readClient(), r.l2ChainId, r.sourceTxHash as `0x${string}`);
  const record = applyDepositObservation(r, obs, Date.now());
  await saveBridgeRecord(record);
  return { record };
}

let running = false;
/** Check every record that is due (one at a time, public RPCs throttle). */
export async function refreshDueRecords(now = Date.now()): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (const r of getState().bridges.filter((b) => dueForCheck(b, now))) {
      await checkBridgeRecord(r).catch((e: unknown) => recordError(e));
    }
  } finally {
    running = false;
  }
}

/** While mounted: check due records now and every few minutes (Home and Bridge show "ready to collect" from this). */
export function useBridgeRecordRefresh(everyMs = 5 * 60_000): void {
  const n = useApp((s) => s.bridges.length);
  useEffect(() => {
    if (!n) return;
    void refreshDueRecords();
    const t = setInterval(() => void refreshDueRecords(), everyMs);
    return () => clearInterval(t);
  }, [n, everyMs]);
}
