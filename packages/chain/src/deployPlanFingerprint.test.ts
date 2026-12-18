/**
 * L3: the /admin/deploy Sign button unlocks only for the exact fingerprint plan.mjs prints, and every plan-file
 * address name is shown with its raw address and a "from plan" tag. Both sides use deployPlan.ts, so the page and the
 * generator agree on the hash; this file checks that against real generated plans and the generator sources.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { computePlanHash, describeStep, fingerprintMatches, planFingerprintLine, predictCreateAddress, validatePlan, type DeployPlan, type PlanStep } from './deployPlan.ts';
import { configAddressBook, displayLabels, FROM_PLAN_TAG, labelAddress, labelText } from './deployPlanLabels.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PLANS = path.join(ROOT, 'contracts/deployments/plans');
const SCRIPTS = path.join(ROOT, 'contracts/script/deploy');
const generated = readdirSync(PLANS)
  .filter((f) => f.endsWith('.json'))
  .map((f) => ({ f, plan: JSON.parse(readFileSync(path.join(PLANS, f), 'utf8')) as DeployPlan }));

describe('plan fingerprint: page and plan.mjs agree', () => {
  it('has at least one generated plan to check', () => expect(generated.length).toBeGreaterThan(0));

  for (const { f, plan } of generated) {
    it(`${f}: the stored planHash is computePlanHash, printed as plan.mjs prints it, and unlocks`, () => {
      expect(validatePlan(plan, { chainId: plan.chainId }).ok).toBe(true);
      const h = computePlanHash(plan);
      expect(h).toMatch(/^0x[0-9a-f]{64}$/);
      expect(plan.planHash).toBe(h);
      expect(planFingerprintLine(plan)).toBe(`fingerprint ${h}`);
      expect(fingerprintMatches(plan, h)).toBe(true);
      expect(fingerprintMatches(plan, `${h}\n`)).toBe(true); // copied with the line break
    });

    it(`${f}: anything but the exact full fingerprint stays locked`, () => {
      const h = computePlanHash(plan);
      const flip = (c: string) => (c === '0' ? '1' : '0');
      for (const bad of ['', '0x', h.slice(0, 10), h.slice(0, -1), h.slice(2), h.toUpperCase(), `0x${h.slice(2).toUpperCase()}`, `fingerprint ${h}`, `${h}0`, h.slice(0, -1) + flip(h.at(-1)!), `${h.slice(0, 33)} ${h.slice(33)}`]) {
        expect(fingerprintMatches(plan, bad), JSON.stringify(bad)).toBe(false);
      }
      // A plan whose content changed after the fingerprint was printed: the old fingerprint no longer unlocks.
      const changed = structuredClone(plan);
      changed.startNonce += 1;
      expect(fingerprintMatches(changed, h)).toBe(false);
      // The plan's own planHash field must be the canonical value too (no case-only variant).
      expect(fingerprintMatches({ ...plan, planHash: `0x${h.slice(2).toUpperCase()}` }, h)).toBe(false);
    });
  }

  it('plan.mjs prints the fingerprint with the shared helper, and every generator stores computePlanHash', () => {
    const main = readFileSync(path.join(SCRIPTS, 'plan.mjs'), 'utf8');
    const imp = main.match(/import\s*\{([^}]*)\}\s*from\s*'\.\.\/\.\.\/\.\.\/packages\/chain\/src\/deployPlan\.ts'/);
    expect(imp?.[1]).toMatch(/\bplanFingerprintLine\b/);
    expect(imp?.[1]).toMatch(/\bcomputePlanHash\b/);
    const printed = main.split('\n').filter((l) => /console\.log\(.*fingerprint/i.test(l) && !/Paste the fingerprint/.test(l));
    expect(printed.length).toBeGreaterThanOrEqual(5);
    for (const l of printed) expect(l).toMatch(/planFingerprintLine\(/);
    expect(main).not.toMatch(/fingerprint \$\{[^}]*planHash\}/);
    for (const f of readdirSync(SCRIPTS).filter((x) => /^plan.*\.mjs$/.test(x))) {
      const src = readFileSync(path.join(SCRIPTS, f), 'utf8');
      if (!/planHash: '0x'/.test(src)) continue;
      expect(src, f).toMatch(/plan\.planHash = computePlanHash\(plan\);/);
      expect(src, f).toMatch(/from '\.\.\/\.\.\/\.\.\/packages\/chain\/src\/deployPlan\.ts'/);
    }
  });
});

// ------------------------------------------------------------------------------------------------ label provenance

const DEPLOYER = '0x000000000000000000000000000000000000dE91';
const ATTACKER = '0xbad0000000000000000000000000000000000bad';
const KNOWN = '0x5afe00000000000000000000000000000000d001';

function synthetic(): DeployPlan {
  const c0 = predictCreateAddress(DEPLOYER, 0);
  const rc = { hash: '0x01', length: 1, mask: [], maskedHash: '0x01' };
  const create: PlanStep = { index: 0, phase: 'main', nonce: 0, kind: 'create', from: DEPLOYER, to: null, data: '0x6080', value: '0x0', gasUsedOnFork: 1, expectedAddress: c0, contractName: 'FeeCollector', function: null, functionAbi: null, args: [], runtimeCode: rc, additionalContracts: [], initcodeMatchesArtifact: true, timeDependentData: false, label: '' };
  // grantRole(bytes32(0), ATTACKER) on c0
  const data = `0x2f2ff15d${'00'.repeat(32)}${'00'.repeat(12)}${ATTACKER.slice(2).toLowerCase()}` as const;
  const call: PlanStep = { ...create, index: 1, nonce: 1, kind: 'call', to: c0, data, expectedAddress: null, function: 'grantRole(bytes32 role, address account)', functionAbi: 'function grantRole(bytes32 role, address account)', runtimeCode: null, initcodeMatchesArtifact: null };
  return {
    format: 'omega-deploy-plan/1',
    planHash: '0x',
    chainId: 31337,
    deployer: DEPLOYER,
    startNonce: 0,
    config: { file: 't.json', sha256: '0x01' },
    build: { solc: 'x', forge: 'x', sourcesHash: '0x02', sourceFiles: 1, scriptsHash: '0x03' },
    roles: {},
    labels: { addresses: { [ATTACKER]: 'roles.admin (multisig)', [KNOWN]: 'something else', [c0.toLowerCase()]: 'treasury (new)' }, bytes32: {} },
    phases: [{ id: 'main', title: 'Deploy', script: 'x', configSha256: '0x01', steps: [create, call], verification: null, notes: [], deploymentAfter: {}, safeActions: [] }],
    totals: { steps: 2, gasUsedOnFork: 2 },
    warnings: [],
    generation: {},
  } as DeployPlan;
}

describe('plan label provenance', () => {
  const plan = synthetic();
  const c0 = plan.phases[0]!.steps[0]!.expectedAddress!;
  const book = { [KNOWN]: 'omega feeConfig' };

  it('plan-file names are tagged; config, created, wallet and zero are not', () => {
    expect(labelAddress(ATTACKER, plan, book)).toEqual({ address: getAddress(ATTACKER), label: 'roles.admin (multisig)', source: 'plan' });
    expect(labelAddress(KNOWN, plan, book)).toEqual({ address: getAddress(KNOWN), label: 'omega feeConfig', source: 'config' }); // the book wins over the plan
    expect(labelAddress(c0, plan, book)).toMatchObject({ label: 'new fee collector (step 1)', source: 'created' }); // derived, not the plan's "treasury (new)"
    expect(labelAddress(DEPLOYER, plan, book).source).toBe('wallet');
    expect(labelAddress('0x0000000000000000000000000000000000000000', plan, book).source).toBe('zero');
    expect(labelAddress('0x1111111111111111111111111111111111111111', plan, book)).toMatchObject({ label: null, source: 'none' });
  });

  it('text form always carries the raw address, and the tag for plan names', () => {
    expect(labelText(labelAddress(ATTACKER, plan, book))).toBe(`roles.admin (multisig) [${FROM_PLAN_TAG}] ${getAddress(ATTACKER)}`);
    expect(labelText(labelAddress(KNOWN, plan, book))).toBe(`omega feeConfig ${getAddress(KNOWN)}`);
    const shown = displayLabels(plan, book);
    for (const [a, text] of Object.entries(shown.labels.addresses)) expect(text).toContain(getAddress(a));
    const d = describeStep(plan.phases[0]!.steps[1]!, shown);
    expect(d).toContain(getAddress(ATTACKER));
    expect(d).toContain(`[${FROM_PLAN_TAG}]`);
    expect(d).not.toContain('treasury (new)');
  });

  it('the app address book holds chain config and generated deployments only', () => {
    const b = configAddressBook(4663);
    expect(b['0x0bd7d308f8e1639fab988df18a8011f41eacad73']).toBe('weth');
    for (const k of Object.keys(b)) expect(k).toMatch(/^0x[0-9a-f]{40}$/);
    expect(configAddressBook(31337)).toEqual({});
  });
});
