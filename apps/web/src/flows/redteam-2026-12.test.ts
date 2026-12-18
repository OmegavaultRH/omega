/**
 * Red team 2026-12 regression tests for the web app:
 *  - RT-WEB-01 the transaction sent to the wallet must be exactly the reviewed one (calldata and value too);
 *  - RT-WEB-03 /admin/deploy keeps its "test-only plan" warning, and stripping `generation.forkAdjustments` breaks the fingerprint;
 *  - RT-WEB-04 tampered deploy progress in localStorage cannot skip a step;
 *  - RT-WEB-05 tampered endpoint settings (javascript:, data:, file:) are refused;
 *  - RT-WEB-06 hostile /swap deep links and any-token picker input.
 * Synthetic addresses only.
 */
import { describe, expect, it } from 'vitest';
import { keccak256, type Hex } from 'viem';
import { computePlanHash, predictCreateAddress, validatePlan, type DeployPlan, type SessionBinding } from '@omega/chain';
import type { Material } from '@omega/domain';
import { createJobStore } from '../jobs/jobStore.ts';
import type { KV } from '../lib/persist.ts';
import { authorizeAndSubmit, openReview, txMatchesMaterial, type WalletPort } from './execute.ts';
import { completedCount, emptyProgress, preflight, testOnlyMarkers, type ChainState } from './deploy.ts';
import { SettingsSchema } from '../state/settings.ts';
import { filterPickerTokens, parsePastedAddress, parseSwapLink } from './anyToken.ts';

const kv = (): KV => {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
};
const USER = '0x1111111111111111111111111111111111111111' as const;
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as const;
const DATA = '0x5ae401dc0000000000000000000000000000000000000000000000000000000000000001' as Hex;

