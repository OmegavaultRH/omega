/**
 * Mobile bridge route comparison and canonical tracking summaries. Partner quotes come from the recorded API answers
 * in packages/chain/src/fixtures/partner (synthetic user 0x…dEaD); no network is used.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACROSS_SPOKE_POOLS, RELAY_DEPLOYMENTS, type FetchLike, type PartnerBridgeRequest, type WithdrawalClaimState } from '@omega/chain';
import { JobSchema } from '@omega/domain';
import { FEE_READ_FAILED, mobileOmegaFeeText } from '../src/lib/omegaFee';
import { bestRoute, relayRow, canonicalChallengeSeconds, canonicalRow, compareRoutes, describeDepositItem, describeWithdrawal, destinationsFrom, errRow, fmtSecs, isTxHash, reviewPartnerDeposit, withdrawalPhase } from '../src/lib/bridgeRoutes';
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
    expect(r.tx.to).toBe(ACROSS_SPOKE_POOLS[4663]!.address);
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
