import { describe, expect, it } from 'vitest';
import { AssetSchema, assetId, assetIdOf, assetUsability, parseAssetId } from './asset.ts';
import { QuoteSchema, isQuoteFresh, type QuoteInput } from './quote.ts';
import { DoubleCountError, aggregateHoldings, type Holding } from './account.ts';
import { AVAILABILITY_LABELS, FEATURES, MATURITY_LEVELS, realFundsAllowed, validateRegistry, getFeature, economicsState, economicsEntries } from './maturity.ts';
import { ECONOMICS_LIVE } from './economicsLive.ts';
import { omegaToken } from './omegaToken.ts';
import { MISSIONS, completeStep, missionStatus, startMission } from './missions.ts';
import { ERROR_CODES, ERROR_SPECS, OmegaError, classifyError } from './errors.ts';
import { en, placeholderMismatches, translate, type MessageKey } from './i18n.ts';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const T = '0x' + 'aa'.repeat(20);
const R = '0x' + 'bb'.repeat(20);

describe('asset schema', () => {
  it('accepts native and erc20, rejects icons on unverified', () => {
    const native = AssetSchema.parse({ chainId: 4663, address: 'native', standard: 'native', symbol: 'ETH', name: 'Ether', decimals: 18, verification: 'verified', verificationSource: 'chain-registry' });
    expect(assetId(native)).toBe('4663:native');
    expect(() => AssetSchema.parse({ chainId: 4663, address: T, standard: 'erc20', symbol: 'X', name: 'X', decimals: 18, verification: 'unverified', verificationSource: 'onchain-read', iconUrl: 'https://x/y.png' })).toThrow();
    expect(() => AssetSchema.parse({ chainId: 4663, address: 'native', standard: 'erc20', symbol: 'X', name: 'X', decimals: 18, verification: 'verified', verificationSource: 's' })).toThrow();
    const spam = AssetSchema.parse({ chainId: 4663, address: T.toUpperCase().replace('0X', '0x'), standard: 'erc20', symbol: 'X', name: 'X', decimals: 18, verification: 'spam', verificationSource: 's' });
    expect(spam.address).toBe(T);
    expect(assetUsability(spam)).toEqual({ usable: false, reason: 'spam' });
    expect(parseAssetId(assetIdOf(4663, T))).toEqual({ chainId: 4663, address: T });
    expect(() => parseAssetId('x')).toThrow();
  });
});

function quote(over: Partial<QuoteInput> = {}): QuoteInput {
  const tok = { chainId: 4663, address: T, symbol: 'TKN', decimals: 18 };
  const eth = { chainId: 4663, address: 'native' as const, symbol: 'ETH', decimals: 18 };
  return {
    schemaVersion: 1, quoteId: 'q1', providerId: 'test', sourceChainId: 4663, destinationChainId: 4663,
    tokenIn: eth, tokenOut: tok, amountIn: '1000', expectedAmountOut: '2000', minimumReceived: '1980',
    priceImpactBps: 10, slippageBps: 100,
    fees: [
      { kind: 'network', label: 'Gas', token: eth, amount: '5', precision: 'estimate' },
      { kind: 'omega', label: 'Omega fee', token: eth, amount: '0', precision: 'exact' },
    ],
    createdAt: 1, expiresAt: 30_000,
    routeSteps: [{ index: 0, kind: 'swap', chainId: 4663, protocol: 'x', target: R, tokenIn: eth, tokenOut: tok, visibility: 'public' }],
    privacyMode: 'public', limitations: ['Public on-chain swap'], target: R,
    expectedAction: { description: 'Swap ETH for TKN', selector: '0x12345678' }, recipient: T,
    ...over,
  };
}

describe('quote schema', () => {
  it('parses to bigint', () => {
    const q = QuoteSchema.parse(quote());
    expect(q.amountIn).toBe(1000n);
    expect(isQuoteFresh(q, 29_999)).toBe(true);
    expect(isQuoteFresh(q, 30_000)).toBe(false);
  });
  it('rejects missing/inconsistent fields', () => {
    expect(() => QuoteSchema.parse(quote({ minimumReceived: '3000' }))).toThrow();
    expect(() => QuoteSchema.parse(quote({ expiresAt: 0 }))).toThrow();
    expect(() => QuoteSchema.parse(quote({ privacyMode: 'private' }))).toThrow();
    expect(() => QuoteSchema.parse(quote({ amountIn: '1e3' }))).toThrow();
    expect(() => QuoteSchema.parse(quote({ amountIn: (1n << 256n).toString() }))).toThrow();
    expect(() => QuoteSchema.parse(quote({ fees: [{ kind: 'network', label: 'Gas', token: { chainId: 4663, address: 'native', symbol: 'ETH', decimals: 18 }, amount: '5', precision: 'estimate' }] }))).toThrow();
    expect(() => QuoteSchema.parse(quote({ approval: { token: { chainId: 4663, address: T, symbol: 'T', decimals: 18 }, spender: R, amount: ((1n << 256n) - 1n).toString() } }))).toThrow();
    const { limitations: _l, ...noLimitations } = quote();
    expect(() => QuoteSchema.parse(noLimitations)).toThrow();
    expect(() => QuoteSchema.parse({ ...quote(), extra: 1 })).toThrow();
  });
});

