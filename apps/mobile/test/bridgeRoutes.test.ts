/**
 * Mobile bridge route comparison and canonical tracking summaries. Partner quotes come from the recorded API answers
 * in packages/chain/src/fixtures/partner (synthetic user 0x…dEaD); no network is used.
 */
import { readFileSync } from 'node:fs';
import { decodeFunctionData, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACROSS_SPOKE_POOLS, decodeRelayFeeWrapperCall, defaultFeeTable, RELAY_DEPLOYMENTS, RELAY_DEPOSITORY_ABI, relayFeeWrapperAddress, splitRelayAmount, type FeeTable, type FetchLike, type PartnerBridgeRequest, type ResolvedOmegaFee, type WithdrawalClaimState } from '@omega/chain';
import { compareRoutes as sharedCompareRoutes, planAcross, planRelay } from '@omega/security';
import { JobSchema } from '@omega/domain';
import { FEE_READ_FAILED, mobileOmegaFeeText } from '../src/lib/omegaFee';
import { bestRoute, relayRow, canonicalChallengeSeconds, canonicalRow, compareRoutes, describeDepositItem, describeWithdrawal, destinationsFrom, errRow, fmtSecs, isTxHash, partnerFeeOptions, partnerSpender, reviewPartnerDeposit, routesForAccount, withdrawalPhase } from '../src/lib/bridgeRoutes';
import { buildReviewedJob } from '../src/lib/reviewJob';

const fx = (n: string) => JSON.parse(readFileSync(path.resolve(__dirname, `../../../packages/chain/src/fixtures/partner/${n}`), 'utf8')) as unknown;
const DEAD = '0x000000000000000000000000000000000000dEaD' as const;
const NOW_ACROSS = 1797277600_000;
const NOW_RELAY = 1797277760_000;
const ethReq: PartnerBridgeRequest = { originChainId: 4663, destinationChainId: 1, asset: 'ETH', amount: 100000000000000000n, depositor: DEAD, recipient: DEAD };

const fakeFetch = (answers: { across?: unknown; relay?: unknown; status?: number }): FetchLike => async (url) => {
  const body = url.includes('across') ? answers.across : answers.relay;
  return { ok: (answers.status ?? 200) < 400 && body !== undefined, status: body === undefined ? 503 : answers.status ?? 200, json: async () => body ?? { message: 'down' } };
};

