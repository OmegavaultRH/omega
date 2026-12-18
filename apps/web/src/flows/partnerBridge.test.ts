import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '@omega/chain';
import { getAddress } from 'viem';
import { compareRoutes, planAcross, planRelay } from './partnerBridge.ts';
import { kindFor } from './handoff.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`../../../../packages/chain/src/fixtures/partner/${n}`, import.meta.url), 'utf8'));
const DEAD = '0x000000000000000000000000000000000000dEaD' as const;
const NOW = 1797277600_000;
const req = { originChainId: 4663, destinationChainId: 1, asset: 'ETH' as const, amount: 100000000000000000n, depositor: DEAD, recipient: DEAD };

function fetchWith(across: unknown, relay: unknown): FetchLike {
  return async (url) => ({ ok: true, status: 200, json: async () => (url.includes('across') ? across : relay) });
}

describe('bridge route comparison', () => {
  it('shows canonical, Across and Relay side by side with fee, ETA and trust model', async () => {
    const rows = await compareRoutes(req, { challengeSeconds: 549_816, fetchFn: fetchWith(fx('across-suggested-fees-weth-4663-1.json'), fx('relay-quote-eth-4663-1.json')), now: NOW });
    expect(rows.map((r) => [r.id, r.status, r.trustModel])).toEqual([
      ['canonical', 'ok', 'rollup_canonical'],
      ['across', 'ok', 'intent_relayer'],
      ['relay', 'ok', 'intent_relayer'],
    ]);
    expect(rows[0]!.eta).toMatch(/6\.4 days/);
    expect(rows[1]!.fee).toBe(131266725348486n);
    expect(rows[1]!.eta).toMatch(/7 seconds/);
    expect(rows[2]!.eta).toMatch(/4 seconds/);
  });

  it('Omega fast-bridge fee is requested from Relay only when given, and shown inside the total', async () => {
    const bodies: string[] = [];
    const raw = fx('relay-quote-eth-4663-1.json');
    const fee = (req.amount * 10n) / 10_000n;
    raw.fees.app = { currency: raw.fees.gas.currency, amount: fee.toString() };
    const fetchFn: FetchLike = async (url, init) => {
      if (init?.body) bodies.push(init.body);
      return { ok: true, status: 200, json: async () => (url.includes('across') ? fx('across-suggested-fees-weth-4663-1.json') : raw) };
    };
    const rows = await compareRoutes(req, { challengeSeconds: 1, fetchFn, now: NOW, appFee: { recipient: '0x00000000000000000000000000000000000fee02', bps: 10 } });
    expect(JSON.parse(bodies[0]!).appFees).toHaveLength(1);
    expect(JSON.parse(bodies[0]!).appFees[0].fee).toBe('10');
    expect(JSON.parse(bodies[0]!).appFees[0].recipient.toLowerCase()).toBe('0x00000000000000000000000000000000000fee02');
    expect(rows[2]!.omegaFee).toBe(fee);
    expect(rows[2]!.feeText).toMatch(/Includes the Omega fast-bridge fee \(0.10%\)/);
    expect(rows[1]!.omegaFee).toBe(0n);
    expect(rows[0]!.omegaFee).toBe(0n);
    const plain = await compareRoutes(req, { challengeSeconds: 1, fetchFn: fetchWith(fx('across-suggested-fees-weth-4663-1.json'), fx('relay-quote-eth-4663-1.json')), now: NOW });
    expect(plain[2]!.omegaFee).toBe(0n);
    expect(plain[2]!.feeText).toMatch(/Omega fee: none yet/);
  });

  it('marks a route whose API names another contract as refused (alert), not just unavailable', async () => {
    const a = fx('across-suggested-fees-weth-4663-1.json');
    a.spokePoolAddress = '0x00000000000000000000000000000000000000a1';
    const r = fx('relay-quote-eth-4663-1.json');
    r.steps[0].items[0].data.to = '0x00000000000000000000000000000000000000a2';
    const rows = await compareRoutes(req, { challengeSeconds: 1, fetchFn: fetchWith(a, r), now: NOW });
    expect(rows[1]).toMatchObject({ status: 'refused' });
    expect(rows[2]).toMatchObject({ status: 'refused' });
    expect(rows[1]!.reason).toMatch(/not the verified/);
  });

  it('offers no canonical route for tokens; Relay is offered from Ethereum too (pinned there since 2026-12-17)', async () => {
    const rows = await compareRoutes({ ...req, asset: 'WETH' }, { challengeSeconds: 1, fetchFn: fetchWith({}, {}), now: NOW });
    expect(rows[0]!.status).toBe('unavailable');
    const fromL1 = await compareRoutes({ ...req, originChainId: 1, destinationChainId: 4663 }, { challengeSeconds: 1, fetchFn: fetchWith({}, {}), now: NOW });
    expect(fromL1[2]!.reason ?? '').not.toMatch(/Robinhood Chain only/);
  });

  it('plans checked deposits: every security check passes for the built calldata', async () => {
    const rows = await compareRoutes(req, { challengeSeconds: 1, fetchFn: fetchWith(fx('across-suggested-fees-weth-4663-1.json'), fx('relay-quote-eth-4663-1.json')), now: NOW });
    const a = planAcross(rows[1]!.across!, DEAD, undefined, NOW);
    expect(a.map((s) => s.id)).toEqual(['partner_deposit']);
    expect(a[0]!.checks.filter((c) => !c.ok)).toEqual([]);
    expect(a[0]!.material).toMatchObject({ providerId: 'across', destinationChainId: 1, recipient: DEAD.toLowerCase() });
    expect(a[0]!.analysis.decoded?.kind).toBe('bridge');
    expect(kindFor(a[0]!.tx.data, a[0]!.tx.to)).toBe('bridge');
    const r = planRelay(rows[2]!.relay!, DEAD, undefined, NOW + 1000);
    expect(r[0]!.checks.filter((c) => !c.ok)).toEqual([]);
    expect(kindFor(r[0]!.tx.data, r[0]!.tx.to)).toBe('bridge');
    expect(() => planAcross(rows[1]!.across!, '0x00000000000000000000000000000000000000b0', undefined, NOW)).toThrow(/another account/);
  });

  it('Across through the Omega Across contract: quoted on the amount after the Omega fee, fee shown, wrapper call checked', async () => {
    const W = '0x00000000000000000000000000000000000fee03' as const; // synthetic wrapper
    const rows = await compareRoutes(req, { challengeSeconds: 1, fetchFn: fetchWith(fx('across-suggested-fees-weth-4663-1.json'), fx('relay-quote-eth-4663-1.json')), now: NOW, acrossFee: { wrapper: W, bps: 10 }, officialFeeBps: 10 });
    const a = rows[1]!;
    expect(a.omegaFee).toBe(req.amount / 1000n);
    expect(a.across!.inputAmount).toBe(req.amount);
    expect(a.across!.viaOmega).toEqual({ wrapper: getAddress(W), bps: 10 });
    expect(a.feeText).toMatch(/Includes the Omega fee \(0\.10%\)/);
    expect(rows[0]!.omegaFee).toBe(req.amount / 1000n);
    expect(rows[0]!.receive).toBe(req.amount - req.amount / 1000n);
    const steps = planAcross(a.across!, DEAD, undefined, NOW);
    expect(steps[0]!.tx.to).toBe(W);
    expect(steps[0]!.checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('adds an exact approval for ERC-20 input when the allowance is short', async () => {
    const rows = await compareRoutes({ ...req, asset: 'USDG', amount: 10_000_000n }, { challengeSeconds: 1, fetchFn: fetchWith({}, fx('relay-quote-usdg-4663-1.json')), now: NOW });
    const steps = planRelay(rows[2]!.relay!, DEAD, 0n, NOW + 1000);
    expect(steps.map((s) => s.id)).toEqual(['approve', 'partner_deposit']);
    expect(steps.every((s) => s.checks.every((c) => c.ok))).toBe(true);
    expect(planRelay(rows[2]!.relay!, DEAD, 10_000_000n, NOW + 1000).map((s) => s.id)).toEqual(['partner_deposit']);
  });
});

describe('any-token Relay route (swap first): the wallet is handed the rewritten deposit', () => {
  it('planRelay sends the call that requires the order deposit on-chain, not the one Relay returned', async () => {
    const { decodeFunctionData } = await import('viem');
    const { RELAY_PROXY_ABI, RELAY_ROUTER_CLEANUP_ABI, relayQuoteFromResponse } = await import('@omega/chain');
    const ME = '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f' as const;
    const raw = fx('relay-quote-lock-usdc-4663-1.json');
    const r = { originChainId: 4663, destinationChainId: 1, asset: 'ETH' as const, amount: 1_000_000n * 10n ** 18n, depositor: ME, recipient: ME, tokens: { input: { address: '0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94' as const, symbol: 'LOCK', decimals: 18 }, output: { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' as const, symbol: 'USDC', decimals: 6 } } };
    const q = relayQuoteFromResponse(r, raw, NOW);
    const steps = planRelay(q, ME, 0n, NOW + 1000);
    const dep = steps.find((s) => s.id === 'partner_deposit')!;
    expect(dep.checks.filter((c) => !c.ok)).toEqual([]);
    expect(dep.tx.data).toBe(q.deposit.data);
    expect(dep.tx.data).not.toBe(raw.steps.find((s: { id: string }) => s.id === 'deposit').items[0].data.data);
    const calls = decodeFunctionData({ abi: RELAY_PROXY_ABI, data: dep.tx.data }).args[2];
    const f = decodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, data: calls[calls.length - 1]!.callData });
    expect(f.functionName === 'cleanupErc20sViaCall' && f.args[3]).toEqual([91249969n]);
  });
});
