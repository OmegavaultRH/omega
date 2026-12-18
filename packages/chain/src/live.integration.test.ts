/**
 * Live READ-ONLY integration test against Robinhood Chain mainnet (4663).
 * Skipped unless OMEGA_LIVE=1. Never signs or sends anything.
 *   OMEGA_LIVE=1 pnpm vitest run packages/chain/src/live.integration.test.ts
 */
import { describe, expect, it } from 'vitest';
import { createReadClient, probeFinality } from './read.ts';
import { createHoodLockAdapter, readHoodLockEvents } from './hoodlock.ts';
import { readErc20Metadata } from './erc20.ts';
import { quoteUniswapV3ExactIn, UNISWAP_V3_DEPLOYMENTS } from './uniswap.ts';

const LIVE = process.env.OMEGA_LIVE === '1';
const log = (...a: unknown[]) => console.log('[live]', ...a);

describe.skipIf(!LIVE)('Robinhood Chain mainnet (live, read-only)', () => {
  const rc = createReadClient(4663, { timeoutMs: 20_000 });
  const hl = createHoodLockAdapter(rc);

  it('chain id and finality tags', async () => {
    expect(await rc.client.getChainId()).toBe(4663);
    const f = await probeFinality(rc);
    log('finality', { latest: f.latest.number, safe: f.safe?.number, finalized: f.finalized?.number, lagBlocks: f.finalizedLagBlocks, lagSeconds: f.finalizedLagSeconds, parentChainBlock: f.parentChainBlock });
    expect(f.supports.finalized).toBe(true);
    expect(f.finalized!.number).toBeLessThanOrEqual(f.latest.number);
  }, 60_000);

  it('HoodLock reads: totalLocks, fee, admin, getLock, owner filter', async () => {
    const block = await rc.client.getBlockNumber();
    const [total, fee, admin, feeCollector] = await Promise.all([hl.totalLocks(block), hl.fee(block), hl.admin(block), hl.feeCollector(block)]);
    log('hoodlock', { block, totalLocks: total, feeWei: fee, admin, feeCollector });
    expect(total).toBeGreaterThan(0n);
    const last = await hl.getLock(total - 1n, block);
    log('last lock', last);
    expect(last.owner).toMatch(/^0x[0-9a-f]{40}$/);
    const owned = await hl.getOwnedLocks(last.owner, { blockNumber: block });
    log('owned by last owner', { active: owned.active.length, withdrawn: owned.withdrawn.length, stale: owned.staleIds.length, dup: owned.duplicateIds.length });
    expect([...owned.active, ...owned.withdrawn].some((l) => l.id === total - 1n)).toBe(true);
  }, 120_000);

  it('HoodLock events: paged read up to finalized cutoff', async () => {
    const f = await probeFinality(rc);
    const from = f.finalized!.number - 200_000n;
    const r = await readHoodLockEvents(rc, { fromBlock: from, pageSize: 50_000n, maxPages: 10 });
    const counts: Record<string, number> = {};
    for (const e of r.events) counts[e.type] = (counts[e.type] ?? 0) + 1;
    log('events', { fromBlock: from, scannedTo: r.scannedTo, cutoff: r.cutoff, pages: r.pages, complete: r.complete, counts });
    expect(r.scannedTo).toBeLessThanOrEqual(f.finalized!.number);
    expect(r.cutoff.source).toBe('finalized_tag');
  }, 180_000);

  it('ERC-20 metadata (WETH, USDG) and Uniswap v3 quote WETH→USDG', async () => {
    const d = UNISWAP_V3_DEPLOYMENTS[4663]!;
    const usdg = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
    const [weth, usd] = await Promise.all([readErc20Metadata(rc, d.weth), readErc20Metadata(rc, usdg)]);
    log('tokens', { weth: [weth.symbol, weth.decimals, weth.issues], usdg: [usd.symbol, usd.decimals, usd.issues] });
    expect(usd.decimals).toBe(6);
    const q = await quoteUniswapV3ExactIn(rc, { tokenIn: { address: 'native', symbol: 'ETH', decimals: 18 }, tokenOut: { address: usdg, symbol: usd.symbol ?? 'USDG', decimals: 6 }, amountIn: 10n ** 16n, recipient: '0x000000000000000000000000000000000000dEaD', slippageBps: 50 });
    log('uniswap quote 0.01 ETH→USDG', { block: q.blockNumber, tiers: q.tiers.map((t) => ({ fee: t.fee, out: t.amountOut })), best: q.best.fee, out: q.quote.expectedAmountOut, min: q.quote.minimumReceived, impactBps: q.quote.priceImpactBps });
    expect(q.quote.expectedAmountOut).toBeGreaterThan(0n);
  }, 120_000);
});