describe('account model', () => {
  const h = (p: Partial<Holding>): Holding => ({ bucket: 'wallet', sourceId: T, assetId: '4663:native', raw: 10n, decimals: 18, observedAt: { at: 0, provider: 'rpc' }, ...p });
  it('aggregates per bucket and excludes liabilities and derived values from owned', () => {
    const totals = aggregateHoldings([
      h({}),
      h({ bucket: 'vault', sourceId: R, raw: 5n }),
      h({ bucket: 'private', sourceId: 'local:pool-1', raw: 3n }),
      h({ bucket: 'reward_liability', sourceId: 'distributor', raw: 7n }),
      h({ bucket: 'lp', sourceId: T, raw: 4n, derivedFrom: { bucket: 'wallet', sourceId: T, assetId: '4663:lp' } }),
    ]).get('4663:native')!;
    expect(totals.owned).toBe(18n);
    expect(totals.rewardLiability).toBe(7n);
    expect(totals.derived).toBe(4n);
    expect(totals.byBucket).toEqual({ wallet: 10n, vault: 5n, private: 3n, lp: 0n });
  });
  it('refuses double counting', () => {
    expect(() => aggregateHoldings([h({}), h({})])).toThrow(DoubleCountError);
    expect(() => aggregateHoldings([h({}), h({ bucket: 'vault', assetId: '4663:other' })])).toThrow(/both wallet and vault/);
    expect(() => aggregateHoldings([h({}), h({ sourceId: R, decimals: 6 })])).toThrow(/decimals/);
  });
});

