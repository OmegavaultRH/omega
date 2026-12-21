/**
 * Swaps on Base (8453): pinned venues, fee assets, the deployed swap contract and the write gate in a normal build (with
 * the real Base deployments file). Pure; nothing reaches a network.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FEE_ASSETS, DEFAULT_STABLE_ASSETS, defaultUniversalFeeBps, feeAssetSymbol, feeWrapperDeployment, omegaDeployment, UNISWAP_V3_DEPLOYMENTS, UNIVERSAL_ADAPTER_DEPLOYMENTS } from '@omega/chain';
import { omegaPinnedVenues } from '@omega/security';
import { BASE, capabilityCell, cellUsable } from '@omega/domain';
import { ANY_TOKEN_TEXT, isRegistryToken, PINNED_VENUES_4663, pinnedVenues, swapFeeProduct, universalAdapter } from './anyToken.ts';
import { knownContract, pairProblem } from './swap.ts';
import { TOKENS_8453 } from './tokens.ts';
import { evaluateWrite } from './writeGate.ts';

const cfg = JSON.parse(readFileSync(new URL('../../../../contracts/deploy/base.config.json', import.meta.url), 'utf8')) as { swapRouter: { weth: string; stableAssets: string[]; venues: { address: string; kind: number }[] } };
const WETH = '0x4200000000000000000000000000000000000006';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const [ETH_B, USDC_B, WETH_B] = TOKENS_8453 as [(typeof TOKENS_8453)[number], (typeof TOKENS_8453)[number], (typeof TOKENS_8453)[number]];

describe('Base swaps: pinned venues', () => {
  it('are exactly the swap router venues of the Base deploy config (Uniswap v3, v4, v2; no Pons), in the web app and the shared builder', () => {
    const want = cfg.swapRouter.venues.map((v) => v.address.toLowerCase()).sort();
    expect(want).toHaveLength(3);
    expect([...pinnedVenues(8453)].sort()).toEqual(want);
    expect([...omegaPinnedVenues(8453)].sort()).toEqual(want);
    // Uniswap's Base contracts, the same the chain package reads from.
    expect(pinnedVenues(8453)).toContain(UNISWAP_V3_DEPLOYMENTS[8453]!.swapRouter02);
    // Nothing from Robinhood Chain leaks into the Base list, and Robinhood Chain's list is unchanged.
    for (const v of PINNED_VENUES_4663) expect(pinnedVenues(8453)).not.toContain(v);
    expect(pinnedVenues(4663)).toEqual(expect.arrayContaining([...PINNED_VENUES_4663]));
    expect(pinnedVenues(1)).toEqual([]);
  });
});

describe('Base swaps: fee assets and stables', () => {
  it('match the deploy config: WETH and USDC are fee assets, USDC is the only stable', () => {
    expect(UNISWAP_V3_DEPLOYMENTS[8453]!.weth).toBe(cfg.swapRouter.weth.toLowerCase());
    expect(DEFAULT_FEE_ASSETS[8453]).toEqual([WETH, USDC]);
    expect(DEFAULT_STABLE_ASSETS[8453]).toEqual(cfg.swapRouter.stableAssets.map((a) => a.toLowerCase()));
    expect(defaultUniversalFeeBps(8453, WETH, USDC)).toBe(30);
    expect(swapFeeProduct(8453, WETH, USDC)).toBe('SWAP_STANDARD');
    expect(feeAssetSymbol(8453, USDC)).toBe('USDC');
    expect(feeAssetSymbol(8453, WETH)).toBe('WETH');
    // Robinhood Chain unchanged.
    expect(feeAssetSymbol(4663, '0x5fc5360d0400a0fd4f2af552add042d716f1d168')).toBe('USDG');
  });
  it('Base ETH, WETH and USDC are registry tokens (no risk check needed); a pair must be on the swap page’s network', () => {
    for (const t of TOKENS_8453) expect(isRegistryToken(t)).toBe(true);
    expect(pairProblem(ETH_B, USDC_B, 8453)).toBeNull();
    expect(pairProblem(ETH_B, WETH_B, 8453)).toBe('same_token');
    expect(pairProblem(ETH_B, USDC_B)).toBe('wrong_chain'); // the Robinhood Chain page never takes Base tokens
    expect(knownContract(UNISWAP_V3_DEPLOYMENTS[8453]!.swapRouter02)?.name).toBe('Uniswap SwapRouter02 (Base)');
  });
});

describe('Base swaps with Omega’s swap contract deployed on Base (contracts/deployments/8453/omega.json)', () => {
  const ROUTER = '0x8d8c7234dcbd26c1f80730fe79edef5a3ee946c3';
  it('the swap contract, fee table and payments sink come from the Base deployments file', () => {
    expect(omegaDeployment(8453, 'swapRouter')?.toLowerCase()).toBe(ROUTER);
    expect(UNIVERSAL_ADAPTER_DEPLOYMENTS[8453]?.toLowerCase()).toBe(ROUTER);
    expect(universalAdapter(8453)).toBe(ROUTER);
    const fw = feeWrapperDeployment(8453);
    expect(fw.universalSwapAdapter?.toLowerCase()).toBe(ROUTER);
    expect(fw.feeConfig?.toLowerCase()).toBe(omegaDeployment(8453, 'feeConfig')!.toLowerCase());
    expect(fw.paymentsFeeSink?.toLowerCase()).toBe(omegaDeployment(8453, 'paymentsFeeSink')!.toLowerCase());
    // Nothing a Base deployment does not have.
    expect(fw.acrossWrapper).toBeUndefined();
    expect(fw.transferRouter).toBeUndefined();
  });
  it('the write gate allows a Base swap or approval in the Mainnet environment only, in production and local builds', () => {
    expect(cellUsable(capabilityCell('web', BASE, 'swap'), 'production')).toBe(true);
    for (const kind of ['swap', 'approve'] as const) {
      expect(evaluateWrite({ kind, environment: 'mainnet', txChainId: 8453, wallet: { connected: true, chainId: 8453 }, liveAck: true })).toMatchObject({ allowed: true, mode: 'live_user_signed' });
      for (const environment of ['testnet', 'local'] as const) {
        expect(evaluateWrite({ kind, environment, txChainId: 8453, wallet: { connected: true, chainId: 8453 }, liveAck: true })).toMatchObject({ allowed: false, block: 'wrong_environment' });
      }
    }
    // Robinhood Chain swaps unchanged.
    expect(evaluateWrite({ kind: 'swap', environment: 'mainnet', txChainId: 4663, wallet: { connected: true, chainId: 4663 }, liveAck: true })).toMatchObject({ allowed: true, mode: 'live_user_signed' });
  });
  it('keeps the plain sentence for a build without a Base deployment', () => {
    expect(ANY_TOKEN_TEXT.baseNotDeployed).toMatch(/open once Omega’s swap contract is deployed on Base/);
  });
});
