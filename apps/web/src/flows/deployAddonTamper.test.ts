/**
 * Round 3 red team, track A: tampering with add-on plans (xchain / privacy formats, `tuple(...)` signatures) on
 * /admin/deploy. Every field that changes what is signed or shown is inside the fingerprint; the rest of
 * `generation` is display-only. Refuted attacks, kept as regressions. Synthetic plan and addresses.
 */
import { describe, expect, it } from 'vitest';
import { encodeFunctionData, keccak256, parseAbiItem, type Hex } from 'viem';
import { computePlanHash, predictCreateAddress, validatePlan, type DeployPlan } from '@omega/chain';
import { preflight, type ChainState } from './deploy.ts';

const DEPLOYER = '0xde91000000000000000000000000000000e2e005';
const REG = predictCreateAddress(DEPLOYER, 0);
const SIG = 'function createPool(tuple(address asset, uint16 vettingFeeBps, address feeSink, address aspPostman, uint128 minDeposit) c) returns (address pool)';
const CODE = ('0x6080' + 'cd'.repeat(30)) as Hex;
const callData = (postman: string) =>
  encodeFunctionData({ abi: [parseAbiItem(SIG.replace(/\btuple\(/g, '('))], args: [{ asset: '0x0000000000000000000000000000000000000000', vettingFeeBps: 0, feeSink: '0x00000000000000000000000000000000000051c0', aspPostman: postman as Hex, minDeposit: 1n }] });

function plan(): DeployPlan {
  const p: DeployPlan = {
    format: 'omega-deploy-plan/1',
    planHash: '0x',
    chainId: 4663,
    deployer: DEPLOYER,
    startNonce: 0,
    config: { file: 'privacy.config.json', sha256: '0x01' },
    build: { solc: '0.8.28', forge: 'f', sourcesHash: '0x02', sourceFiles: 1, scriptsHash: '0x03' },
    roles: { privacyAdmin: '0x0000000000000000000000000000000000000a01' },
    labels: { addresses: {}, bytes32: {} },
    phases: [
      {
        id: 'privacy',
        title: 'Privacy add-on',
        script: 's',
        configSha256: '0x01',
        steps: [
          { index: 0, phase: 'privacy', nonce: 0, kind: 'create', from: DEPLOYER, to: null, data: '0x60806040', value: '0x0', gasUsedOnFork: 1, expectedAddress: REG, contractName: 'PrivacyPoolRegistry', function: null, functionAbi: null, args: [], runtimeCode: { hash: keccak256(CODE), length: 32, mask: [], maskedHash: keccak256(CODE) }, additionalContracts: [], initcodeMatchesArtifact: true, timeDependentData: false, label: 'Create the privacy pool registry contract (PrivacyPoolRegistry)' },
          { index: 1, phase: 'privacy', nonce: 1, kind: 'call', from: DEPLOYER, to: REG, data: callData('0x0000000000000000000000000000000000000a5b'), value: '0x0', gasUsedOnFork: 1, expectedAddress: null, contractName: 'PrivacyPoolRegistry', function: 'createPool((address,uint16,address,address,uint128))', functionAbi: SIG, args: [], runtimeCode: null, additionalContracts: [], initcodeMatchesArtifact: null, timeDependentData: false, label: 'Call createPool on the privacy pool registry' },
        ],
        verification: null,
        notes: [],
        deploymentAfter: {},
        safeActions: [],
      },
    ],
    totals: { steps: 2, gasUsedOnFork: 2 },
    warnings: [],
    generation: { forkAdjustments: [], coreDeployment: 'omega.json', coreDeploymentSha256: '0xaa', generatedAt: 'x' },
  };
  p.planHash = computePlanHash(p);
  return p;
}

const mutate = (f: (p: DeployPlan) => void) => {
  const p = plan();
  f(p);
  return validatePlan(p);
};
const refusedForHash = (r: ReturnType<typeof validatePlan>) => !r.ok && r.problems.some((x) => x.where === 'planHash');

describe('RT3 refuted: add-on plan tampering on /admin/deploy', () => {
  it('the untouched plan validates, tuple signature included', () => {
    expect(validatePlan(plan()).ok).toBe(true);
  });

  it('swapping the ASP postman inside the tuple, the target, the value, the nonce or the label breaks the fingerprint', () => {
    expect(refusedForHash(mutate((p) => (p.phases[0]!.steps[1]!.data = callData('0x000000000000000000000000000000000000bad1'))))).toBe(true);
    expect(refusedForHash(mutate((p) => (p.phases[0]!.steps[1]!.to = '0x000000000000000000000000000000000000bad2')))).toBe(true);
    expect(refusedForHash(mutate((p) => (p.phases[0]!.steps[1]!.value = '0x1')))).toBe(true);
    expect(refusedForHash(mutate((p) => (p.phases[0]!.steps[1]!.label = 'List an asset')))).toBe(true);
    expect(refusedForHash(mutate((p) => (p.phases[0]!.steps[1]!.functionAbi = 'function createPool(tuple(address a, uint16 b, address c, address d, uint128 e) x)')))).toBe(true);
    expect(refusedForHash(mutate((p) => (p.phases[0]!.steps[0]!.runtimeCode!.maskedHash = keccak256('0x01'))))).toBe(true);
    expect(refusedForHash(mutate((p) => (p.labels.addresses['0x0000000000000000000000000000000000000a5b'] = 'your privacy operator')))).toBe(true);
    expect(refusedForHash(mutate((p) => ((p.generation as { forkAdjustments: string[] }).forkAdjustments = ['x'])))).toBe(true);
  });

  it('a signature whose selector does not match the data is refused even with a recomputed fingerprint', () => {
    const p = plan();
    p.phases[0]!.steps[1]!.functionAbi = 'function listAsset(address a)';
    p.planHash = computePlanHash(p);
    const r = validatePlan(p);
    expect(r.ok).toBe(false);
  });

  it('a plan for another chain (e.g. the Ethereum xchain plan, chain 1) is refused by this page', () => {
    const p = plan();
    p.chainId = 1;
    p.planHash = computePlanHash(p);
    const r = validatePlan(p);
    expect(!r.ok && r.problems.some((x) => x.where === 'chainId')).toBe(true);
  });

  it('fields outside the fingerprint (generation.*, except forkAdjustments) change nothing that is signed', () => {
    const p = plan();
    (p.generation as Record<string, unknown>).coreDeploymentSha256 = '0xbb';
    (p.generation as Record<string, unknown>).generatedAt = 'later';
    expect(validatePlan(p).ok).toBe(true);
    expect(computePlanHash(p)).toBe(plan().planHash);
  });

  it('a deployer nonce that moved since the plan was made blocks signing', () => {
    const st: ChainState = { chainId: 4663, account: DEPLOYER, nonceLatest: 1, noncePending: 1, balance: 10n ** 18n, gasPrice: 1n, readAt: 0 };
    expect(preflight(plan(), st, 0).find((c) => c.id === 'nonce')?.ok).toBe(false);
    expect(preflight(plan(), { ...st, account: '0x0000000000000000000000000000000000000bad' }, 0).find((c) => c.id === 'account')?.ok).toBe(false);
  });
});
