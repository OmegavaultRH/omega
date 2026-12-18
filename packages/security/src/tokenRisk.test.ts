import { describe, expect, it } from 'vitest';
import { encodeFunctionData, parseAbi, toFunctionSelector, type Address, type Hex } from 'viem';
import { UNIVERSAL_ADAPTER_ABI, v3Leg, v4Leg, PONS_4663, type TokenMetadata, type TokenProbeResult, type UniversalSwapQuoteStruct } from '@omega/chain';
import { assessTokenRisk, detectMinimalProxy, push4Selectors, scanPrivileged, tokenRiskGate, type TokenRiskFacts } from './tokenRisk.ts';
import { verifyUniversalSwapCall } from './universalSwapVerify.ts';
import { decodeCalldata } from './decode.ts';

// Synthetic addresses only.
const TOKEN = '0x1111111111111111111111111111111111111111' as Address;
const W = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as Address;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as Address;
const NOW = 1_800_000_000_000;

function meta(over: Partial<TokenMetadata> = {}): TokenMetadata {
  return { chainId: 4663, address: TOKEN, name: 'Test Token', symbol: 'TEST', decimals: 18, totalSupply: 10n ** 27n, codeSize: 2000, known: false, issues: [], blockNumber: 1n, ...over } as TokenMetadata;
}
function probe(over: Partial<TokenProbeResult> = {}): TokenProbeResult {
  return { route: 'v3', ethIn: 10n ** 15n, buyOk: true, reportedBuy: 1000n, bought: 1000n, buyTaxBps: 0, transferOk: true, transferTaxBps: 0, sellOk: true, soldFor: 88n * 10n ** 13n, roundTripLossBps: 1100, ...over } as TokenProbeResult;
}
function facts(over: Partial<TokenRiskFacts> = {}): TokenRiskFacts {
  return {
    chainId: 4663, address: TOKEN, metadata: meta(), privilegedFunctions: [], proxy: { kind: 'none' }, owner: '0x0000000000000000000000000000000000000000',
    pools: [{ venue: 'v3', pool: '0x9999999999999999999999999999999999999999', fee: 3000, token: TOKEN, base: W, liquidity: 10n ** 20n, baseReserve: 50n * 10n ** 18n }],
    firstPool: { venue: 'v3', block: 1n, id: '0x9999999999999999999999999999999999999999', other: W, fee: 3000, timestamp: (NOW - 30 * 24 * 3600_000) / 1000 },
    extremeFeePools: 0, unknownHookPools: 0, pons: null, probe: probe(), now: NOW, blockNumber: 1n, ...over,
  };
}
const ids = (f: TokenRiskFacts) => assessTokenRisk(f).findings.map((x) => x.id);

