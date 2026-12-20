/**
 * The official (canonical) bridge between Ethereum and Robinhood Chain, signed by the phone's own wallet.
 *
 *   Out  Robinhood Chain → Ethereum: OmegaCanonicalWithdrawFeeWrapper.withdrawEth (the Omega fee, then ArbSys.withdrawEth)
 *        when the fee contract is deployed and its live rate is above 0, else ArbSys.withdrawEth directly. Then the
 *        challenge period (~6.4 days), then the claim on Ethereum: Outbox.executeTransaction with the proof from
 *        NodeInterface.constructOutboxProof, built and checked by observeWithdrawalClaim.
 *   In   Ethereum → Robinhood Chain: OmegaL1BridgeFeeWrapper.depositEth (charged) or Inbox.depositEth.
 *
 * ETH only, the same as the browser extension (tokens through the official bridge are on the website). Every call is
 * built by the shared builders in @omega/chain (the same ones the extension and the website use); this file only picks
 * the route, writes the reviewed material and keeps a small persistent record per transfer so the phone can follow the
 * challenge period and offer the claim when it is ready. Nothing here signs or sends.
 */
import { keccak256, getAddress } from 'viem';
import { z } from 'zod';
import {
  buildCanonicalWithdrawEthViaOmega,
  buildDepositEth,
  buildL1DepositEthViaOmega,
  canonicalBridgeDeployment,
  confirmPeriodSeconds,
  createCanonicalBridgeAdapter,
  feeChargerFor,
  feeDeadline,
  omegaFeeLine,
  type BuiltCall,
  type DepositObservation,
  type OmegaFeeLine,
  type ResolvedOmegaFee,
  type RetryableGasParams,
  type WithdrawalClaimObservation,
} from '@omega/chain';
import type { Material } from '@omega/domain';
import type { KV } from './kv';
import { FEE_READ_FAILED } from './omegaFee';
import { fmtSecs } from './bridgeRoutes';

type Addr = `0x${string}`;
export const OFFICIAL_L2 = 4663;
export const OFFICIAL_L1 = 1;

export type OfficialPlan =
  | {
      ok: true;
      direction: 'withdraw' | 'deposit';
      /** The one transaction the wallet signs (no approval: ETH only). */
      call: BuiltCall;
      /** Omega fee line, shown before anything else on the review. */
      fee: OmegaFeeLine;
      /** True when the call goes through the Omega official-bridge contract. */
      viaOmega: boolean;
      /** What arrives on the other chain (gross minus the Omega fee). */
      receive: bigint;
      /** Retryable gas carried on top of the amount (deposits through the Omega contract; unused part refunded on arrival). */
      bridgeGas: bigint;
      material: Material;
      title: string;
    }
  | { ok: false; message: string };

const lower = (a: string) => a.toLowerCase();
const errText = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : String(e));

function material(call: BuiltCall, p: { from: Addr; destinationChainId: number; amount: bigint }): Material {
  return { chainId: call.chainId, destinationChainId: p.destinationChainId, from: lower(p.from), to: lower(call.to), recipient: lower(p.from), assetId: `${call.chainId}:native`, amountRaw: p.amount.toString(), valueRaw: call.value.toString(), calldataHash: keccak256(call.data), providerId: 'canonical' };
}

/**
 * Robinhood Chain → Ethereum, ETH to the same address. `fee` = resolveOmegaFee on Robinhood Chain; `null` = the read
 * failed: where the fee contract is deployed nothing is built then (no guessed rate).
 */