describe('route comparison', () => {
  it('quotes canonical, Across and Relay side by side and never throws', async () => {
    const rows = await compareRoutes(ethReq, { now: NOW_RELAY, fetchFn: fakeFetch({ across: fx('across-suggested-fees-weth-4663-1.json'), relay: fx('relay-quote-eth-4663-1.json') }) });
    expect(rows.map((r) => r.id)).toEqual(['canonical', 'across', 'relay']);
    expect(rows.map((r) => r.status)).toEqual(['ok', 'ok', 'ok']);
    expect(rows[0]!.fee).toBeNull();
    expect(rows[0]!.eta).toMatch(/days, then you collect it on Ethereum/);
    expect(rows[1]!.receive).toBe(99868733274651514n);
    expect(rows[2]!.relay?.depository.toLowerCase()).toBe(RELAY_DEPLOYMENTS[4663]!.depository.toLowerCase());
    // Canonical receives the full amount (gas aside), so it is the "best" by amount; the UI also prints the time.
    expect(bestRoute(rows)?.id).toBe('canonical');
  });

  it('a failing provider becomes its own unavailable row', async () => {
    const rows = await compareRoutes(ethReq, { now: NOW_RELAY, fetchFn: fakeFetch({}) });
    expect(rows[0]!.status).toBe('ok');
    expect(rows[1]!.status).toBe('unavailable');
    expect(rows[2]!.status).toBe('unavailable');
    expect(rows[1]!.reason).toMatch(/503/);
  });

  it('Relay is offered from Ethereum too (pinned there 2026-12-17); canonical only covers ETH between 1 and 4663', async () => {
    const rows = await compareRoutes({ ...ethReq, originChainId: 1, destinationChainId: 4663 }, { fetchFn: fakeFetch({}) });
    expect(rows[2]!.reason ?? '').not.toMatch(/Robinhood Chain only/);
    expect(canonicalRow({ ...ethReq, asset: 'USDG' }).status).toBe('unavailable');
    expect(canonicalRow({ ...ethReq, destinationChainId: 8453 }).status).toBe('unavailable');
    expect(canonicalRow({ ...ethReq, originChainId: 1, destinationChainId: 4663 }).eta).toBe('about 10 minutes');
    // 4663 → Ethereum goes through Omega's deployed official-bridge fee contract: never "none" while the rate is unknown.
    expect(canonicalRow(ethReq).omegaFeeText).toBe('Reading the live Omega fee…');
    expect(canonicalRow(ethReq, undefined, null).omegaFeeText).toBe(FEE_READ_FAILED);
    // Ethereum → 4663 goes through Omega's Ethereum fee contract (deployed 2026-12-18): read like 4663.
    expect(canonicalRow({ ...ethReq, originChainId: 1, destinationChainId: 4663 }).omegaFeeText).toBe('Reading the live Omega fee…');
    expect(mobileOmegaFeeText('VAULT_WITHDRAW', 10n ** 18n, (v) => String(v))).toBe('Reading the live Omega fee…');
    expect(mobileOmegaFeeText('PUBLIC_SEND', 10n ** 18n, (v) => String(v), 1)).toBe('None (0.00%)');
  });

  it('target mismatch errors are shown as refused, not unavailable', () => {
    const e = Object.assign(new Error('API named another contract'), { code: 'target_mismatch' });
    expect(errRow('relay', e).status).toBe('refused');
  });

  it('destinations and timing text', () => {
    expect(destinationsFrom(4663).map((d) => d.chainId)).toEqual([1, 8453, 42161, 10, 137, 130, 59144, 480, 57073, 324, 56, 43114, 999, 143]);
    expect(destinationsFrom(1)).toEqual([{ chainId: 4663, name: 'Robinhood Chain' }]);
    expect(canonicalChallengeSeconds()).toBeGreaterThan(5 * 86_400);
    expect(canonicalChallengeSeconds()).toBeLessThan(8 * 86_400);
    expect(fmtSecs(7)).toBe('about 7 seconds');
    expect(fmtSecs(600)).toBe('about 10 minutes');
    expect(isTxHash(`0x${'ab'.repeat(32)}`)).toBe(true);
    expect(isTxHash('0x1234')).toBe(false);
  });
});

describe('partner deposit review (hand-off gate)', () => {
  it('Across: Omega builds the deposit and every check passes for the request', async () => {
    const rows = await compareRoutes(ethReq, { now: NOW_ACROSS, fetchFn: fakeFetch({ across: fx('across-suggested-fees-weth-4663-1.json') }) });
    const r = reviewPartnerDeposit(rows[1]!, DEAD, undefined, NOW_ACROSS);
    expect(r.ok).toBe(true);
    expect(r.tx.to).toBe(ACROSS_SPOKE_POOLS[4663]!.address.toLowerCase());
    expect(r.tx.value).toBe(ethReq.amount);
    expect(r.needsApproval).toBe(false);
    expect(r.checks.length).toBeGreaterThan(8);
    const job = buildReviewedJob({ kind: 'bridge', material: r.material, quote: r.quote, now: NOW_ACROSS });
    expect(job.ok && job.job.state).toBe('review');
    expect(job.ok && JobSchema.safeParse(job.job).success).toBe(true);
    expect(job.ok && job.job.flow).toBe('bridge');
  });

  it('Relay: the API deposit is accepted only with matching order checks', async () => {
    const rows = await compareRoutes(ethReq, { now: NOW_RELAY, fetchFn: fakeFetch({ relay: fx('relay-quote-eth-4663-1.json') }) });
    const r = reviewPartnerDeposit(rows[2]!, DEAD, undefined, NOW_RELAY);
    expect(r.ok).toBe(true);
    expect(r.checks.some((c) => /Order id matches/.test(c.label) && c.ok)).toBe(true);
  });

  it('refuses a quote made for another account or past its expiry', async () => {
    const rows = await compareRoutes(ethReq, { now: NOW_ACROSS, fetchFn: fakeFetch({ across: fx('across-suggested-fees-weth-4663-1.json') }) });
    expect(() => reviewPartnerDeposit(rows[1]!, '0x00000000000000000000000000000000000000b0', undefined, NOW_ACROSS)).toThrow(/another account/);
    expect(() => reviewPartnerDeposit(rows[1]!, DEAD, undefined, NOW_ACROSS + 3_600_000)).toThrow(/expired/);
    expect(() => reviewPartnerDeposit(canonicalRow(ethReq), DEAD, undefined)).toThrow(/no partner quote/);
  });

  it('a Relay deposit aimed at another contract fails a check, which blocks the hand-off', async () => {
    const rows = await compareRoutes(ethReq, { now: NOW_RELAY, fetchFn: fakeFetch({ relay: fx('relay-quote-eth-4663-1.json') }) });
    const q = rows[2]!.relay!;
    const bad = relayRow({ ...q, deposit: { ...q.deposit, to: '0x00000000000000000000000000000000000000c0' } });
    const rb = reviewPartnerDeposit(bad, DEAD, undefined, NOW_RELAY);
    expect(rb.ok).toBe(false);
    expect(rb.checks.find((c) => !c.ok)?.label).toMatch(/pinned Relay depository/);
  });
});