describe('token risk: assessment', () => {
  it('an old, liquid, clean token is only "caution" for being unchecked', () => {
    const r = assessTokenRisk(facts());
    expect(r.level).toBe('caution');
    expect(ids(facts())).toContain('unverified');
    expect(r.label).toBe('TEST (0x1111…1111)');
  });
  it('known tokens say so', () => {
    expect(assessTokenRisk(facts({ address: W, metadata: meta({ address: W, known: true, symbol: 'WETH' }) })).level).toBe('known');
  });
  it('blocks a honeypot (buy works, sell fails)', () => {
    const r = assessTokenRisk(facts({ probe: probe({ sellOk: false, soldFor: 0n }) }));
    expect(r.level).toBe('blocked');
    expect(r.headline).toMatch(/could not sell/i);
    expect(tokenRiskGate(r, true).allowed).toBe(false);
  });
  it('blocks a tax above 10%, warns below', () => {
    expect(assessTokenRisk(facts({ probe: probe({ buyTaxBps: 1500 }) })).level).toBe('blocked');
    expect(assessTokenRisk(facts({ probe: probe({ transferTaxBps: 1200 }) })).level).toBe('blocked');
    expect(assessTokenRisk(facts({ probe: probe({ buyTaxBps: 300 }) })).level).toBe('caution');
  });
  it('blocks an $OMEGA copy; an OMEGA name alone needs acknowledgement', () => {
    const copy = assessTokenRisk(facts({ metadata: meta({ symbol: 'OMEGA', issues: ['impersonates_omega'] }) }));
    expect(copy.level).toBe('blocked');
    expect(tokenRiskGate(copy, true).allowed).toBe(false);
    const named = assessTokenRisk(facts({ metadata: meta({ name: 'Omega Inu', issues: ['omega_name_lookalike'] }) }));
    expect(named.level).toBe('high');
    expect(tokenRiskGate(named, false).allowed).toBe(false);
    expect(tokenRiskGate(named, true).allowed).toBe(true);
  });
  it('blocks impersonation of a known symbol and missing code', () => {
    expect(assessTokenRisk(facts({ metadata: meta({ symbol: 'USDG', issues: ['impersonates_known_symbol'] }) })).level).toBe('blocked');
    expect(assessTokenRisk(facts({ metadata: meta({ codeSize: 0, issues: ['no_code'] }) })).level).toBe('blocked');
  });
  it('brand new + thin liquidity is "high" and needs an acknowledgement', () => {
    const f = facts({ firstPool: { venue: 'v3', block: 1n, id: 'x', other: W, fee: 3000, timestamp: (NOW - 2 * 3600_000) / 1000 }, pools: [{ venue: 'v3', pool: '0x9999999999999999999999999999999999999999', fee: 3000, token: TOKEN, base: W, liquidity: 1n, baseReserve: 10n ** 18n }] });
    const r = assessTokenRisk(f);
    expect(r.level).toBe('high');
    expect(r.findings.map((x) => x.id)).toEqual(expect.arrayContaining(['brand_new', 'thin_liquidity']));
    expect(tokenRiskGate(r, false).allowed).toBe(false);
    expect(tokenRiskGate(r, true).allowed).toBe(true);
  });
  it('upgradeable code and live owner switches are "high"', () => {
    expect(assessTokenRisk(facts({ proxy: { kind: 'eip1967', implementation: '0x2222222222222222222222222222222222222222' } })).level).toBe('high');
    const r = assessTokenRisk(facts({ owner: '0x3333333333333333333333333333333333333333', privilegedFunctions: ['mint(address,uint256)', 'pause()'] }));
    expect(r.level).toBe('high');
    expect(r.findings.find((x) => x.id === 'owner_powers')!.title).toMatch(/create new tokens, freeze all transfers/);
  });
  it('no pool is blocked; trap-fee and unknown-hook pools are mentioned', () => {
    expect(assessTokenRisk(facts({ pools: [], probe: null })).level).toBe('blocked');
    expect(ids(facts({ extremeFeePools: 2, unknownHookPools: 1 }))).toEqual(expect.arrayContaining(['extreme_fee_pool', 'unknown_hook_pool']));
  });
  it('Pons curve token: not blocked for having no pool; snipe tax blocks; creator tax shown', () => {
    const curve = { stack: 'v2' as const, token: TOKEN, curve: '0x4444444444444444444444444444444444444444' as Address, pairToken: '0x0000000000000000000000000000000000000000' as Address, phase: 'curve' as const, creatorTaxBps: 200, feeBps: 100, readyToGraduate: false, snipeTaxBps: 0, quoteReserve: 2n * 10n ** 18n, tokenReserve: 10n ** 27n, sellableTokens: 10n ** 26n, graduationThreshold: 42n * 10n ** 17n, realQuoteReserve: 3n * 10n ** 17n };
    const f = facts({ pools: [], probe: null, pons: curve });
    const r = assessTokenRisk(f);
    expect(r.level).not.toBe('blocked');
    expect(r.findings.map((x) => x.id)).toEqual(expect.arrayContaining(['launchpad_pons', 'creator_tax']));
    expect(r.findings.find((x) => x.id === 'launchpad_pons')!.title).toMatch(/not on Uniswap yet/);
    expect(assessTokenRisk(facts({ pools: [], probe: null, pons: { ...curve, snipeTaxBps: 9900 } })).level).toBe('blocked');
    expect(assessTokenRisk(facts({ pools: [], probe: null, pons: { ...curve, creatorTaxBps: 1500 } })).level).toBe('blocked');
  });
  it('never uses forbidden marketing words', () => {
    const all = JSON.stringify([assessTokenRisk(facts()), assessTokenRisk(facts({ probe: probe({ sellOk: false }) }))], (_, v) => (typeof v === 'bigint' ? v.toString() : v));
    expect(all).not.toMatch(/MEV protection|quantum-proof|guarantee/i);
  });
});

