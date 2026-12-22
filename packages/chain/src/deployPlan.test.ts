import { describe, expect, it } from 'vitest';
import { encodeFunctionData, keccak256, parseAbi, toBytes, type Hex } from 'viem';
import {
  buildDeploymentsFile,
  canonicalJson,
  checkRuntimeCode,
  computePlanHash,
  DeploymentsFileSchema,
  deploymentsTsSource,
  deploySafeBatchJson,
  deploymentsFileName,
  describeStep,
  finalRoleGrants,
  maskedCodeHash,
  predictCreateAddress,
  roleWarnings,
  validatePlan,
  type DeployPlan,
  type PlanStep,
} from './deployPlan.ts';
import { omegaDeployment, omegaDeploymentMap } from './deployments.ts';
import { OMEGA_FEE_CONFIG_DEPLOYMENTS } from './fees.ts';

// Synthetic addresses only (no keys, no funds).
const DEPLOYER = '0x000000000000000000000000000000000000dE91';
const ADMIN = '0x5afe00000000000000000000000000000000d001';
const PAUSER = '0x5afe00000000000000000000000000000000d004';
const ABI = parseAbi(['function grantRole(bytes32 role, address account)', 'function renounceRole(bytes32 role)', 'function bindRouter(address router)']);
const PAUSER_ROLE = keccak256(toBytes('PAUSER_ROLE'));
const CODE = ('0x6080' + '00'.repeat(30) + '1111111111111111111111111111111111111111111111111111111111111111' + 'fe') as Hex;
const MASK: [number, number][] = [[32, 32]];

function plan(): DeployPlan {
  const c0 = predictCreateAddress(DEPLOYER, 7);
  const c1 = predictCreateAddress(DEPLOYER, 8);
  const rc = { hash: keccak256(CODE), length: (CODE.length - 2) / 2, mask: MASK, maskedHash: maskedCodeHash(CODE, MASK) };
  const create = (i: number, addr: string, name: string): PlanStep => ({ index: i, phase: 'main', nonce: 7 + i, kind: 'create', from: DEPLOYER, to: null, data: '0x6080', value: '0x0', gasUsedOnFork: 100_000, expectedAddress: addr, contractName: name, function: null, functionAbi: null, args: [], runtimeCode: rc, additionalContracts: [], initcodeMatchesArtifact: true, timeDependentData: false, label: '' });
  const call = (i: number, to: string, name: string, fn: string, data: Hex): PlanStep => ({ index: i, phase: 'main', nonce: 7 + i, kind: 'call', from: DEPLOYER, to, data, value: '0x0', gasUsedOnFork: 30_000, expectedAddress: null, contractName: name, function: fn, functionAbi: `function ${fn}`, args: [], runtimeCode: null, additionalContracts: [], initcodeMatchesArtifact: null, timeDependentData: false, label: '' });
  const steps = [
    create(0, c0, 'OmegaFeeConfig'),
    create(1, c1, 'FeeCollector'),
    call(2, c1, 'FeeCollector', 'bindRouter(address router)', encodeFunctionData({ abi: ABI, functionName: 'bindRouter', args: [c0] })),
    call(3, c1, 'FeeCollector', 'grantRole(bytes32 role, address account)', encodeFunctionData({ abi: ABI, functionName: 'grantRole', args: [PAUSER_ROLE, PAUSER] })),
    call(4, c1, 'FeeCollector', 'grantRole(bytes32 role, address account)', encodeFunctionData({ abi: ABI, functionName: 'grantRole', args: ['0x' + '00'.repeat(32) as Hex, ADMIN] })),
    call(5, c1, 'FeeCollector', 'renounceRole(bytes32 role)', encodeFunctionData({ abi: ABI, functionName: 'renounceRole', args: ['0x' + '00'.repeat(32) as Hex] })),
  ];
  const p: DeployPlan = {
    format: 'omega-deploy-plan/1',
    planHash: '0x',
    chainId: 4663,
    deployer: DEPLOYER,
    startNonce: 7,
    config: { file: 'test.json', sha256: '0x01' },
    build: { solc: '0.8.28', forge: 'forge test', sourcesHash: '0x02', sourceFiles: 1, scriptsHash: '0x03' },
    roles: { admin: ADMIN, pauser: PAUSER },
    labels: { addresses: { [ADMIN.toLowerCase()]: 'roles.admin (multisig)', [PAUSER.toLowerCase()]: 'roles.pauser (multisig)', [c0.toLowerCase()]: 'feeConfig (new)' }, bytes32: { [PAUSER_ROLE]: 'PAUSER_ROLE' } },
    phases: [{ id: 'main', title: 'Deploy', script: 'x', configSha256: '0x01', steps, verification: null, notes: [], deploymentAfter: { chainId: 4663, deployer: DEPLOYER, feeConfig: c0, feeCollector: c1, burnVerifier: '0x0000000000000000000000000000000000000000' }, safeActions: [{ safeRole: 'admin', safe: ADMIN, to: c1, value: '0', data: '0x1234', summary: 'ADMIN multisig: bind' }] }],
    totals: { steps: steps.length, gasUsedOnFork: 2 * 100_000 + 4 * 30_000 },
    warnings: [],
    generation: { generatedAt: 'now' },
  };
  p.planHash = computePlanHash(p);
  return p;
}

