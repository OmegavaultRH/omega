/**
 * Official (canonical) bridge on the phone: the plans equal the shared builders and the browser extension's own
 * choice of call (apps/extension/src/ui/screens/Flows.tsx Bridge / DepositEthForm), the transfer record follows a
 * withdrawal pending → challenge → ready → claiming → claimed (and a deposit to arrived), the claim is the one
 * observeWithdrawalClaim built from a checked Outbox proof, and the records survive a restart.
 * Synthetic addresses and hashes only.
 */
import { describe, expect, it } from 'vitest';
import { concat, decodeFunctionData, encodeEventTopics, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, getAddress, keccak256, type Hex } from 'viem';
import {
  ARBSYS_ABI,
  ARBSYS_ADDRESS,
  ARBSYS_EVENTS_ABI,
  ARBSYS_PRECOMPILE,
  buildCanonicalWithdrawEthViaOmega,
  buildDepositEth,
  buildL1DepositEthViaOmega,
  buildOutboxExecute,
  canonicalBridgeDeployment,
  defaultFeeTable,
  feeDeadline,
  feeWrapperDeployment,
  INBOX_ABI,
  NODE_INTERFACE,
  NODE_INTERFACE_ABI,
  observeWithdrawalClaim,
  OMEGA_CANONICAL_WITHDRAW_FEE_WRAPPER_ABI,
  OMEGA_L1_BRIDGE_FEE_WRAPPER_ABI,
  omegaFeeLine,
  outboxItemHash,
  type DepositObservation,
  type L2ToL1Message,
  type ReadClient,
  type ResolvedOmegaFee,
  type WithdrawalClaimObservation,
} from '@omega/chain';
import { createJob, materialDigest, transition } from '@omega/domain';
import { analyzeTransaction } from '@omega/security';
import { MemoryKV } from '../src/lib/kv';
import { FEE_READ_FAILED } from '../src/lib/omegaFee';
import {
  applyDepositObservation,
  applyWithdrawalObservation,
  BRIDGE_RECORDS_KEY,
  BridgeRecordStore,
  challengeSeconds,
  CLAIM_STALE_MS,
  claimReady,
  depositNeedsGas,
  dueForCheck,
  markClaimConfirmed,
  markClaimFailed,
  markClaimSent,
  MAX_RECORDS,
  newBridgeRecord,
  planOfficialDeposit,
  planOfficialWithdraw,
  timeLeftText,
  type BridgeRecord,
} from '../src/lib/officialBridge';

const ACCOUNT = getAddress('0x00000000000000000000000000000000000a11ce');
const NOW = 1_800_000_000_000;
const ETH = 10n ** 18n;
const D = canonicalBridgeDeployment(4663)!;
const L2_WRAPPER = feeWrapperDeployment(4663).canonicalWithdrawWrapper!;
const L1_WRAPPER = feeWrapperDeployment(1).l1BridgeWrapper!;
const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const fee = (chainId: number, bps: number, deployed = true): ResolvedOmegaFee => ({ product: 'BRIDGE_OFFICIAL', deployed, bps, ...(deployed ? { charger: chainId === 1 ? L1_WRAPPER : L2_WRAPPER } : {}), table: defaultFeeTable(chainId, NOW) });
const GAS = { maxSubmissionCost: 120_000_000_000_000n, gasLimit: 100_000n, maxFeePerGas: 60_000_000n };
const screen = (c: { chainId: number; to: `0x${string}`; data: Hex; value: bigint }) => analyzeTransaction({ from: ACCOUNT, to: c.to, data: c.data, value: c.value }, { chainId: c.chainId, walletChainId: c.chainId, addressBook: [], now: NOW });

