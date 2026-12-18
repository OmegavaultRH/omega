import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { AnyTokenRoute, ReadClient, ResolvedOmegaFee } from '@omega/chain';

vi.mock('@omega/chain', async (orig) => {
  const real = await orig<typeof import('@omega/chain')>();
  return { ...real, quoteAnyTokenRoute: vi.fn(), readUniversalFeeBps: vi.fn(async () => 30), resolveOmegaFee: vi.fn(), checkUniversalRoute: vi.fn(), universalAdapterFor: vi.fn(() => undefined), readUniversalVenueStatus: vi.fn(async (_rc: unknown, _a: unknown, venue: `0x${string}`, kind: number) => ({ venue, kind, enabled: true, opensAt: null })) };
});
import * as chain from '@omega/chain';
import { ANY_TEXT, plainAmount, priceOnly, registryTokens, swapRoute, type PhoneToken } from '../src/lib/anyToken';
import { FEE_READ_FAILED, liveOmegaFeeText, mobileOmegaFeeText } from '../src/lib/omegaFee';

// Synthetic addresses only.
const NEWT: PhoneToken = { address: '0xe2e0000000000000000000000000000000000a11', symbol: 'NEWT', name: 'Newt', decimals: 18, checked: false, origin: 'pasted', issues: [] };
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as const;
const USDG = registryTokens().find((t) => t.symbol === 'USDG')!;
const ADAPTER = '0x00000000000000000000000000000000000ada97' as const;
const rc = { chain: { id: 4663 }, client: {}, provider: 'rpc.synthetic' } as unknown as ReadClient;
const route = (over: Partial<AnyTokenRoute> = {}): AnyTokenRoute => ({ legs: [], legLabels: ['Uniswap v3 0.3%'], feeSide: 'input', feeToken: WETH, feeBps: 0, feeAmount: 0n, expectedOut: 10n ** 21n, minAmountOut: 99n * 10n ** 19n, blockNumber: 1n, venues: ['uniswap-v3'], executable: true, v3Only: true, directV3Path: '0x01', candidatesTried: 1, priceImpactBps: 12, ...over });
const ok = { adapter: ADAPTER, feeBps: 30, feeSide: 'input' as const, feeToken: WETH as `0x${string}`, blocked: [] };