describe('maturity registry', () => {
  it('is consistent', () => {
    expect(validateRegistry()).toEqual([]);
    for (const f of FEATURES) expect(MATURITY_LEVELS).toContain(f.maturity);
    expect(realFundsAllowed('pq-vault')).toBe(false);
    expect(getFeature('hoodlock-read').availability).toBe('Live');
  });
  it('never labels Live anything that waits on an Omega contract deployment, and never prints stage or review words', () => {
    for (const f of FEATURES) {
      if (f.availability === 'Live') expect(f.blockers, f.id).not.toContain('B-004');
      expect(`${f.name} ${f.availabilityText}`, f.id).not.toMatch(/prototype|audit|independently reviewed/i);
    }
    // Live only where the Omega contracts it needs are in the published mainnet deployments file (2026-12-15) and the
    // flow ran end to end against them on a fork of 4663 (apps/web/e2e, LIVE mode).
    const dep = JSON.parse(readFileSync(fileURLToPath(new URL('../../../contracts/deployments/4663/omega.json', import.meta.url)), 'utf8')) as { contracts: Record<string, string> };
    const deployed = (k: string) => !!dep.contracts[k] && !/^0x0{40}$/i.test(dep.contracts[k]!);
    // Device linking, recovery and protected liquidity: proven end to end against the live factory + verifier (apps/web/e2e/exec-vault-lifecycle.mjs).
    const needs: Record<string, string[]> = { 'pq-vault': ['vaultFactory', 'mldsaVerifier', 'paymentsFeeSink'], 'device-authorization': ['vaultFactory', 'mldsaVerifier'], 'vault-recovery': ['vaultFactory', 'mldsaVerifier'], 'protected-liquidity': ['vaultFactory', 'mldsaVerifier'], 'governed-fees': ['feeConfig', 'feeCollector', 'canonicalWithdrawFeeWrapper', 'acrossFeeWrapper', 'transferFeeRouter', 'paymentsFeeSink', 'bridgeFeeSink'] };
    // Swaps, bridges and transparency: the Omega contracts their Live label relies on (swap router in its own file).
    Object.assign(needs, { 'partner-bridges': ['acrossFeeWrapper', 'bridgeFeeSink'], 'public-bridge': ['canonicalWithdrawFeeWrapper', 'bridgeFeeSink'], transparency: ['feeCollector', 'feeConfig'] });
    const router = JSON.parse(readFileSync(fileURLToPath(new URL('../../../contracts/deployments/4663/swaprouter.json', import.meta.url)), 'utf8')) as { chainId: number; contracts: Record<string, string> };
    expect(router.chainId).toBe(4663);
    for (const id of ['omega-dex', 'public-swap'] as const) expect(getFeature(id).availability, id).toBe('Live');
    for (const k of ['swapRouter', 'swapRouterFeeSink']) expect(/^0x[0-9a-f]{40}$/i.test(router.contracts[k] ?? '') && !/^0x0{40}$/i.test(router.contracts[k]!), k).toBe(true);
    for (const [id, keys] of Object.entries(needs)) {
      expect(getFeature(id as never).availability, id).toBe('Live');
      for (const k of keys) expect(deployed(k), `${id} needs ${k}`).toBe(true);
    }
    // Depends on contracts that are NOT deployed, a contract timelock, an app step, or an npm release: never Live.
    // revenue-split / buyback-burn: RevenueRouter.settle reverts (ExecutorNotBound) until the buyback add-on binds the
    // reserve; Live exactly when contracts/deployments/4663/economics.json is published (gen-deployments). weekly-rewards
    // also needs rewards.json and $OMEGA.
    expect(getFeature('omega-dex').availability).toBe('Live'); // OmegaSwapRouter live since 2026-12-16
    const addOn = (name: string, keys: string[]) => {
      const f = fileURLToPath(new URL(`../../../contracts/deployments/4663/${name}`, import.meta.url));
      if (!existsSync(f)) return false;
      const c = (JSON.parse(readFileSync(f, 'utf8')) as { contracts: Record<string, string> }).contracts;
      return keys.every((k) => /^0x[0-9a-f]{40}$/i.test(c[k] ?? '') && !/^0x0{40}$/i.test(c[k]!));
    };
    const buyback = addOn('economics.json', ['burnVerifier', 'buybackExecutor', 'buybackAdapter']);
    const rewards = addOn('rewards.json', ['eligibilityAdapter']);
    expect(ECONOMICS_LIVE).toEqual({ buyback, rewards });
    for (const id of ['revenue-split', 'buyback-burn'] as const) expect(getFeature(id).availability, id).toBe(buyback ? 'Live' : 'Launching soon');
    expect(getFeature('weekly-rewards').availability).toBe(buyback && rewards && omegaToken() !== null ? 'Live' : 'Launching soon');
    expect(getFeature('sdk').availability).toBe('Live'); // on npm as @omegavaultrh/sdk since 2026-12-20
    expect(getFeature('cross-chain-infra').availability).toBe('Launching soon');
    for (const k of ['buybackExecutor', 'burnVerifier', 'eligibilityAdapter', 'privacyPoolFactory']) expect(deployed(k), `core omega.json never holds ${k}`).toBe(false);
    const privacy = addOn('privacy.json', ['privacyPoolRegistry', 'privacyPoolEth', 'privacyPoolUsdg', 'quantumPoolEth', 'quantumPoolUsdg']);
    for (const id of ['privacy-pools', 'quantum-privacy-pools', 'private-sends', 'private-swap', 'private-bridge', 'shielded-swaps', 'relayer'] as const) expect(getFeature(id).availability, id).toBe(privacy ? 'Live' : 'Coming soon');
    expect(getFeature('mobile').availability).toBe('Coming soon');
    expect(getFeature('omega-token').availability).toBe(omegaToken() !== null ? 'Live' : 'Coming soon');
    expect(AVAILABILITY_LABELS).toEqual(['Live', 'Launching soon', 'Coming soon']);
  });
  it('every cited evidence path exists in the repo', async () => {
    const { existsSync } = await import('node:fs');
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const missing = FEATURES.flatMap((f) => f.evidence.filter((e) => !existsSync(root + e)).map((e) => `${f.id}: ${e}`));
    expect(missing).toEqual([]);
  });
  it('validator catches bad wording, not-live without blockers, Live waiting on deployment and stage words', () => {
    const bad = [{ ...FEATURES[0], id: 'x', availability: 'Coming soon' as const, blockers: [], availabilityText: 'Coming soon' }];
    expect(validateRegistry(bad).length).toBe(2);
    const liveUndeployed = [{ ...FEATURES[0], id: 'y', availability: 'Live' as const, blockers: ['B-004'] as const, availabilityText: 'A local prototype, not audited.' }];
    expect(validateRegistry(liveUndeployed)).toEqual(['y: live but waits on contract deployment (B-004)', 'y: internal stage or review wording']);
  });
});