/** The extension's choice of withdrawal call, verbatim (Flows.tsx Bridge.prepare). */
function extensionWithdraw(raw: bigint, f: ResolvedOmegaFee) {
  const line = omegaFeeLine({ product: 'BRIDGE_OFFICIAL', amount: raw, bps: f.bps, deployed: f.deployed });
  const via = line.charged && f.charger ? buildCanonicalWithdrawEthViaOmega(4663, f.charger, { l1Recipient: ACCOUNT, amount: raw, maxFeeBps: f.bps, deadline: feeDeadline(NOW) }) : null;
  const data = (via ? via.data : encodeFunctionData({ abi: ARBSYS_ABI, functionName: 'withdrawEth', args: [ACCOUNT] })) as Hex;
  return { to: via ? getAddress(via.to) : getAddress(ARBSYS_ADDRESS), data, value: raw };
}
/** The extension's choice of deposit call, verbatim (Flows.tsx DepositEthForm.prepare). */
function extensionDeposit(raw: bigint, f: ResolvedOmegaFee) {
  const line = omegaFeeLine({ product: 'BRIDGE_OFFICIAL', amount: raw, bps: f.bps, deployed: f.deployed });
  const via = line.charged && f.charger ? buildL1DepositEthViaOmega(f.charger, { l2Recipient: ACCOUNT, amount: raw, gas: GAS, maxFeeBps: f.bps, deadline: feeDeadline(NOW) }) : null;
  return via ? { chainId: D.l1ChainId, to: via.to, data: via.data, value: via.value } : buildDepositEth(4663, raw);
}