describe('phone swap modes', () => {
  beforeEach(() => vi.mocked(chain.quoteAnyTokenRoute).mockReset());
  afterEach(() => vi.mocked(chain.universalAdapterFor).mockReturnValue(undefined));

  it('before the Omega swap contract: no fee; only all-v3 runs; other routes name the venue', async () => {
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route());
    const r = await swapRoute(rc, 'native', NEWT, 10n ** 15n, 50);
    expect(vi.mocked(chain.quoteAnyTokenRoute).mock.calls[0]![1]).toMatchObject({ tokenIn: WETH, feeBps: 0 });
    expect(r).toMatchObject({ mode: 'direct', direct: true, feeText: 'None on this route', priceImpactBps: 12 });
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route({ v3Only: false, directV3Path: undefined, venues: ['uniswap-v4'] }));
    const v4 = await swapRoute(rc, NEWT, USDG, 10n ** 18n, 50);
    expect(v4.mode).toBe('quote_only');
    expect(v4.priceOnlyReason).toBe(`This route trades on Uniswap v4. ${ANY_TEXT.quoteOnly}`);
    await expect(swapRoute(rc, USDG, USDG, 1n, 50)).rejects.toThrow(/different tokens/);
  });

  it('with the contract live: any token in, live fee rate, fee text; table and contract must agree', async () => {
    vi.mocked(chain.universalAdapterFor).mockReturnValue(ADAPTER);
    vi.mocked(chain.resolveOmegaFee).mockResolvedValue({ product: 'SWAP_STANDARD', deployed: true, bps: 30, table: {} as never });
    vi.mocked(chain.checkUniversalRoute).mockResolvedValue({ ...ok, feeSide: 'output', feeToken: USDG.address });
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route({ feeSide: 'output', feeToken: USDG.address, feeAmount: 3_000_000n }));
    const r = await swapRoute(rc, NEWT, USDG, 10n ** 18n, 50);
    expect(vi.mocked(chain.quoteAnyTokenRoute).mock.calls[0]![1]).toMatchObject({ tokenIn: NEWT.address, feeBps: 30 });
    expect(r.mode).toBe('omega');
    expect(r.feeText).toBe('0.30% (about 3 USDG)');
    vi.mocked(chain.resolveOmegaFee).mockResolvedValueOnce({ product: 'SWAP_STANDARD', deployed: true, bps: 25, table: {} as never });
    await expect(swapRoute(rc, NEWT, USDG, 1n, 50)).rejects.toThrow(ANY_TEXT.feeChanging);
  });

  it('deployed but its venues still in the public 2-day wait: all-v3 swaps run as before with no Omega fee and say when Omega opens', async () => {
    const ETA = 1797528443; // 17 Dec 2026 17:27:23 UTC, the v3 router's venueEta read on 4663
    vi.mocked(chain.universalAdapterFor).mockReturnValue(ADAPTER);
    vi.mocked(chain.readUniversalVenueStatus).mockResolvedValue({ venue: ADAPTER, kind: 0, enabled: false, opensAt: ETA });
    vi.mocked(chain.checkUniversalRoute).mockClear();
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route());
    const r = await swapRoute(rc, 'native', NEWT, 10n ** 15n, 50);
    expect(vi.mocked(chain.quoteAnyTokenRoute).mock.calls[0]![1]).toMatchObject({ feeBps: 0 });
    expect(chain.checkUniversalRoute).not.toHaveBeenCalled();
    expect(r).toMatchObject({ mode: 'direct', direct: true, omegaOpensAt: ETA, feeText: 'None on this route (straight to Uniswap). Swaps through Omega open 17 Dec 2026, 17:27 UTC.' });
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route({ v3Only: false, directV3Path: undefined, venues: ['uniswap-v4'] }));
    const v4 = await swapRoute(rc, NEWT, USDG, 10n ** 18n, 50);
    expect(v4).toMatchObject({ mode: 'quote_only', feeText: 'None yet (opens 17 Dec 2026, 17:27 UTC)' });
    expect(v4.priceOnlyReason).toBe('This route trades on Uniswap v4. It needs the Omega swap contract, which opens 17 Dec 2026, 17:27 UTC.');
    expect(priceOnly(route(), { blocked: [{ venue: ADAPTER, kind: 1, name: 'Uniswap v4', opensAt: ETA }], feeToken: WETH })).toBe('This route trades on Uniswap v4, which the Omega swap contract switches on from 17 Dec 2026, 17:27 UTC.');
    vi.mocked(chain.readUniversalVenueStatus).mockImplementation(async (_rc, _a, venue, kind) => ({ venue: venue as `0x${string}`, kind, enabled: true, opensAt: null }));
  });

  it('price-only reasons and plain amounts', () => {
    expect(priceOnly(route(), { blocked: [{ venue: ADAPTER, kind: 1, name: 'Uniswap v4' }], feeToken: WETH })).toBe('This route trades on Uniswap v4, which the Omega swap contract does not allow yet.');
    expect(priceOnly(route({ executable: false, venues: ['pons-curve'] }), ok)).toMatch(/Pons launch curve/);
    expect(priceOnly(route(), ok)).toBeNull();
    expect(plainAmount(3_000_000_000_000n, 18)).toBe('0.000003');
    expect(plainAmount(1_500_000n, 6)).toBe('1.5');
  });
});

describe('live Omega fee text on the phone', () => {
  const fmt = (v: bigint) => `${v} wei`;
  const resolved = (bps: number, deployed: boolean): ResolvedOmegaFee => ({ product: 'VAULT_WITHDRAW', deployed, bps, table: {} as never });
  it('Robinhood Chain (fee contracts deployed): reading, then the live rate and amount; failed read says so; a chain without them: none yet', () => {
    expect(mobileOmegaFeeText('VAULT_WITHDRAW', 10n ** 18n, fmt)).toBe('Reading the live Omega fee…');
    expect(liveOmegaFeeText(undefined, 'VAULT_WITHDRAW', 10n ** 18n, fmt)).toBe('Reading the live Omega fee…');
    // Ethereum: Omega's Ethereum-side fee contracts are deployed (2026-12-18), so the live rate is read there too.
    expect(mobileOmegaFeeText('BRIDGE_OFFICIAL', 10n ** 18n, fmt, 1)).toBe('Reading the live Omega fee…');
    expect(liveOmegaFeeText(resolved(25, true), 'VAULT_WITHDRAW', 10n ** 18n, fmt)).toBe(`0.25% (${25n * 10n ** 14n} wei)`);
    expect(liveOmegaFeeText(resolved(0, true), 'VAULT_WITHDRAW', 10n ** 18n, fmt)).toBe('None (0.00%)');
    // The fee address is deployed on 4663: a failed read never falls back to "none" or a guessed rate.
    expect(liveOmegaFeeText(null, 'VAULT_WITHDRAW', 10n ** 18n, fmt)).toBe(FEE_READ_FAILED);
    // Ethereum has them too now: a failed read there says so as well.
    expect(liveOmegaFeeText(null, 'BRIDGE_OFFICIAL', 10n ** 18n, fmt, 1)).toBe(FEE_READ_FAILED);
    expect(FEE_READ_FAILED).toMatch(/nothing is shown as charged/);
  });
});