export function planOfficialWithdraw(p: { account: Addr; amount: bigint; fee: ResolvedOmegaFee | null; now: number; l2ChainId?: number }): OfficialPlan {
  const l2 = p.l2ChainId ?? OFFICIAL_L2;
  const d = canonicalBridgeDeployment(l2);
  if (!d) return { ok: false, message: `There is no checked official bridge for chain ${l2}.` };
  if (p.amount <= 0n) return { ok: false, message: 'Enter an amount above zero.' };
  if (p.fee === null && feeChargerFor(l2, 'BRIDGE_OFFICIAL')) return { ok: false, message: FEE_READ_FAILED };
  try {
    const fee = omegaFeeLine({ product: 'BRIDGE_OFFICIAL', amount: p.amount, bps: p.fee?.bps ?? 0, deployed: !!p.fee?.deployed });
    const account = getAddress(p.account);
    const via = fee.charged && p.fee?.charger ? buildCanonicalWithdrawEthViaOmega(l2, p.fee.charger, { l1Recipient: account, amount: p.amount, maxFeeBps: p.fee.bps, deadline: feeDeadline(p.now) }) : null;
    const call: BuiltCall = via ? { chainId: l2, to: via.to, data: via.data, value: via.value } : { chainId: l2, ...createCanonicalBridgeAdapter().buildSourceTx({ asset: 'native', amount: p.amount, recipient: account }) };
    return { ok: true, direction: 'withdraw', call, fee, viaOmega: !!via, receive: fee.net, bridgeGas: 0n, material: material(call, { from: account, destinationChainId: d.l1ChainId, amount: p.amount }), title: 'Official bridge to Ethereum' };
  } catch (e) {
    return { ok: false, message: errText(e) };
  }
}

/** True when an Ethereum deposit goes through the Omega contract and so needs a retryable gas quote first. */
export function depositNeedsGas(fee: ResolvedOmegaFee | null | undefined): boolean {
  return !!fee && fee.deployed && fee.bps > 0 && !!fee.charger;
}

/**
 * Ethereum → Robinhood Chain, ETH to the same address. `fee` = resolveOmegaFee on Ethereum; `gas` = quoteEthRetryableGas
 * when depositNeedsGas(fee). `hasCode` = the account has code on Ethereum (smart account or EIP-7702 delegation): the
 * deposit could arrive at an address the user does not control, so it is refused (same rule as the extension).
 */
export function planOfficialDeposit(p: { account: Addr; amount: bigint; fee: ResolvedOmegaFee | null; gas: RetryableGasParams | null; hasCode: boolean; now: number; l2ChainId?: number }): OfficialPlan {
  const l2 = p.l2ChainId ?? OFFICIAL_L2;
  const d = canonicalBridgeDeployment(l2);
  if (!d) return { ok: false, message: `There is no checked official bridge for chain ${l2}.` };
  if (p.amount <= 0n) return { ok: false, message: 'Enter an amount above zero.' };
  if (p.hasCode) return { ok: false, message: 'This address is a smart account on Ethereum. The money could arrive at a different address that you may not control, so Omega won\'t prepare it.' };
  if (p.fee === null && feeChargerFor(d.l1ChainId, 'BRIDGE_OFFICIAL')) return { ok: false, message: FEE_READ_FAILED };
  try {
    const fee = omegaFeeLine({ product: 'BRIDGE_OFFICIAL', amount: p.amount, bps: p.fee?.bps ?? 0, deployed: !!p.fee?.deployed });
    const account = getAddress(p.account);
    const charged = fee.charged && depositNeedsGas(p.fee);
    if (charged && !p.gas) return { ok: false, message: 'The bridge gas for Robinhood Chain is not known yet. Check again.' };
    const via = charged ? buildL1DepositEthViaOmega(p.fee!.charger, { l2Recipient: account, amount: p.amount, gas: p.gas!, maxFeeBps: p.fee!.bps, deadline: feeDeadline(p.now) }) : null;
    const call: BuiltCall = via ? { chainId: d.l1ChainId, to: via.to, data: via.data, value: via.value } : buildDepositEth(l2, p.amount);
    return { ok: true, direction: 'deposit', call, fee, viaOmega: !!via, receive: fee.net, bridgeGas: call.value - p.amount, material: material(call, { from: account, destinationChainId: l2, amount: p.amount }), title: 'Official bridge to Robinhood Chain' };
  } catch (e) {
    return { ok: false, message: errText(e) };
  }
}

/** Challenge period of withdrawals in seconds (from Rollup.confirmPeriodBlocks, ~6.4 days on mainnet). */
export function challengeSeconds(l2ChainId = OFFICIAL_L2): number {
  const d = canonicalBridgeDeployment(l2ChainId);
  return d ? confirmPeriodSeconds(d) : 7 * 86_400;
}

// ------------------------------------------------------------------------------------------------ transfer records

/**
 * withdraw: pending (sent, not confirmed on Robinhood Chain) → challenge (waiting period) → ready (claim can be built)
 *           → claiming (claim sent on Ethereum) → claimed.
 * deposit:  pending (sent on Ethereum) → arriving → arrived | needs_redeem (finish it on Robinhood Chain).
 * failed: the source transaction reverted or carried no bridge message. unknown: the deposit can't be found any more.
 */