describe('withdraw to Ethereum (Robinhood Chain side)', () => {
  it('the Omega official-bridge contract is deployed on Robinhood Chain and on Ethereum', () => {
    expect(L2_WRAPPER).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(L1_WRAPPER).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it('charged: withdrawEth on the Omega contract, the same call the extension builds, fee shown first', () => {
    const p = planOfficialWithdraw({ account: ACCOUNT, amount: ETH, fee: fee(4663, 10), now: NOW });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const ext = extensionWithdraw(ETH, fee(4663, 10));
    expect({ to: getAddress(p.call.to), data: p.call.data, value: p.call.value }).toEqual(ext);
    const shared = buildCanonicalWithdrawEthViaOmega(4663, L2_WRAPPER, { l1Recipient: ACCOUNT, amount: ETH, maxFeeBps: 10, deadline: feeDeadline(NOW) });
    expect(p.call).toEqual({ chainId: 4663, to: shared.to, data: shared.data, value: shared.value });
    const dec = decodeFunctionData({ abi: OMEGA_CANONICAL_WITHDRAW_FEE_WRAPPER_ABI, data: p.call.data });
    expect(dec.functionName).toBe('withdrawEth');
    expect(dec.args).toEqual([ACCOUNT, 10, BigInt(Math.floor(NOW / 1000) + 20 * 60)]);
    expect(p.viaOmega).toBe(true);
    expect(p.fee).toMatchObject({ charged: true, bps: 10, fee: ETH / 1000n });
    expect(p.receive).toBe(ETH - ETH / 1000n);
    expect(p.bridgeGas).toBe(0n);
    expect(p.material).toEqual({ chainId: 4663, destinationChainId: 1, from: ACCOUNT.toLowerCase(), to: L2_WRAPPER.toLowerCase(), recipient: ACCOUNT.toLowerCase(), assetId: '4663:native', amountRaw: ETH.toString(), valueRaw: ETH.toString(), calldataHash: keccak256(p.call.data), providerId: 'canonical' });
    expect(screen(p.call).verdict).not.toBe('high_risk');
  });

  it('rate 0 (or not deployed): ArbSys.withdrawEth directly, again the extension call', () => {
    for (const f of [fee(4663, 0), fee(4663, 10, false)]) {
      const p = planOfficialWithdraw({ account: ACCOUNT, amount: 5n * ETH, fee: f, now: NOW });
      expect(p.ok).toBe(true);
      if (!p.ok) continue;
      expect(getAddress(p.call.to)).toBe(getAddress(ARBSYS_PRECOMPILE));
      expect({ to: getAddress(p.call.to), data: p.call.data, value: p.call.value }).toEqual(extensionWithdraw(5n * ETH, f));
      expect(decodeFunctionData({ abi: ARBSYS_ABI, data: p.call.data }).args).toEqual([ACCOUNT]);
      expect(p.receive).toBe(5n * ETH);
      expect(p.viaOmega).toBe(false);
    }
  });

  it('a failed fee read builds nothing (no guessed rate); zero amounts are refused', () => {
    expect(planOfficialWithdraw({ account: ACCOUNT, amount: ETH, fee: null, now: NOW })).toEqual({ ok: false, message: FEE_READ_FAILED });
    expect(planOfficialWithdraw({ account: ACCOUNT, amount: 0n, fee: fee(4663, 10), now: NOW }).ok).toBe(false);
    expect(planOfficialWithdraw({ account: ACCOUNT, amount: ETH, fee: fee(4663, 10), now: NOW, l2ChainId: 999 }).ok).toBe(false);
  });

  it('the waiting period comes from the verified Rollup.confirmPeriodBlocks (about 6.4 days)', () => {
    expect(challengeSeconds()).toBe(45_818 * 12);
  });
});

describe('deposit from Ethereum', () => {
  it('charged: depositEth on the Omega Ethereum contract with retryable gas, the extension call', () => {
    const f = fee(1, 10);
    expect(depositNeedsGas(f)).toBe(true);
    expect(planOfficialDeposit({ account: ACCOUNT, amount: ETH, fee: f, gas: null, hasCode: false, now: NOW }).ok).toBe(false);
    const p = planOfficialDeposit({ account: ACCOUNT, amount: ETH, fee: f, gas: GAS, hasCode: false, now: NOW });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.call).toEqual(extensionDeposit(ETH, f));
    const dec = decodeFunctionData({ abi: OMEGA_L1_BRIDGE_FEE_WRAPPER_ABI, data: p.call.data });
    expect(dec.functionName).toBe('depositEth');
    expect(dec.args).toEqual([ACCOUNT, ETH, GAS, 10, feeDeadline(NOW)]);
    expect(p.call.chainId).toBe(1);
    expect(p.bridgeGas).toBe(GAS.maxSubmissionCost + GAS.gasLimit * GAS.maxFeePerGas);
    expect(p.call.value).toBe(ETH + p.bridgeGas);
    expect(p.receive).toBe(ETH - ETH / 1000n);
    expect(p.material).toMatchObject({ chainId: 1, destinationChainId: 4663, assetId: '1:native', valueRaw: p.call.value.toString() });
    expect(screen(p.call).verdict).not.toBe('high_risk');
  });

  it('rate 0: Inbox.depositEth, the extension call', () => {
    const f = fee(1, 0);
    expect(depositNeedsGas(f)).toBe(false);
    const p = planOfficialDeposit({ account: ACCOUNT, amount: ETH, fee: f, gas: null, hasCode: false, now: NOW });
    expect(p.ok && p.call).toEqual(extensionDeposit(ETH, f));
    expect(p.ok && p.call.to).toBe(getAddress(D.l1.inbox));
    expect(p.ok && decodeFunctionData({ abi: INBOX_ABI, data: p.call.data }).functionName).toBe('depositEth');
  });

  it('refuses an account with code on Ethereum and a failed fee read', () => {
    expect(planOfficialDeposit({ account: ACCOUNT, amount: ETH, fee: fee(1, 10), gas: GAS, hasCode: true, now: NOW })).toMatchObject({ ok: false, message: expect.stringMatching(/smart account/) });
    expect(planOfficialDeposit({ account: ACCOUNT, amount: ETH, fee: null, gas: null, hasCode: false, now: NOW })).toEqual({ ok: false, message: FEE_READ_FAILED });
  });
});

describe('a bridge job in Activity uses the bridge lifecycle (src/wallet/tx.ts)', () => {
  it('SOURCE_SUBMITTED → SOURCE_FINALIZED works for the withdrawal; SUBMITTED does not', () => {
    const p = planOfficialWithdraw({ account: ACCOUNT, amount: ETH, fee: fee(4663, 10), now: NOW });
    if (!p.ok) throw new Error(p.message);
    let job = createJob({ id: 'bridge-1', idempotencyKey: 'idem-bridge-0123456789', kind: 'bridge', material: p.material, now: NOW });
    expect(job.flow).toBe('bridge');
    for (const ev of [{ type: 'START_VALIDATION' }, { type: 'SIMULATED', block: 1n }, { type: 'OPEN_REVIEW' }, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(job.material) }] as const) {
      const r = transition(job, ev, NOW);
      if (!r.ok) throw new Error(r.message);
      job = r.job;
    }
    expect(transition(job, { type: 'SUBMITTED', txHash: H(1) }, NOW).ok).toBe(false);
    const sent = transition(job, { type: 'SOURCE_SUBMITTED', txHash: H(1) }, NOW);
    expect(sent.ok && sent.job.sourceTxHash).toBe(H(1));
    const fin = sent.ok ? transition(sent.job, { type: 'SOURCE_FINALIZED', block: 5n }, NOW) : sent;
    expect(fin.ok && fin.job.state).toBe('source_finalized');
  });
});