describe('canonical tracking summaries', () => {
  const msg = { position: 1n } as never;
  it('maps every withdrawal state to a phase and an honest label', () => {
    const cases: [WithdrawalClaimState, number, string][] = [
      [{ kind: 'not_found' }, -1, 'NOT FOUND'],
      [{ kind: 'pending' }, 0, 'WAITING TO CONFIRM'],
      [{ kind: 'reverted' }, -1, 'FAILED'],
      [{ kind: 'no_withdrawal' }, -1, 'NOT A MOVE TO ETHEREUM'],
      [{ kind: 'waiting', message: msg, confirmed: null, etaL1Block: 100n, l1Latest: 50n, etaSeconds: 600 }, 2, 'WAITING PERIOD'],
      [{ kind: 'claimable', message: msg, confirmed: {} as never, proof: {} as never, call: {} as never }, 3, 'READY TO COLLECT'],
      [{ kind: 'claimed', message: msg }, 5, 'COLLECTED'],
    ];
    for (const [s, phase, label] of cases) {
      expect(withdrawalPhase(s)).toBe(phase);
      expect(describeWithdrawal(s).label).toBe(label);
    }
    expect(describeWithdrawal(cases[4]![0]).detail).toMatch(/about 10 minutes/);
  });

  it('describes deposits, including a failed auto-redeem', () => {
    const m = {} as never;
    expect(describeDepositItem({ kind: 'eth', message: m, to: DEAD, value: 1n, l2TxHash: '0x', credited: true, l2Block: 5n }).label).toBe('ARRIVED');
    expect(describeDepositItem({ kind: 'eth', message: m, to: DEAD, value: 1n, l2TxHash: '0x', credited: null }).label).toBe('ON ITS WAY');
    const r = describeDepositItem({ kind: 'retryable', message: m, params: {} as never, ticketId: '0x', state: 'redeem_needed', timeout: 1797277600n });
    expect(r.label).toBe('NEEDS ONE MORE STEP');
    expect(r.detail).toMatch(/your wallet to sign before 2026/);
  });
});

