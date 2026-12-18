import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnyTokenRoute } from '@omega/chain';

vi.mock('@omega/chain', async (orig) => {
  const real = await orig<typeof import('@omega/chain')>();
  return { ...real, quoteAnyTokenRoute: vi.fn(), readUniversalFeeBps: vi.fn(async () => 30), resolveOmegaFee: vi.fn(), checkUniversalRoute: vi.fn(), universalAdapterFor: vi.fn(() => undefined), readUniversalVenueStatus: vi.fn(async (_rc: unknown, _a: unknown, venue: `0x${string}`, kind: number) => ({ venue, kind, enabled: true, opensAt: null })) };
});
import * as chain from '@omega/chain';
import { ANY_TEXT, anyRoute, plainAmount, priceOnly, registryTokens, webSwapUrl, type AnyTokenDef } from '../ui/lib/anyToken.ts';

// Synthetic addresses only.
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as const;
const ADAPTER = '0x00000000000000000000000000000000000ada97' as const;
const NEWT: AnyTokenDef = { id: '4663:0xe2e0000000000000000000000000000000000a11', symbol: 'NEWT', name: 'Newt', decimals: 18, address: '0xe2e0000000000000000000000000000000000a11', evidence: 'synthetic', checked: false, origin: 'pasted', issues: [] };
const [ETH] = registryTokens(4663);
const route = (over: Partial<AnyTokenRoute> = {}): AnyTokenRoute => ({ legs: [], legLabels: ['Uniswap v3 0.3%'], feeSide: 'input', feeToken: WETH, feeBps: 0, feeAmount: 0n, expectedOut: 10n ** 21n, minAmountOut: 99n * 10n ** 19n, blockNumber: 1n, venues: ['uniswap-v3'], executable: true, v3Only: true, directV3Path: '0x01', candidatesTried: 1, priceImpactBps: 7, ...over });
const ok = { adapter: ADAPTER, feeBps: 30, feeSide: 'input' as const, feeToken: WETH as `0x${string}`, blocked: [] };

describe('extension swap facts (same rules as the website)', () => {
  beforeEach(() => vi.mocked(chain.quoteAnyTokenRoute).mockReset());
  afterEach(() => vi.mocked(chain.universalAdapterFor).mockReturnValue(undefined));

  it('before the Omega swap contract: unchanged (no fee; all-v3 direct; others price-only naming the venue)', async () => {
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route());
    const r = await anyRoute(4663, ETH!, NEWT, 10n ** 15n, 50);
    expect(vi.mocked(chain.quoteAnyTokenRoute).mock.calls[0]![1]).toMatchObject({ feeBps: 0 });
    expect(r).toMatchObject({ mode: 'direct', direct: true, feeText: 'None on this route', priceImpactBps: 7 });
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route({ v3Only: false, directV3Path: undefined, venues: ['pons-curve'] }));
    const c = await anyRoute(4663, ETH!, NEWT, 10n ** 15n, 50);
    expect(c.mode).toBe('quote_only');
    expect(c.priceOnlyReason).toBe(`This route trades on the Pons launch curve. ${ANY_TEXT.quoteOnly}`);
  });

  it('contract live: live fee rate, fee line, refusal when the table disagrees', async () => {
    vi.mocked(chain.universalAdapterFor).mockReturnValue(ADAPTER);
    vi.mocked(chain.resolveOmegaFee).mockResolvedValue({ product: 'SWAP_STANDARD', deployed: true, bps: 30, table: {} as never });
    vi.mocked(chain.checkUniversalRoute).mockResolvedValue(ok);
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route({ feeAmount: 3n * 10n ** 12n }));
    const r = await anyRoute(4663, ETH!, NEWT, 10n ** 15n, 50);
    expect(vi.mocked(chain.quoteAnyTokenRoute).mock.calls[0]![1]).toMatchObject({ feeBps: 30 });
    expect(r).toMatchObject({ mode: 'omega', feeText: '0.30% (0.000003 ETH)' });
    vi.mocked(chain.resolveOmegaFee).mockResolvedValueOnce({ product: 'SWAP_STANDARD', deployed: true, bps: 20, table: {} as never });
    await expect(anyRoute(4663, ETH!, NEWT, 1n, 50)).rejects.toThrow(ANY_TEXT.feeChanging);
    vi.mocked(chain.checkUniversalRoute).mockResolvedValueOnce({ ...ok, blocked: [{ venue: ADAPTER, kind: 1, name: 'Uniswap v4' }] });
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route());
    expect((await anyRoute(4663, ETH!, NEWT, 1n, 50)).priceOnlyReason).toMatch(/does not allow Uniswap v4|Uniswap v4, which/);
  });

  it('deployed but its venues still in the public 2-day wait: swaps run as before (no Omega fee) and say when Omega opens', async () => {
    const ETA = 1797528443; // 17 Dec 2026 17:27:23 UTC, as read on 4663 for the v3 router
    vi.mocked(chain.universalAdapterFor).mockReturnValue(ADAPTER);
    vi.mocked(chain.readUniversalVenueStatus).mockResolvedValue({ venue: ADAPTER, kind: 0, enabled: false, opensAt: ETA });
    vi.mocked(chain.checkUniversalRoute).mockClear();
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route());
    const r = await anyRoute(4663, ETH!, NEWT, 10n ** 15n, 50);
    expect(vi.mocked(chain.quoteAnyTokenRoute).mock.calls[0]![1]).toMatchObject({ feeBps: 0 });
    expect(chain.checkUniversalRoute).not.toHaveBeenCalled();
    expect(r).toMatchObject({ mode: 'direct', direct: true, omegaOpensAt: ETA, feeText: 'None on this route (straight to Uniswap). Swaps through Omega open 17 Dec 2026, 17:27 UTC.' });
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route({ v3Only: false, directV3Path: undefined, venues: ['pons-curve'] }));
    const c = await anyRoute(4663, ETH!, NEWT, 10n ** 15n, 50);
    expect(c).toMatchObject({ mode: 'quote_only', direct: false, feeText: 'None yet (opens 17 Dec 2026, 17:27 UTC)' });
    expect(c.priceOnlyReason).toBe('This route trades on the Pons launch curve. It needs the Omega swap contract, which opens 17 Dec 2026, 17:27 UTC.');
    // Router open but one venue still waiting: the reason names it and its opening time.
    expect(priceOnly(route(), { blocked: [{ venue: ADAPTER, kind: 1, name: 'Uniswap v4', opensAt: ETA }], feeToken: WETH })).toBe('This route trades on Uniswap v4, which the Omega swap contract switches on from 17 Dec 2026, 17:27 UTC.');
    vi.mocked(chain.readUniversalVenueStatus).mockImplementation(async (_rc, _a, venue, kind) => ({ venue: venue as `0x${string}`, kind, enabled: true, opensAt: null }));
  });

  it('helpers', () => {
    expect(priceOnly(route(), null)).toBeNull();
    expect(plainAmount(1_500_000n, 6)).toBe('1.5');
    expect(webSwapUrl('https://app.example', { tokenIn: NEWT.address, tokenOut: WETH, amount: '2' })).toBe(`https://app.example/swap?in=${NEWT.address}&out=${WETH}&amount=2`);
  });
});