export const RECORD_STATES = ['pending', 'challenge', 'ready', 'claiming', 'claimed', 'arriving', 'arrived', 'needs_redeem', 'failed', 'unknown'] as const;
export type RecordState = (typeof RECORD_STATES)[number];
const TERMINAL: ReadonlySet<RecordState> = new Set(['claimed', 'arrived', 'failed']);
/** Forward order of a withdrawal: an observation never moves a record back (a stale RPC can lag). */
const WITHDRAW_RANK: Record<string, number> = { pending: 0, challenge: 1, ready: 2, claiming: 3, claimed: 4 };

const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const wei = z.string().regex(/^\d{1,78}$/);
export const BridgeRecordSchema = z
  .object({
    v: z.literal(1),
    id: z.string().min(1).max(80),
    direction: z.enum(['withdraw', 'deposit']),
    l2ChainId: z.number().int().positive(),
    state: z.enum(RECORD_STATES),
    sourceTxHash: hash,
    account: address,
    /** Gross amount the user sent (before the Omega fee). */
    amountWei: wei,
    /** What crosses (gross minus the Omega fee), when known. */
    netWei: wei.optional(),
    feeWei: wei.optional(),
    viaOmega: z.boolean(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
    /** Estimated time the claim can be built (epoch ms, from the Ethereum block estimate). Withdrawals only. */
    readyAt: z.number().int().optional(),
    etaL1Block: wei.optional(),
    claimTxHash: hash.optional(),
    claimSentAt: z.number().int().optional(),
    checkedAt: z.number().int().optional(),
    /** Last status line in plain words (our own text, never user input). */
    detail: z.string().max(240).optional(),
  })
  .strict();
export type BridgeRecord = z.infer<typeof BridgeRecordSchema>;

export function newBridgeRecord(p: { direction: 'withdraw' | 'deposit'; sourceTxHash: Addr; account: Addr; amount: bigint; receive?: bigint; viaOmega: boolean; now: number; l2ChainId?: number }): BridgeRecord {
  const l2 = p.l2ChainId ?? OFFICIAL_L2;
  return BridgeRecordSchema.parse({
    v: 1,
    id: `${p.direction}-${p.sourceTxHash.slice(2).toLowerCase()}`,
    direction: p.direction,
    l2ChainId: l2,
    state: 'pending',
    sourceTxHash: p.sourceTxHash.toLowerCase(),
    account: p.account.toLowerCase(),
    amountWei: p.amount.toString(),
    ...(p.receive !== undefined ? { netWei: p.receive.toString(), feeWei: (p.amount - p.receive).toString() } : {}),
    viaOmega: p.viaOmega,
    createdAt: p.now,
    updatedAt: p.now,
    ...(p.direction === 'withdraw' ? { readyAt: p.now + challengeSeconds(l2) * 1000 } : {}),
    detail: p.direction === 'withdraw' ? 'Sent from Robinhood Chain.' : 'Sent on Ethereum.',
  });
}

function patch(r: BridgeRecord, next: Partial<BridgeRecord>, now: number): BridgeRecord {
  return BridgeRecordSchema.parse({ ...r, ...next, updatedAt: now, checkedAt: now });
}

/** Apply a read of both chains (observeWithdrawalClaim) to a withdrawal record. Pure. */
export function applyWithdrawalObservation(r: BridgeRecord, obs: WithdrawalClaimObservation, now: number): BridgeRecord {
  if (r.direction !== 'withdraw' || TERMINAL.has(r.state)) return r;
  const s = obs.states[0];
  if (!s) return patch(r, {}, now);
  const amounts = obs.viaOmega ? { netWei: obs.viaOmega.bridgedAmount.toString(), feeWei: obs.viaOmega.omegaFee.toString() } : 'message' in s ? { netWei: s.message.callvalue.toString() } : {};
  const forward = (state: RecordState, extra: Partial<BridgeRecord>): BridgeRecord => {
    if ((WITHDRAW_RANK[state] ?? 0) < (WITHDRAW_RANK[r.state] ?? 0)) return patch(r, amounts, now);
    return patch(r, { ...amounts, ...extra, state }, now);
  };
  switch (s.kind) {
    case 'not_found':
    case 'pending':
      return patch(r, { detail: s.kind === 'pending' ? 'Sent, not confirmed on Robinhood Chain yet.' : 'Not visible on Robinhood Chain yet.' }, now);
    case 'reverted':
      return patch(r, { state: 'failed', detail: 'It failed on Robinhood Chain. Only the network fee was used.' }, now);
    case 'no_withdrawal':
      return patch(r, { state: 'failed', detail: 'This transaction is not a move to Ethereum.' }, now);
    case 'waiting': {
      const readyAt = obs.observedAt + s.etaSeconds * 1000;
      return forward('challenge', { readyAt, etaL1Block: s.etaL1Block.toString(), detail: s.etaSeconds > 0 ? 'Safety waiting period on Ethereum.' : 'The waiting period should be over. Waiting for the network to confirm it.' });
    }
    case 'claimable':
      // A claim already sent stays "claiming" until Ethereum shows it spent, unless it never arrived (dropped).
      if (r.state === 'claiming') return r.claimSentAt !== undefined && now - r.claimSentAt > CLAIM_STALE_MS ? markClaimFailed(patch(r, amounts, now), now) : patch(r, amounts, now);
      return forward('ready', { readyAt: Math.min(r.readyAt ?? now, now), detail: 'Ready to collect on Ethereum.' });
    case 'claimed':
      return forward('claimed', { detail: 'Collected on Ethereum.' });
  }
}

/** A sent claim that Ethereum still does not show as spent after this long is treated as dropped. */
export const CLAIM_STALE_MS = 30 * 60_000;

/** The claim was signed and sent on Ethereum. */
export function markClaimSent(r: BridgeRecord, claimTxHash: Addr, now: number): BridgeRecord {
  if (r.direction !== 'withdraw' || (r.state !== 'ready' && r.state !== 'claiming')) return r;
  return patch(r, { state: 'claiming', claimTxHash: claimTxHash.toLowerCase(), claimSentAt: now, detail: 'Collecting on Ethereum.' }, now);
}

/** The claim transaction is in an Ethereum block (success). */
export function markClaimConfirmed(r: BridgeRecord, now: number): BridgeRecord {
  if (r.direction !== 'withdraw' || r.state !== 'claiming') return r;
  return patch(r, { state: 'claimed', detail: 'Collected on Ethereum.' }, now);
}

/** The claim failed before or on Ethereum: it can be collected again. */
export function markClaimFailed(r: BridgeRecord, now: number): BridgeRecord {
  if (r.direction !== 'withdraw' || r.state !== 'claiming') return r;
  const { claimTxHash: _c, claimSentAt: _t, ...rest } = r;
  return BridgeRecordSchema.parse({ ...rest, state: 'ready', updatedAt: now, detail: 'The claim did not go through. You can collect it again.' });
}

/** Apply observeDeposit to a deposit record. Pure. */
export function applyDepositObservation(r: BridgeRecord, obs: DepositObservation, now: number): BridgeRecord {
  if (r.direction !== 'deposit' || TERMINAL.has(r.state)) return r;
  switch (obs.status) {
    case 'not_found':
    case 'pending':
      return patch(r, { detail: obs.status === 'pending' ? 'Sent on Ethereum, not confirmed yet.' : 'Not visible on Ethereum yet.' }, now);
    case 'reverted':
      return patch(r, { state: 'failed', detail: 'The Ethereum transaction failed. No money was moved.' }, now);
    case 'no_messages':
      return patch(r, { state: 'failed', detail: 'This Ethereum transaction is not a move to Robinhood Chain.' }, now);
    case 'ok':
      break;
  }
  const it = obs.items[0];
  if (!it) return patch(r, {}, now);
  if (it.kind === 'eth') {
    if (it.credited === true) return patch(r, { state: 'arrived', detail: 'Arrived on Robinhood Chain.' }, now);
    if (it.credited === false) return patch(r, { state: 'failed', detail: 'The deposit failed on Robinhood Chain.' }, now);
    return patch(r, { state: 'arriving', detail: 'On its way (usually about 10 minutes).' }, now);
  }
  switch (it.state) {
    case 'redeemed':
      return patch(r, { state: 'arrived', detail: 'Arrived on Robinhood Chain.' }, now);
    case 'not_yet_created':
      return patch(r, { state: 'arriving', detail: 'On its way (usually about 10 minutes).' }, now);
    case 'redeem_needed':
      return patch(r, { state: 'needs_redeem', detail: 'It did not arrive by itself. Finish it on Robinhood Chain in Track.' }, now);
    case 'creation_failed':
      return patch(r, { state: 'failed', detail: 'The deposit could not be created on Robinhood Chain.' }, now);
    case 'expired_or_unknown':
      return patch(r, { state: 'unknown', detail: 'We can\'t find this deposit any more, and found no sign it arrived.' }, now);
  }
}

/** Records the phone should read again now: not final, and (for a waiting withdrawal) close to or past its estimate. */
export function dueForCheck(r: BridgeRecord, now: number, minGapMs = 5 * 60_000): boolean {
  if (TERMINAL.has(r.state)) return false;
  if (r.checkedAt !== undefined && now - r.checkedAt < minGapMs) return false;
  if (r.direction === 'withdraw' && r.state === 'challenge' && r.readyAt !== undefined) return now >= r.readyAt - 60 * 60_000;
  return true;
}

export const claimReady = (rs: readonly BridgeRecord[]) => rs.filter((r) => r.direction === 'withdraw' && r.state === 'ready');
export const isFinal = (r: BridgeRecord) => TERMINAL.has(r.state);

/** "about 3.2 days left" / "any time now". */
export function timeLeftText(r: BridgeRecord, now: number): string {
  if (r.readyAt === undefined) return 'unknown';
  const s = (r.readyAt - now) / 1000;
  return s > 0 ? `${fmtSecs(s)} left` : 'any time now (waiting for the network to confirm it)';
}

export const RECORD_WORD: Record<RecordState, string> = {
  pending: 'SENT',
  challenge: 'WAITING PERIOD',
  ready: 'READY TO COLLECT',
  claiming: 'COLLECTING',
  claimed: 'COLLECTED',
  arriving: 'ON ITS WAY',
  arrived: 'ARRIVED',
  needs_redeem: 'NEEDS ONE MORE STEP',
  failed: 'FAILED',
  unknown: 'UNKNOWN',
};

// ------------------------------------------------------------------------------------------------ persistence

export const BRIDGE_RECORDS_KEY = 'omega.bridge.v1';
export const MAX_RECORDS = 100;
const FORBIDDEN = /(secret|seed|mnemonic|passphrase|password|privateKey|private_key|nullifier)/i;

/** Official-bridge transfers on this phone (public data only: hashes, addresses, amounts, times). */
export class BridgeRecordStore {
  private rs: BridgeRecord[] = [];
  private loaded = false;
  constructor(private readonly kv: KV) {}

  async load(): Promise<BridgeRecord[]> {
    this.rs = [];
    try {
      const raw = await this.kv.getItem(BRIDGE_RECORDS_KEY);
      const arr = raw ? (JSON.parse(raw) as unknown) : [];
      if (Array.isArray(arr)) for (const x of arr) {
        const p = BridgeRecordSchema.safeParse(x);
        if (p.success) this.rs.push(p.data);
      }
    } catch {
      /* corrupted: start empty */
    }
    this.loaded = true;
    return this.list();
  }

  list(): BridgeRecord[] {
    return [...this.rs].sort((a, b) => b.createdAt - a.createdAt);
  }

  async upsert(r: BridgeRecord): Promise<void> {
    if (!this.loaded) await this.load();
    const p = BridgeRecordSchema.parse(r);
    if (FORBIDDEN.test(JSON.stringify(p))) throw new Error('refusing to keep a record with sensitive-looking text');
    const i = this.rs.findIndex((x) => x.id === p.id);
    if (i >= 0) this.rs[i] = p;
    else this.rs.push(p);
    // Keep every transfer that still needs the user; drop the oldest finished ones past the cap.
    const open = this.rs.filter((x) => !isFinal(x));
    const done = this.rs.filter(isFinal).sort((a, b) => b.updatedAt - a.updatedAt);
    this.rs = [...open, ...done.slice(0, Math.max(0, MAX_RECORDS - open.length))];
    await this.kv.setItem(BRIDGE_RECORDS_KEY, JSON.stringify(this.rs));
  }

  async clear(): Promise<void> {
    this.rs = [];
    await this.kv.removeItem(BRIDGE_RECORDS_KEY);
  }
}