// ------------------------------------------------------------------------------------------------ claim fixture
// A withdrawal message (the L2ToL1Tx ArbSys emits) and a 4-leaf send tree with it at position 2.
const MSG: L2ToL1Message = { caller: L2_WRAPPER, destination: ACCOUNT, hash: 0n, position: 2n, arbBlockNum: 140_000_000n, ethBlockNum: 26_000_000n, timestamp: 1_799_000_000n, callvalue: ETH - ETH / 1000n, data: '0x' };
MSG.hash = BigInt(outboxItemHash(MSG));
function tree() {
  const x0 = keccak256('0x01');
  const x1 = keccak256('0x02');
  const x3 = keccak256('0x04');
  const leaf2 = keccak256(outboxItemHash(MSG));
  const n0 = keccak256(concat([x0, x1]));
  const n1 = keccak256(concat([leaf2, x3]));
  return { root: keccak256(concat([n0, n1])), proof: [x3, n0] as Hex[] };
}
function l2ToL1Log(m: L2ToL1Message) {
  const topics = encodeEventTopics({ abi: ARBSYS_EVENTS_ABI, eventName: 'L2ToL1Tx', args: { destination: m.destination, hash: m.hash, position: m.position } }) as Hex[];
  const data = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }], [m.caller, m.arbBlockNum, m.ethBlockNum, m.timestamp, m.callvalue, m.data]);
  return { address: ARBSYS_PRECOMPILE, topics, data };
}
/** Read clients that answer like the two chains at one moment: `sendCount` confirmed leaves, Outbox.isSpent = spent. */
function chains(o: { sendCount: bigint; spent?: boolean; receipt?: 'success' | 'reverted' | 'none' }) {
  const t = tree();
  const l2BlockHash = H(0xb10c);
  const l2 = {
    provider: 'l2.test',
    chain: { id: 4663 },
    client: {
      getTransactionReceipt: async () => (o.receipt === 'none' ? Promise.reject(new Error('not found')) : { status: o.receipt ?? 'success', blockNumber: MSG.arbBlockNum, logs: [l2ToL1Log(MSG)] }),
      getTransaction: async () => ({ hash: H(0xfeed) }),
      getBlock: async () => ({ timestamp: MSG.timestamp }),
      request: async () => ({ number: '0x8583b00', sendCount: `0x${o.sendCount.toString(16)}` }),
      call: async (a: { to: string; data: Hex }) => {
        expect(a.to).toBe(NODE_INTERFACE);
        expect(decodeFunctionData({ abi: NODE_INTERFACE_ABI, data: a.data }).args).toEqual([o.sendCount, 2n]);
        return { data: encodeFunctionResult({ abi: NODE_INTERFACE_ABI, functionName: 'constructOutboxProof', result: [outboxItemHash(MSG), t.root, t.proof] }) };
      },
    },
  } as unknown as ReadClient;
  const l1 = {
    provider: 'l1.test',
    chain: { id: 1 },
    client: {
      getBlockNumber: async () => 26_010_000n,
      getLogs: async () => [{ args: { outputRoot: t.root, l2BlockHash }, blockNumber: 26_009_000n }],
      readContract: async (a: { functionName: string }) => (a.functionName === 'isSpent' ? !!o.spent : a.functionName === 'roots' ? l2BlockHash : Promise.reject(new Error(a.functionName))),
    },
  } as unknown as ReadClient;
  return { l1, l2, t };
}
const observe = async (o: Parameters<typeof chains>[0], at: number) => {
  const { l1, l2 } = chains(o);
  return observeWithdrawalClaim(l1, l2, 4663, H(0xfeed), at);
};

