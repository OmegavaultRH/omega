import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, parseAbi, type Hex } from 'viem';
import { materialDigest, type Material } from '@omega/domain';
import { checkRecipientSync, planSend } from './send.ts';
import { TOKENS_4663 } from './tokens.ts';
import { unwrapStep, wethReceived } from './anyToken.ts';
import { createJobStore } from '../jobs/jobStore.ts';
import { openReview, refreshReview } from './execute.ts';
import type { KV } from '../lib/persist.ts';

const [ETH, , USDG] = TOKENS_4663;
const ME = '0x1111111111111111111111111111111111111111' as const;
const FRIEND = '0x8badf00d5eed00000000000000000000e2e0f00d' as const;
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as const;

describe('plain send', () => {
  it('ETH: a value transfer to the address, nothing else', () => {
    const p = planSend(4663, ME, ETH!, FRIEND, 10n ** 14n, 1_000);
    expect(p.consistent).toBe(true);
    expect(p.tx).toMatchObject({ to: FRIEND, value: 10n ** 14n, data: '0x' });
    expect(p.material).toMatchObject({ from: ME, recipient: FRIEND, amountRaw: '100000000000000', valueRaw: '100000000000000' });
    expect(p.analysis.findings.some((f) => f.category === 'unexpected_recipient')).toBe(false);
  });

  it('ERC-20: transfer(to, amount) on the token, no ETH; the read-back matches', () => {
    const p = planSend(4663, ME, USDG!, FRIEND, 10_000n, 1_000);
    expect(p.consistent).toBe(true);
    expect(p.tx.to).toBe(String(USDG!.address));
    expect(p.tx.value).toBe(0n);
    const d = decodeFunctionData({ abi: parseAbi(['function transfer(address,uint256)']), data: p.tx.data });
    expect(String(d.args[0]).toLowerCase()).toBe(FRIEND);
    expect(d.args[1]).toBe(10_000n);
    expect(p.checks.map((c) => c.label)).toEqual(['Calls the token you picked', 'Pays the address you entered', 'Amount matches', 'Sends no ETH']);
  });

  it('recipient checks: invalid, zero, token contract, own address, look-alike of a known contract', () => {
    expect(checkRecipientSync('', ME).level).toBe('empty');
    expect(checkRecipientSync('0x123', ME).level).toBe('invalid');
    expect(checkRecipientSync('0x0000000000000000000000000000000000000000', ME).level).toBe('block');
    expect(checkRecipientSync(String(USDG!.address), ME, USDG).level).toBe('block');
    expect(checkRecipientSync(String(USDG!.address), ME, ETH).level).toBe('block');
    expect(checkRecipientSync(ME, ME).level).toBe('warn');
    // Same first and last characters as Uniswap SwapRouter02 (0xcaf6…5cb2): a poisoning look-alike.
    const look = checkRecipientSync('0xcaf6e1d0bad0000000000000000000000c0e5cb2', ME);
    expect(look.level).toBe('warn');
    expect(look.text).toMatch(/Looks like/);
    expect(checkRecipientSync(FRIEND, ME)).toMatchObject({ level: 'ok', address: FRIEND });
  });
});

describe('ETH out through the Omega swap contract: unwrap exactly what arrived', () => {
  const transfer = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const topic = (a: string) => `0x${a.slice(2).padStart(64, '0')}`;
  const amt = (n: bigint) => encodeAbiParameters([{ type: 'uint256' }], [n]);
  it('counts only WETH Transfer events to this account', () => {
    const logs = [
      { address: WETH, topics: [transfer, topic('0x00000000000000000000000000000000000000aa'), topic(ME)], data: amt(700n) },
      { address: WETH, topics: [transfer, topic(ME), topic('0x00000000000000000000000000000000000000bb')], data: amt(5n) },
      { address: String(USDG!.address), topics: [transfer, topic('0x00000000000000000000000000000000000000aa'), topic(ME)], data: amt(9n) },
    ];
    expect(wethReceived(logs, WETH, ME)).toBe(700n);
  });
  it('builds WETH.withdraw(amount), cross-checked; refuses 0', () => {
    const st = unwrapStep(4663, ME, 700n, 1_000);
    expect(st.tx).toMatchObject({ to: WETH, value: 0n });
    expect(st.checks.every((c) => c.ok)).toBe(true);
    expect(decodeFunctionData({ abi: parseAbi(['function withdraw(uint256)']), data: st.tx.data as Hex }).args[0]).toBe(700n);
    expect(() => unwrapStep(4663, ME, 0n, 1_000)).toThrow(/Nothing to unwrap/);
  });
});

describe('silent re-quote of an open review', () => {
  const kv = (): KV => {
    const m = new Map<string, string>();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
  };
  const mat = (h: string): Material => ({ chainId: 4663, from: ME, to: '0xcaf681a66d020601342297493863e78c959e5cb2', assetId: '4663:native', amountRaw: '1', valueRaw: '1', calldataHash: h as `0x${string}` });
  it('the same job takes the new quote and stays in review; refused once the wallet was asked', () => {
    const s = createJobStore(kv(), () => 1_000);
    const rec = openReview(s, { kind: 'swap', material: mat(`0x${'a'.repeat(64)}`), meta: { title: 't', route: '/swap' }, quote: { quoteId: 'q1', expiresAt: 61_000 }, simulatedAtBlock: 1n }, 1_000);
    expect(refreshReview(s, rec.job.id, { material: mat(`0x${'b'.repeat(64)}`), quote: { quoteId: 'q2', expiresAt: 71_000 }, simulatedAtBlock: 2n }, 11_000)).toBe(true);
    const j = s.get(rec.job.id)!.job;
    expect(j.state).toBe('review');
    expect(j.quote?.quoteId).toBe('q2');
    expect(j.material.calldataHash).toBe(`0x${'b'.repeat(64)}`);
    s.dispatch(rec.job.id, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(j.material) }, 12_000);
    expect(refreshReview(s, rec.job.id, { material: mat(`0x${'c'.repeat(64)}`), quote: { quoteId: 'q3', expiresAt: 81_000 } }, 13_000)).toBe(false);
    expect(s.get(rec.job.id)!.job.material.calldataHash).toBe(`0x${'b'.repeat(64)}`);
  });
});