// ------------------------------------------------------------------------------------------------ parity with the shared planner
/** A Relay answer re-cut for a smaller deposit (what the Omega Relay contract quotes Relay for). */
function cut(name: string, deposit: bigint) {
  const raw = fx(name) as { details: { currencyIn: { amount: string } }; protocol?: { v2?: { paymentDetails?: { amount: string } } }; steps: { id: string; items: { data: { data: string; value?: string } }[] }[] };
  raw.details.currencyIn.amount = deposit.toString();
  if (raw.protocol?.v2?.paymentDetails) raw.protocol.v2.paymentDetails.amount = deposit.toString();
  for (const st of raw.steps) {
    const t = st.items[0]!.data;
    if (st.id === 'approve') {
      const d = decodeFunctionData({ abi: erc20Abi, data: t.data as Hex });
      t.data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [d.args[0] as `0x${string}`, deposit] });
    } else {
      const d = decodeFunctionData({ abi: RELAY_DEPOSITORY_ABI, data: t.data as Hex });
      if (d.functionName === 'depositNative') t.value = deposit.toString();
      else t.data = encodeFunctionData({ abi: RELAY_DEPOSITORY_ABI, functionName: 'depositErc20', args: [d.args[0], d.args[1], deposit, d.args[3]] as never });
    }
  }
  return raw;
}
const fastFee = (bps: number, source: 'onchain' | 'default' = 'onchain'): ResolvedOmegaFee => {
  const t = defaultFeeTable(4663);
  return { product: 'BRIDGE_FAST', deployed: source === 'onchain', bps, table: { ...t, source, rows: t.rows.map((r) => (r.product.key === 'BRIDGE_FAST' ? { ...r, bps } : r)) } as FeeTable };
};
const usdgReq: PartnerBridgeRequest = { originChainId: 4663, destinationChainId: 1, asset: 'USDG', amount: 10_000_000n, depositor: DEAD, recipient: DEAD };