describe('withdrawal record: pending → challenge → ready → claiming → claimed', () => {
  const start = () => newBridgeRecord({ direction: 'withdraw', sourceTxHash: H(0xfeed), account: ACCOUNT, amount: ETH, receive: ETH - ETH / 1000n, viaOmega: true, now: NOW });

  it('starts pending with an estimate one waiting period away', () => {
    const r = start();
    expect(r).toMatchObject({ state: 'pending', direction: 'withdraw', amountWei: ETH.toString(), netWei: (ETH - ETH / 1000n).toString(), feeWei: (ETH / 1000n).toString(), viaOmega: true, readyAt: NOW + challengeSeconds() * 1000 });
    expect(timeLeftText(r, NOW)).toBe('about 6.4 days left');
  });

  it('walks the whole way with reads of both chains, and the claim is the one built from the checked proof', async () => {
    let r = start();
    // Not yet on Robinhood Chain.
    r = applyWithdrawalObservation(r, await observe({ sendCount: 0n, receipt: 'none' }, NOW + 1_000), NOW + 1_000);
    expect(r.state).toBe('pending');
    // In a block, the leaf is not covered by the confirmed send count yet: waiting period, estimate from Ethereum blocks.
    const waiting = await observe({ sendCount: 2n }, NOW + 60_000);
    r = applyWithdrawalObservation(r, waiting, NOW + 60_000);
    expect(r.state).toBe('challenge');
    const s0 = waiting.states[0]!;
    expect(s0.kind).toBe('waiting');
    if (s0.kind === 'waiting') expect(r.readyAt).toBe(NOW + 60_000 + s0.etaSeconds * 1000);
    expect(r.etaL1Block).toBe((26_000_000n + 45_818n).toString());
    expect(claimReady([r])).toEqual([]);
    // Confirmed: the claim is ready.
    const ready = await observe({ sendCount: 4n }, NOW + 7 * 86_400_000);
    r = applyWithdrawalObservation(r, ready, NOW + 7 * 86_400_000);
    expect(r.state).toBe('ready');
    expect(claimReady([r])).toEqual([r]);
    const st = ready.states[0]!;
    expect(st.kind).toBe('claimable');
    if (st.kind !== 'claimable') return;
    expect(st.call).toEqual(buildOutboxExecute(4663, MSG, tree().proof));
    expect(st.call).toMatchObject({ chainId: 1, to: D.l1.outbox, value: 0n });
    expect(screen(st.call).verdict).not.toBe('high_risk');
    // A stale read (an RPC behind) never moves it back.
    expect(applyWithdrawalObservation(r, waiting, NOW + 7 * 86_400_000 + 1).state).toBe('ready');
    // The phone signs the claim on Ethereum.
    const t1 = NOW + 7 * 86_400_000 + 10_000;
    r = markClaimSent(r, H(0xc1a1), t1);
    expect(r).toMatchObject({ state: 'claiming', claimTxHash: H(0xc1a1), claimSentAt: t1 });
    expect(applyWithdrawalObservation(r, ready, t1 + 60_000).state).toBe('claiming');
    r = markClaimConfirmed(r, t1 + 24_000);
    expect(r.state).toBe('claimed');
    // Final: nothing moves it, and it is never due for a check again.
    expect(applyWithdrawalObservation(r, ready, t1 + 90_000)).toBe(r);
    expect(dueForCheck(r, t1 + 86_400_000)).toBe(false);
  });

  it('claimed elsewhere (anyone may claim): Outbox.isSpent ends it', async () => {
    const r = applyWithdrawalObservation(start(), await observe({ sendCount: 4n, spent: true }, NOW + 1), NOW + 1);
    expect(r.state).toBe('claimed');
  });

  it('a claim that reverted or never arrived goes back to ready', async () => {
    const ready = applyWithdrawalObservation(start(), await observe({ sendCount: 4n }, NOW + 1), NOW + 1);
    expect(markClaimFailed(markClaimSent(ready, H(9), NOW + 2), NOW + 3)).toMatchObject({ state: 'ready' });
    expect(markClaimFailed(markClaimSent(ready, H(9), NOW + 2), NOW + 3).claimTxHash).toBeUndefined();
    const sent = markClaimSent(ready, H(9), NOW + 2);
    const later = NOW + 2 + CLAIM_STALE_MS + 1;
    expect(applyWithdrawalObservation(sent, await observe({ sendCount: 4n }, later), later).state).toBe('ready');
  });

  it('a reverted withdrawal is failed; only a ready record can start a claim', async () => {
    expect(applyWithdrawalObservation(start(), await observe({ sendCount: 0n, receipt: 'reverted' }, NOW + 1), NOW + 1).state).toBe('failed');
    expect(markClaimSent(start(), H(9), NOW)).toEqual(start());
  });

  it('checks are spaced out and wait for the estimate during the waiting period', () => {
    const r = { ...start(), state: 'challenge' as const, checkedAt: NOW };
    expect(dueForCheck(r, NOW + 60_000)).toBe(false);
    expect(dueForCheck(r, NOW + 6 * 86_400_000)).toBe(false);
    expect(dueForCheck(r, (r.readyAt ?? 0) - 30 * 60_000)).toBe(true);
    expect(dueForCheck({ ...start(), state: 'pending' }, NOW)).toBe(true);
  });
});