describe('RT-WEB-01: the wallet gets exactly the reviewed transaction', () => {
  const reviewed = { chainId: 4663, to: ROUTER, data: DATA, value: 0n };
  const material: Material = { chainId: 4663, from: USER, to: ROUTER, assetId: '4663:native', amountRaw: '1', valueRaw: '0', calldataHash: keccak256(DATA) };
  const port = (calls: unknown[]): WalletPort => {
    const b: SessionBinding = { epoch: 1, chainId: 4663, account: USER };
    return { binding: () => b, send: async (_b, t) => (calls.push(t), `0x${'c'.repeat(64)}` as Hex) };
  };
  const open = () => {
    const jobs = createJobStore(kv(), () => 1_000);
    const rec = openReview(jobs, { kind: 'swap', material, meta: { title: 'Swap', route: '/swap' }, quote: { quoteId: 'q', expiresAt: 60_000 } }, 1_000);
    return { jobs, id: rec.job.id };
  };

  it('different calldata with the same reviewed material is blocked and never reaches the wallet', async () => {
    const { jobs, id } = open();
    const calls: unknown[] = [];
    const swapped = { ...reviewed, data: (DATA.slice(0, -2) + '02') as Hex }; // e.g. a rebuilt plan with a new minimum
    expect(await authorizeAndSubmit(jobs, id, material, swapped, port(calls), () => 2_000)).toMatchObject({ status: 'blocked', code: 'payload_mismatch' });
    expect(calls).toHaveLength(0);
    expect(jobs.get(id)!.job.state).toBe('review');
  });

  it('added native value is blocked', async () => {
    const { jobs, id } = open();
    const calls: unknown[] = [];
    expect(await authorizeAndSubmit(jobs, id, material, { ...reviewed, value: 5n * 10n ** 18n }, port(calls), () => 2_000)).toMatchObject({ status: 'blocked', code: 'payload_mismatch' });
    expect(calls).toHaveLength(0);
  });

  it('the exact reviewed transaction still goes through', async () => {
    const { jobs, id } = open();
    const calls: unknown[] = [];
    expect(await authorizeAndSubmit(jobs, id, material, reviewed, port(calls), () => 2_000)).toMatchObject({ status: 'submitted' });
    expect(calls).toEqual([{ to: ROUTER, data: DATA, value: 0n }]);
  });

  it('material without a calldata hash or value cannot authorize anything (fail closed)', () => {
    const { calldataHash: _c, ...noHash } = material;
    const { valueRaw: _v, ...noValue } = material;
    expect(txMatchesMaterial(reviewed, noHash)).toBe(false);
    expect(txMatchesMaterial(reviewed, noValue)).toBe(false);
    expect(txMatchesMaterial(reviewed, material)).toBe(true);
    expect(txMatchesMaterial({ ...reviewed, to: ROUTER.toUpperCase().replace('0X', '0x') as `0x${string}` }, material)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------ deploy plan

const DEPLOYER = '0xde91000000000000000000000000000000e2e001';
const CODE = ('0x6080' + 'ab'.repeat(40)) as Hex;

function plan(warnings: string[], generation: Record<string, unknown>): DeployPlan {
  const p: DeployPlan = {
    format: 'omega-deploy-plan/1',
    planHash: '0x',
    chainId: 4663,
    deployer: DEPLOYER,
    startNonce: 3,
    config: { file: 'c.json', sha256: '0x01' },
    build: { solc: '0.8.28', forge: 'f', sourcesHash: '0x02', sourceFiles: 1, scriptsHash: '0x03' },
    roles: {},
    labels: { addresses: {}, bytes32: {} },
    phases: [
      {
        id: 'main',
        title: 'Deploy',
        script: 's',
        configSha256: '0x01',
        steps: [0, 1].map((i) => ({ index: i, phase: 'main', nonce: 3 + i, kind: 'create' as const, from: DEPLOYER, to: null, data: '0x60806040', value: '0x0', gasUsedOnFork: 1_000_000, expectedAddress: predictCreateAddress(DEPLOYER, 3 + i), contractName: 'C', function: null, functionAbi: null, args: [], runtimeCode: { hash: keccak256(CODE), length: 42, mask: [], maskedHash: keccak256(CODE) }, additionalContracts: [], initcodeMatchesArtifact: true, timeDependentData: false, label: '' })),
        verification: null,
        notes: [],
        deploymentAfter: {},
        safeActions: [],
      },
    ],
    totals: { steps: 2, gasUsedOnFork: 2_000_000 },
    warnings,
    generation,
  };
  p.planHash = computePlanHash(p);
  return p;
}

describe('RT-WEB-03: test-only deploy plans stay marked; their fork adjustments are inside the fingerprint', () => {
  const W = 'TEST-ONLY plan: --placeholder-role-code gave role addresses placeholder code on the fork. Do not sign this plan on mainnet.';
  const A = 'TEST ONLY: roles.guardian 0x… has no code on the source chain; a 1-byte placeholder was set on the local fork';

  it('stripping generation.forkAdjustments breaks the fingerprint, and the hashed warning still marks the plan', () => {
    const original = plan([W], { forkAdjustments: [A] });
    expect(validatePlan(original).ok).toBe(true);
    const stripped = { ...original, generation: {} };
    expect(validatePlan(stripped).ok).toBe(false); // forkAdjustments are part of the fingerprint (2026-12-15)
    expect(testOnlyMarkers(original).length).toBeGreaterThan(0);
    expect(testOnlyMarkers(stripped)).toEqual([W]);
  });

  it('other generation metadata (timestamps, RPC) stays outside the fingerprint', () => {
    const original = plan([W], { forkAdjustments: [A], generatedAt: 'then' });
    expect(validatePlan({ ...original, generation: { forkAdjustments: [A], generatedAt: 'now' } }).ok).toBe(true);
  });

  it('removing the hashed warning breaks the fingerprint', () => {
    const original = plan([W], { forkAdjustments: [A] });
    expect(validatePlan({ ...original, warnings: [] }).ok).toBe(false);
  });

  it('a hostile generation block (non-array, non-string) neither throws nor hides the hashed marker', () => {
    expect(testOnlyMarkers(plan([W], { forkAdjustments: { length: 1, 0: 'x' } }))).toEqual([W]);
    expect(testOnlyMarkers(plan([], { forkAdjustments: [1, null, 'TEST ONLY: x'] }))).toEqual(['TEST ONLY: x']);
    expect(testOnlyMarkers(plan([], {}))).toEqual([]);
  });
});

describe('RT-WEB-04: tampered deploy progress cannot skip a step', () => {
  it('progress claiming a step is done fails the transaction-count check', () => {
    const p = plan([], {});
    const forged = { ...emptyProgress(p.planHash), steps: { 0: { status: 'done' as const, at: 1 } } };
    const done = completedCount(p, forged);
    expect(done).toBe(1);
    const chain: ChainState = { chainId: 4663, account: DEPLOYER, nonceLatest: 3, noncePending: 3, balance: 10n ** 18n, gasPrice: 10n ** 7n, readAt: 0 };
    const nonce = preflight(p, chain, done).find((c) => c.id === 'nonce')!;
    expect(nonce.ok).toBe(false);
  });
});

describe('RT-WEB-05: endpoint settings refuse non-http schemes', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd', 'ftp://127.0.0.1/', 'http:/x']) {
    it(`apiBaseUrl/localRpcUrl = ${bad.slice(0, 24)}`, () => {
      expect(SettingsSchema.safeParse({ apiBaseUrl: bad }).success).toBe(false);
      expect(SettingsSchema.safeParse({ localRpcUrl: bad }).success).toBe(false);
    });
  }
  it('http(s) endpoints are accepted', () => {
    expect(SettingsSchema.safeParse({ apiBaseUrl: 'https://api.omegavault.tech', localRpcUrl: 'http://127.0.0.1:8545' }).success).toBe(true);
  });
});

describe('RT-WEB-06: hostile /swap deep links and picker input', () => {
  it('drops anything that is not exactly an address, ETH or a plain decimal amount', () => {
    expect(parseSwapLink('?in=<img src=x onerror=alert(1)>&out=javascript:alert(1)&amount=1e18')).toEqual({});
    expect(parseSwapLink('?in=0x%E2%80%AE1111111111111111111111111111111111111111&out=0x2222222222222222222222222222222222222222')).toEqual({ tokenOut: '0x2222222222222222222222222222222222222222' });
    expect(parseSwapLink('?in=0x1111111111111111111111111111111111111111%00&amount=-1')).toEqual({});
    expect(parseSwapLink('?out=ETH')).toEqual({ tokenOut: 'native' }); // ETH can be the output (unwrapped after the swap)
    expect(parseSwapLink('?in=eth&amount=1.5')).toEqual({ tokenIn: 'native', amount: '1.5' });
    expect(parseSwapLink('?amount=' + '9'.repeat(31))).toEqual({});
  });

  it('pasted addresses with zero-width, RTL override or full-width digits are refused', () => {
    expect(parsePastedAddress('0x​1111111111111111111111111111111111111111')).toBeNull();
    expect(parsePastedAddress('‮0x1111111111111111111111111111111111111111')).toBeNull();
    expect(parsePastedAddress('0x111111111111111111111111111111111111111１')).toBeNull();
    expect(parsePastedAddress('  0x1111111111111111111111111111111111111111\n')).toBe('0x1111111111111111111111111111111111111111');
  });

  it('search over 5,000 tokens stays fast (picker with a hostile, very long list)', () => {
    const list = Array.from({ length: 5_000 }, (_, i) => ({
      asset: { chainId: 4663, address: `0x${i.toString(16).padStart(40, '0')}`, standard: 'erc20', symbol: `T${i}`, name: `Token ${i}`, decimals: 18, verification: 'unverified' },
      origin: 'recent_pool' as const,
      issues: [],
    })) as unknown as Parameters<typeof filterPickerTokens>[0];
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) filterPickerTokens(list, `t${i}`);
    expect(performance.now() - t0).toBeLessThan(1_000);
  });
});

describe('RT-WEB-07: the production CSP allows the API the app is configured to use', () => {
  it('production without VITE_API_ORIGIN still allows the default API (and nothing local)', async () => {
    const { apiOriginFor, buildCsp, DEFAULT_API_ORIGIN } = await import('../../csp.config.ts');
    const csp = buildCsp('production', apiOriginFor('production', {}));
    expect(csp).toMatch(new RegExp(`connect-src [^;]*${DEFAULT_API_ORIGIN.replace(/\./g, '\\.')}`));
    expect(csp).not.toContain('127.0.0.1');
    expect(apiOriginFor('production', { VITE_API_BASE_URL: 'https://api.example.org/v1' })).toBe('https://api.example.org');
    expect(apiOriginFor('production', { VITE_API_ORIGIN: 'https://o.example' })).toBe('https://o.example');
    expect(apiOriginFor('devnet', {})).toBeUndefined();
    // a hostile env value cannot add directives
    expect(buildCsp('production', apiOriginFor('production', { VITE_API_BASE_URL: 'https://a.example/v1; script-src *' }))).not.toContain('script-src *');
  });
});