describe('deploy plan', () => {
  it('canonical JSON sorts keys and ignores generation in the fingerprint, except forkAdjustments', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    const p = plan();
    expect(computePlanHash({ ...p, generation: { other: true } })).toBe(p.planHash);
    expect(validatePlan(JSON.parse(JSON.stringify(p))).ok).toBe(true);
    // absent and empty forkAdjustments hash the same; any adjustment changes the fingerprint
    expect(computePlanHash({ ...p, generation: { forkAdjustments: [] } })).toBe(p.planHash);
    const tweaked = computePlanHash({ ...p, generation: { forkAdjustments: ['deployer balance on the LOCAL fork set to 100 ETH'] } });
    expect(tweaked).not.toBe(p.planHash);
    expect(computePlanHash({ ...p, generation: { forkAdjustments: ['deployer balance on the LOCAL fork set to 99 ETH'] } })).not.toBe(tweaked);
    expect(validatePlan({ ...p, generation: { forkAdjustments: ['x'] } }).ok).toBe(false);
  });

  it('refuses altered data, wrong predictions, nonce gaps, other chains', () => {
    const tampered = plan();
    tampered.phases[0]!.steps[3]!.data = tampered.phases[0]!.steps[3]!.data.replace(/d004$/, 'beef');
    const r1 = validatePlan(tampered);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.problems.map((x) => x.where)).toContain('planHash');

    const wrongAddr = plan();
    wrongAddr.phases[0]!.steps[0]!.expectedAddress = PAUSER;
    wrongAddr.planHash = computePlanHash(wrongAddr); // even with a matching fingerprint
    const r2 = validatePlan(wrongAddr);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.problems.some((x) => /predicted address/.test(x.problem))).toBe(true);

    const gap = plan();
    gap.phases[0]!.steps[2]!.nonce = 99;
    gap.planHash = computePlanHash(gap);
    const r3 = validatePlan(gap);
    expect(r3.ok).toBe(false);

    const badCall = plan();
    badCall.phases[0]!.steps[2]!.functionAbi = 'function grantRole(bytes32 role, address account)';
    badCall.planHash = computePlanHash(badCall);
    const r4 = validatePlan(badCall);
    expect(r4.ok).toBe(false);

    expect(validatePlan(plan(), { chainId: 1 }).ok).toBe(false);
    expect(validatePlan({ format: 'nope' }).ok).toBe(false);
  });

  it('describes steps in plain language from the data', () => {
    const p = plan();
    const s = p.phases[0]!.steps;
    expect(describeStep(s[0]!, p)).toBe('Create the fee settings contract (OmegaFeeConfig)');
    expect(describeStep(s[2]!, p)).toBe('Connect the fee collector to feeConfig (new) (one time, cannot be changed later)');
    expect(describeStep(s[3]!, p)).toBe('Give the pauser role on the fee collector to roles.pauser (multisig)');
    expect(describeStep(s[5]!, p)).toBe('Give up your temporary admin role on the fee collector');
  });

  it('simulates final role holders and warns about the deployer / zero roles', () => {
    const p = plan();
    const g = finalRoleGrants(p);
    expect(g.map((x) => [x.roleName, x.holder.toLowerCase()])).toEqual([
      ['pauser', PAUSER.toLowerCase()],
      ['admin', ADMIN.toLowerCase()],
    ]);
    expect(roleWarnings(p)).toEqual([]);
    const bad = plan();
    bad.roles = { ...bad.roles, pauser: DEPLOYER, admin: '0x0000000000000000000000000000000000000000' };
    const w = roleWarnings(bad).map((x) => x.text);
    expect(w.some((t) => /pauser is your deployer wallet/.test(t))).toBe(true);
    expect(w.some((t) => /admin is the zero address/.test(t))).toBe(true);
  });

  it('masks time-dependent immutables when comparing code', () => {
    const rc = plan().phases[0]!.steps[0]!.runtimeCode!;
    expect(checkRuntimeCode(CODE, rc).ok).toBe(true);
    const otherImmutable = CODE.replace('1111111111111111111111111111111111111111111111111111111111111111', '22'.repeat(32)) as Hex;
    expect(checkRuntimeCode(otherImmutable, rc).ok).toBe(true);
    const otherCode = ('0x6081' + CODE.slice(6)) as Hex;
    expect(checkRuntimeCode(otherCode, rc).ok).toBe(false);
    expect(checkRuntimeCode('0x', rc).ok).toBe(false);
  });

  it('builds the Safe batch and the deployments file + generated TS', () => {
    const p = plan();
    const batch = JSON.parse(deploySafeBatchJson(4663, ADMIN, p.phases[0]!.safeActions, 1));
    expect(batch).toMatchObject({ version: '1.0', chainId: '4663', transactions: [{ value: '0', data: '0x1234' }] });
    const f = buildDeploymentsFile(p, [{ step: 1, nonce: 7, hash: '0x' + 'ab'.repeat(32), block: 5, label: 'x', contractAddress: null }], '2026-12-15T00:00:00.000Z');
    expect(DeploymentsFileSchema.safeParse(f).success).toBe(true);
    expect(Object.keys(f.contracts)).toEqual(['feeConfig', 'feeCollector', 'burnVerifier']);
    const ts = deploymentsTsSource(f);
    expect(ts).toContain('export const DEPLOYMENTS_4663');
    expect(ts).not.toContain('burnVerifier'); // zero addresses are dropped
  });

  it('registers exactly the real 4663 deployment (from contracts/deployments/4663/omega.json), and nothing guessed', () => {
    // Live core deployment, plan 0xe5ce27c7…6ea1e9 (signed by the founder 2026-12-15).
    expect(omegaDeployment(4663, 'feeConfig')).toBe('0x63380b032F05Cfe174beb0e70C843870C8F67aD2');
    expect(omegaDeployment(4663, 'feeCollector')).toBe('0x94A4c869f80da278305D91D6D46985E10A89CD82');
    expect(omegaDeployment(4663, 'vaultFactory')).toBe('0x7F9886a33174c28678Ada1AAc27CB648c80aa331');
    expect(omegaDeployment(4663, 'universalSwapAdapter')).toBe('0xdD17F1512e0613557eC0df630fC0ecFc8C747250');
    // Base (8453, 2026-12-21) and Arbitrum One (42161, 2026-12-22): their fee tables. Same deployer, same nonce, same
    // address on both (contracts/deployments/<chainId>/omega.json).
    expect(omegaDeploymentMap('feeConfig')).toEqual({ 4663: '0x63380b032F05Cfe174beb0e70C843870C8F67aD2', 8453: '0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2', 42161: '0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2' });
    expect(OMEGA_FEE_CONFIG_DEPLOYMENTS).toEqual({ 4663: '0x63380b032F05Cfe174beb0e70C843870C8F67aD2', 8453: '0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2', 42161: '0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2' });
    // Deferred parts are not deployed: zero / missing keys read as undefined, never as an address.
    // Rewards add-on (Plan B, contracts/deployments/4663/rewards.json).
    expect(omegaDeployment(4663, 'eligibilityAdapter')).toBe('0x7BEF6f9788d7A5C14b8C03c09d3B4dFEA30aCA05');
    // Economics add-on (Plan A, signed by the founder 2026-12-19, contracts/deployments/4663/economics.json).
    expect(omegaDeployment(4663, 'buybackExecutor')).toBe('0xAa22377DF1B3d715721e63a7213876aC79917af6');
    expect(omegaDeployment(4663, 'burnVerifier')).toBe('0x2289e5Ce0bDF0D4aACf1b0A577841ed8173aE401');
    // Privacy add-on, plan 0x2959e5ec…ddf077 (signed by the founder 2026-12-17, contracts/deployments/4663/privacy.json).
    expect(omegaDeployment(4663, 'privacyPoolRegistry')).toBe('0x45FEbFAE74530c2AC1bf13e59E1DD10dE5e22622');
    expect(omegaDeployment(4663, 'privacyPoolEth')).toBe('0x1F9Fc585dafAD327484F8ce517f98cCDb23215E4');
    expect(omegaDeployment(4663, 'shieldedSwapAdapter')).toBe('0x672B81EECe0eC6dE9b9aa3C4fcE315b5Df141d92');
    // No fee table key on Ethereum (it has l1FeeConfig) or the testnet.
    expect(omegaDeployment(1, 'feeConfig')).toBeUndefined();
    expect(omegaDeployment(46630, 'feeConfig')).toBeUndefined();
  });

  it('the second vault factory plan (PR #57) is valid and names its own deployments file', async () => {
    const { readFileSync } = await import('node:fs');
    const url = new URL('../../../contracts/deployments/plans/plan-vaultfactory-4663-0x9E698A48-88.json', import.meta.url);
    const r = validatePlan(JSON.parse(readFileSync(url, 'utf8')));
    expect(r.ok ? [] : r.problems).toEqual([]);
    if (!r.ok) return;
    const plan = r.plan;
    expect(plan.chainId).toBe(4663);
    expect(plan.phases.map((p) => p.id)).toEqual(['vaultfactory']);
    expect(plan.totals.steps).toBe(1);
    expect(deploymentsFileName(plan)).toBe('vaultfactory.json');
  });
});

describe('Ethereum fee-contract plan (plan.mjs --ethereum)', () => {
  it('the committed chain-1 plan validates for chain 1 only, and its fingerprint re-derives', async () => {
    const { readFileSync } = await import('node:fs');
    const raw = JSON.parse(readFileSync(new URL('../../../contracts/deployments/plans/plan-ethereum-1-0x9E698A48-0.json', import.meta.url), 'utf8'));
    const v = validatePlan(raw, { chainId: 1 });
    expect(v.ok).toBe(true);
    expect(validatePlan(raw).ok).toBe(false);
    expect(computePlanHash(raw)).toBe(raw.planHash);
    expect(raw.phases.map((p: { id: string }) => p.id)).toEqual(['ethereum']);
    expect(raw.roles).toEqual({ feeOwner: '0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c', feeGuardian: '0x887e7671Bc6eFF92fC48B96E36cc80E06f4be539' });
  });
});