describe('deposit record: pending → arriving → arrived (or needs one more step)', () => {
  const start = () => newBridgeRecord({ direction: 'deposit', sourceTxHash: H(0xd0), account: ACCOUNT, amount: ETH, receive: ETH - ETH / 1000n, viaOmega: true, now: NOW });
  const obs = (o: Partial<DepositObservation>): DepositObservation => ({ l1TxHash: H(0xd0), status: 'ok', items: [], observedAt: NOW, providers: { l1: 'l1', l2: 'l2' }, ...o });
  const retry = (state: string) => ({ kind: 'retryable', state, ticketId: H(0x71c) }) as unknown as DepositObservation['items'][number];

  it('follows the retryable the Omega Ethereum contract creates', () => {
    let r = start();
    expect(r.readyAt).toBeUndefined();
    r = applyDepositObservation(r, obs({ status: 'pending' }), NOW + 1);
    expect(r.state).toBe('pending');
    r = applyDepositObservation(r, obs({ items: [retry('not_yet_created')] }), NOW + 2);
    expect(r.state).toBe('arriving');
    r = applyDepositObservation(r, obs({ items: [retry('redeemed')] }), NOW + 3);
    expect(r.state).toBe('arrived');
    expect(applyDepositObservation(r, obs({ items: [retry('redeem_needed')] }), NOW + 4)).toBe(r);
  });

  it('a plain Inbox deposit; failures and a ticket that needs a manual redeem', () => {
    const eth = (credited: boolean | null) => ({ kind: 'eth', credited }) as unknown as DepositObservation['items'][number];
    expect(applyDepositObservation(start(), obs({ items: [eth(true)] }), NOW).state).toBe('arrived');
    expect(applyDepositObservation(start(), obs({ items: [eth(null)] }), NOW).state).toBe('arriving');
    expect(applyDepositObservation(start(), obs({ status: 'reverted' }), NOW).state).toBe('failed');
    expect(applyDepositObservation(start(), obs({ items: [retry('redeem_needed')] }), NOW).state).toBe('needs_redeem');
    expect(applyDepositObservation(start(), obs({ items: [retry('expired_or_unknown')] }), NOW).state).toBe('unknown');
  });
});

describe('records on the phone survive a restart', () => {
  const rec = (i: number, state: BridgeRecord['state'] = 'claimed'): BridgeRecord => ({ ...newBridgeRecord({ direction: 'withdraw', sourceTxHash: H(0x1000 + i), account: ACCOUNT, amount: ETH, viaOmega: false, now: NOW + i }), state });

  it('kept under its own key, re-validated on load, invalid entries dropped', async () => {
    const kv = new MemoryKV();
    const s1 = new BridgeRecordStore(kv);
    await s1.load();
    await s1.upsert(rec(1, 'challenge'));
    await s1.upsert(rec(2, 'ready'));
    const list = await new BridgeRecordStore(kv).load();
    expect(list.map((r) => r.state)).toEqual(['ready', 'challenge']);
    await kv.setItem(BRIDGE_RECORDS_KEY, JSON.stringify([rec(3), { ...rec(4), privateKey: '00' }, { id: 'x' }]));
    expect((await new BridgeRecordStore(kv).load()).map((r) => r.id)).toEqual([rec(3).id]);
    await kv.setItem(BRIDGE_RECORDS_KEY, '{oops');
    expect(await new BridgeRecordStore(kv).load()).toEqual([]);
  });

  it('never drops a transfer that still needs the user when the list is full', async () => {
    const s = new BridgeRecordStore(new MemoryKV());
    await s.upsert(rec(0, 'challenge'));
    for (let i = 1; i <= MAX_RECORDS + 5; i++) await s.upsert(rec(i));
    const list = s.list();
    expect(list).toHaveLength(MAX_RECORDS);
    expect(list.some((r) => r.state === 'challenge')).toBe(true);
  });

  it('refuses extra fields and sensitive-looking text', async () => {
    const s = new BridgeRecordStore(new MemoryKV());
    await expect(s.upsert({ ...rec(1), seed: 'x' } as unknown as BridgeRecord)).rejects.toThrow();
    await expect(s.upsert({ ...rec(1), detail: 'my seed phrase' })).rejects.toThrow(/sensitive/);
  });
});

// Typed use of the observation type (keeps the fixture honest if the shared shape changes).
export type _Obs = WithdrawalClaimObservation;