describe('missions', () => {
  it('progress requires the declared verification', () => {
    let p = startMission('secure-device-key');
    expect(() => completeStep(p, 'backup', 'user_attested', 1)).toThrow();
    for (const s of MISSIONS[1]!.steps) p = completeStep(p, s.id, s.verification, 1);
    expect(missionStatus(p)).toEqual({ done: 3, total: 3, complete: true });
    expect(completeStep(p, 'backup', 'local_state', 2)).toBe(p);
    expect(() => startMission('nope')).toThrow();
  });
});

describe('errors and i18n', () => {
  it('every code has copy and actions; money flows never auto-retry', () => {
    for (const c of ERROR_CODES) {
      const s = ERROR_SPECS[c];
      expect(en[s.titleKey]).toBeTruthy();
      expect(en[s.bodyKey]).toBeTruthy();
      expect(s.actions.length).toBeGreaterThan(0);
      for (const a of s.actions) expect(en[`action.${a}` as MessageKey]).toBeTruthy();
    }
    expect(ERROR_SPECS.user_rejected.retry).toBe('never_auto');
    expect(ERROR_SPECS.expired_quote.retry).toBe('never_auto');
  });
  it('classifies EIP-1193 and viem errors', () => {
    expect(classifyError({ code: 4001 })).toBe('user_rejected');
    expect(classifyError({ code: 4902 })).toBe('unsupported_network');
    expect(classifyError({ code: 4900 })).toBe('disconnected');
    expect(classifyError({ name: 'TimeoutError' })).toBe('slow_rpc');
    expect(classifyError(new Error('insufficient funds for gas * price + value'))).toBe('insufficient_gas');
    expect(classifyError({ message: 'x', cause: { code: 4001 } })).toBe('user_rejected');
    expect(classifyError(new OmegaError('locked_keys'))).toBe('locked_keys');
    expect(classifyError(null)).toBe('unknown');
  });
  it('translates with params and falls back to English', () => {
    expect(translate('error.unsupportedNetwork.body', { chainId: 1, expected: 'Robinhood Chain' })).toBe('Your wallet is on chain 1. Switch to Robinhood Chain to continue.');
    expect(translate('action.connect', {}, { 'action.dismiss': 'Schließen' })).toBe('Connect wallet');
    expect(placeholderMismatches({ 'error.slowRpc.body': 'Daten: {wrong}' })).toEqual(['error.slowRpc.body']);
  });
  it('copy never says "safe" as a verdict or "quantum-proof"', () => {
    for (const v of Object.values(en)) {
      expect(v).not.toMatch(/quantum-proof/i);
      expect(v).not.toMatch(/^safe$/i);
    }
  });
});

describe('economics go-live state (docs/economics/go-live.md)', () => {
  it('split and buyback flip together with the buyback add-on; rewards also need the rewards add-on and $OMEGA', () => {
    expect(economicsState({ buyback: false, rewards: false }, false)).toEqual({ split: false, buyback: false, rewards: false });
    expect(economicsState({ buyback: true, rewards: false }, false)).toEqual({ split: true, buyback: true, rewards: false });
    expect(economicsState({ buyback: true, rewards: true }, false)).toEqual({ split: true, buyback: true, rewards: false });
    expect(economicsState({ buyback: false, rewards: true }, true)).toEqual({ split: false, buyback: false, rewards: false });
    expect(economicsState({ buyback: true, rewards: true }, true)).toEqual({ split: true, buyback: true, rewards: true });
  });
  it('every state passes the registry rules (Live never with the deployment blocker, never without its contracts)', () => {
    for (const st of [economicsState({ buyback: false, rewards: false }, false), economicsState({ buyback: true, rewards: false }, false), economicsState({ buyback: true, rewards: true }, true)]) {
      const e = economicsEntries(st);
      const reg = FEATURES.map((f) => (f.id === 'weekly-rewards' ? e.rewards : f.id === 'revenue-split' ? e.split : f.id === 'buyback-burn' ? e.buyback : f));
      expect(validateRegistry(reg), JSON.stringify(st)).toEqual([]);
      expect(e.split.availability).toBe(st.split ? 'Live' : 'Launching soon');
      expect(e.buyback.availability).toBe(st.buyback ? 'Live' : 'Launching soon');
      expect(e.rewards.availability).toBe(st.rewards ? 'Live' : 'Launching soon');
    }
  });
});
