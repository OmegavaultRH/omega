/**
 * Round 3 red team, track A (RT3-D-04): the add-on plan generators mark preview plans with "PREVIEW ONLY" (privacy:
 * verifiers from a ceremony DRY RUN, whose toxic waste one machine knew; xchain: a SIMULATED core). The page's red
 * "Test-only plan" banner only matched "TEST ONLY", so such a plan showed no banner at all, only a grey generator
 * warning. Synthetic plan, addresses and values only.
 */
import { describe, expect, it } from 'vitest';
import { computePlanHash, type DeployPlan } from '@omega/chain';
import { testOnlyMarkers } from './deploy.ts';

const DEPLOYER = '0xde91000000000000000000000000000000e2e003';

function plan(warnings: string[], forkAdjustments: string[]): DeployPlan {
  const p: DeployPlan = {
    format: 'omega-deploy-plan/1',
    planHash: '0x',
    chainId: 4663,
    deployer: DEPLOYER,
    startNonce: 0,
    config: { file: 'privacy.config.json', sha256: '0x01' },
    build: { solc: '0.8.28', forge: 'f', sourcesHash: '0x02', sourceFiles: 1, scriptsHash: '0x03' },
    roles: {},
    labels: { addresses: {}, bytes32: {} },
    phases: [],
    totals: { steps: 0, gasUsedOnFork: 0 },
    warnings,
    generation: { forkAdjustments },
  };
  p.planHash = computePlanHash(p);
  return p;
}

describe('RT3-D-04 preview plans get the test-only banner', () => {
  it('privacy plan from a ceremony dry run (exact generator wording)', () => {
    const p = plan(
      ['PREVIEW plan: the verifiers come from a ceremony dry run (one machine played every participant). Do not sign it on mainnet.'],
      ['PREVIEW ONLY: the Groth16 verifiers come from a ceremony DRY RUN (transcript sha256 0xabc); regenerate with the final ceremony directory before signing'],
    );
    expect(testOnlyMarkers(p).length).toBeGreaterThan(0);
  });

  it('xchain plan made against a simulated core (exact generator wording)', () => {
    const p = plan(
      ['PREVIEW plan: the core contracts it points at were simulated on the fork. Do not sign it on mainnet.'],
      ['PREVIEW ONLY: the core deployment was SIMULATED on the local fork (mainnet.config.json, sha256 0x1, synthetic core deployer 0x5afe); regenerate with --core-deployment after the real core deploy'],
    );
    expect(testOnlyMarkers(p).length).toBeGreaterThan(0);
  });

  it('the marker survives even if only the fingerprinted forkAdjustments carry it', () => {
    expect(testOnlyMarkers(plan([], ['PREVIEW ONLY: x'])).length).toBe(1);
    expect(testOnlyMarkers(plan(['TEST-ONLY plan: y'], [])).length).toBe(1);
  });

  it('a real plan has none (ordinary fork adjustments and warnings)', () => {
    const p = plan(
      ['Step 3 (OmegaFeeConfig): its data depends on the block time when the plan was made.'],
      ['ArbSys(0x64).arbChainID() checked on the live RPC (= 4663); the LOCAL fork got a stand-in returning it, because anvil has no ArbOS precompiles', 'deployer balance on the LOCAL fork set to 100 ETH so the scripts can run (real balance: generation.deployerBalanceWei); the page checks the real balance'],
    );
    expect(testOnlyMarkers(p)).toEqual([]);
  });
});