describe('token risk: bytecode helpers', () => {
  it('finds PUSH4 selectors and skips PUSH data', () => {
    const mint = toFunctionSelector('function mint(address,uint256)').slice(2);
    // PUSH4 <mint>, PUSH2 0x6300 (data that looks like a PUSH4 opcode must be skipped), STOP
    const code = `0x63${mint}61630000` as Hex;
    expect(push4Selectors(code).has(mint)).toBe(true);
    expect(scanPrivileged(code)).toEqual(['mint(address,uint256)']);
    expect(push4Selectors('0x6163000000' as Hex).size).toBe(0);
  });
  it('detects an EIP-1167 minimal proxy', () => {
    const impl = '2222222222222222222222222222222222222222';
    expect(detectMinimalProxy(`0x363d3d373d3d3d363d73${impl}5af43d82803e903d91602b57fd5bf3` as Hex)).toBe(`0x${impl}`);
    expect(detectMinimalProxy('0x6080604052' as Hex)).toBeNull();
  });
});

describe('universal swap call verification', () => {
  const ADAPTER = '0x00000000000000000000000000000000000a11ce' as Address;
  const USER = '0x000000000000000000000000000000000000beef' as Address;
  const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as Address;
  const PM = '0x8366a39cc670b4001a1121b8f6a443a643e40951' as Address;
  const nowS = 1_800_000_000n;
  const q: UniversalSwapQuoteStruct = { user: USER, tokenIn: W, tokenOut: TOKEN, amountIn: 10n ** 16n, legs: [v3Leg(ROUTER, [W, TOKEN], [3000])], feeToken: W, feeBps: 30, minAmountOut: 500n, recipient: USER, nonce: 9n, deadline: nowS + 600n };
  const exp = { chainId: 4663, adapter: ADAPTER, user: USER, tokenIn: W, tokenOut: TOKEN, amountIn: 10n ** 16n, minAmountOut: 500n, feeBps: 30, payWithEth: true, allowedVenues: [ROUTER, PM], approvedHooks: [PONS_4663.v3Hook], weth: W, nowSeconds: nowS, isFeeAsset: (t: Address) => [W, USDG].includes(t) };
  // Encode without the builder's own validation, so the verifier sees hostile calldata as-is.
  const tx = (quote: UniversalSwapQuoteStruct, value = quote.amountIn) => ({ chainId: 4663, to: ADAPTER, data: encodeFunctionData({ abi: UNIVERSAL_ADAPTER_ABI, functionName: 'swap', args: [quote as never, '0x'] }), value });

  it('decodes the swap into reviewable fields', () => {
    const d = decodeCalldata(ADAPTER, tx(q).data, q.amountIn);
    expect(d.kind).toBe('swap');
    expect(d.token).toBe(W);
    expect(d.tokenOut).toBe(TOKEN);
    expect(d.recipient).toBe(USER);
    expect(d.amountMin).toBe(500n);
    expect(d.deadline).toBe(nowS + 600n);
  });
  it('accepts what the user reviewed', () => {
    expect(verifyUniversalSwapCall(tx(q), exp).problems).toEqual([]);
  });
  it('catches a lower minimum, another recipient, an unknown venue, a wrong value, a trap pool', () => {
    expect(verifyUniversalSwapCall(tx({ ...q, minAmountOut: 499n }), exp).problems.join(' ')).toMatch(/minimum/);
    expect(verifyUniversalSwapCall(tx({ ...q, recipient: '0x5555555555555555555555555555555555555555' }), exp).problems.join(' ')).toMatch(/different address/);
    expect(verifyUniversalSwapCall(tx({ ...q, legs: [v3Leg('0x6666666666666666666666666666666666666666', [W, TOKEN], [3000])] }), exp).problems.join(' ')).toMatch(/does not know/);
    expect(verifyUniversalSwapCall(tx(q, 0n), exp).problems.join(' ')).toMatch(/ETH sent/);
    const trap = { ...q, legs: [v4Leg(PM, { currency0: '0x0000000000000000000000000000000000000000', currency1: TOKEN, fee: 880_000, tickSpacing: 200, hooks: '0x0000000000000000000000000000000000000000' }, W, TOKEN, W)] };
    expect(verifyUniversalSwapCall(tx(trap), exp).problems.join(' ')).toMatch(/above 10%/);
  });
  it('rejects calldata that is not a universal swap', () => {
    const data = encodeFunctionData({ abi: parseAbi(['function transfer(address,uint256)']), args: [USER, 1n] });
    expect(verifyUniversalSwapCall({ chainId: 4663, to: ADAPTER, data, value: 0n }, exp).ok).toBe(false);
  });
});