describe('same transactions as the web app and the extension (shared planner)', () => {
  it('rows carry the shared numbers and quotes; the steps are the shared planAcross / planRelay steps', async () => {
    const fetchFn = fakeFetch({ across: fx('across-suggested-fees-weth-4663-1.json'), relay: fx('relay-quote-eth-4663-1.json') });
    const mine = await compareRoutes(ethReq, { now: NOW_ACROSS, fetchFn, challengeSeconds: 1000 });
    const shared = await sharedCompareRoutes(ethReq, { now: NOW_ACROSS, fetchFn, challengeSeconds: 1000 });
    for (const i of [0, 1, 2]) {
      expect([mine[i]!.id, mine[i]!.status, mine[i]!.receive, mine[i]!.omegaFee]).toEqual([shared[i]!.id, shared[i]!.status, shared[i]!.receive, shared[i]!.omegaFee]);
    }
    expect(mine[1]!.fee).toBe(shared[1]!.fee);
    expect(mine[2]!.fee).toBe(shared[2]!.fee);
    const a = reviewPartnerDeposit(mine[1]!, DEAD, undefined, NOW_ACROSS);
    expect(a.steps.map((x) => x.tx)).toEqual(planAcross(shared[1]!.across!, DEAD, undefined, NOW_ACROSS).map((x) => x.tx));
    const r = reviewPartnerDeposit(mine[2]!, DEAD, undefined, NOW_ACROSS);
    expect(r.steps.map((x) => x.tx)).toEqual(planRelay(shared[2]!.relay!, DEAD, undefined, NOW_ACROSS, shared[2]!.relayOmega).map((x) => x.tx));
    expect(r.tx.to).toBe(RELAY_DEPLOYMENTS[4663]!.depository.toLowerCase());
  });

  it('a token route gets one exact-amount approval step to the spender first, checked like the deposit', async () => {
    const rows = await compareRoutes(usdgReq, { now: NOW_RELAY, fetchFn: fakeFetch({ relay: fx('relay-quote-usdg-4663-1.json') }) });
    const row = rows[2]!;
    expect(row.status).toBe('ok');
    const spender = partnerSpender(row)!;
    const r = reviewPartnerDeposit(row, DEAD, 0n, NOW_RELAY);
    expect(r.steps.map((x) => x.id)).toEqual(['approve', 'partner_deposit']);
    expect(r.needsApproval).toBe(true);
    const ap = decodeFunctionData({ abi: erc20Abi, data: r.steps[0]!.tx.data });
    expect([String(ap.args[0]).toLowerCase(), ap.args[1]]).toEqual([spender.toLowerCase(), row.relay!.inputAmount]);
    expect(r.ok).toBe(true);
    // Allowance already covers it: no approval step.
    expect(reviewPartnerDeposit(row, DEAD, row.relay!.inputAmount, NOW_RELAY).steps.map((x) => x.id)).toEqual(['partner_deposit']);
  });

  it('Omega fee options are derived like the extension; a failed or default-table read adds none', () => {
    expect(partnerFeeOptions(4663, { across: null, official: null, fast: null })).toEqual({});
    expect(partnerFeeOptions(4663, { fast: fastFee(10, 'default') })).toEqual({});
    expect(partnerFeeOptions(4663, { fast: fastFee(0) })).toEqual({});
    const w = relayFeeWrapperAddress(4663);
    expect(w).toBeDefined();
    expect(partnerFeeOptions(4663, { fast: fastFee(10) })).toEqual({ relayFee: { wrapper: w, bps: 10 } });
  });

  it('with the Omega Relay contract and a live BRIDGE_FAST rate, Relay deposits through that contract with the fee on top', async () => {
    const gross = 10n ** 17n;
    const s = splitRelayAmount(gross, 10);
    const fetchFn: FetchLike = async (url) => ({ ok: true, status: 200, json: async () => (url.includes('across') ? {} : cut('relay-quote-eth-4663-1.json', s.deposit)) });
    const rows = await compareRoutes({ ...ethReq, amount: gross }, { now: NOW_RELAY, fetchFn, omega: { fast: fastFee(10) } });
    const row = rows[2]!;
    const w = relayFeeWrapperAddress(4663)!;
    expect(row.status).toBe('ok');
    expect(row.relayOmega).toMatchObject({ wrapper: w, bps: 10, gross, deposit: s.deposit, fee: s.fee });
    expect(row.omegaFee).toBe(s.fee);
    expect(row.omegaFeeText).toBe('0.10%, included in the fee above');
    const r = reviewPartnerDeposit(row, DEAD, undefined, NOW_RELAY + 1000);
    expect(r.tx.to).toBe(w.toLowerCase());
    expect(r.tx.value).toBe(s.deposit + s.fee);
    expect(r.ok).toBe(true);
    expect(decodeRelayFeeWrapperCall(r.tx.data)).toMatchObject({ depositAmount: s.deposit, orderId: row.relay!.orderId });
  });

  it('USDG through the Omega Relay contract: the approval goes to the contract for deposit + fee', async () => {
    const s = splitRelayAmount(usdgReq.amount, 10);
    const fetchFn: FetchLike = async (url) => ({ ok: true, status: 200, json: async () => (url.includes('across') ? {} : cut('relay-quote-usdg-4663-1.json', s.deposit)) });
    const rows = await compareRoutes(usdgReq, { now: NOW_RELAY, fetchFn, omega: { fast: fastFee(10) } });
    const row = rows[2]!;
    const w = relayFeeWrapperAddress(4663)!;
    expect(partnerSpender(row)?.toLowerCase()).toBe(w.toLowerCase());
    const r = reviewPartnerDeposit(row, DEAD, 0n, NOW_RELAY + 1000);
    expect(r.steps.map((x) => x.id)).toEqual(['approve', 'partner_deposit']);
    const ap = decodeFunctionData({ abi: erc20Abi, data: r.steps[0]!.tx.data });
    expect([String(ap.args[0]).toLowerCase(), ap.args[1]]).toEqual([w.toLowerCase(), s.deposit + s.fee]);
    expect(r.ok).toBe(true);
  });

  it('no Relay route for a smart-contract account (EIP-7702 delegated accounts still get it)', async () => {
    const rows = await compareRoutes(ethReq, { now: NOW_RELAY, fetchFn: fakeFetch({}) });
    expect(routesForAccount(rows, '0x6080').map((x) => x.id)).toEqual(['canonical', 'across']);
    expect(routesForAccount(rows, `0xef0100${'11'.repeat(20)}`).map((x) => x.id)).toEqual(['canonical', 'across', 'relay']);
    expect(routesForAccount(rows, '0x').length).toBe(3);
    expect(routesForAccount(rows, undefined).length).toBe(3);
  });
});
