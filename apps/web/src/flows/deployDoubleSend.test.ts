/**
 * Arbitrum, 2026-12-22: one step was sent twice (the second time with the next transaction number), which moved every
 * later contract address and stopped the plan. sendStep now refuses when the account's count, pending included, is not
 * the step's number, so a step that was already sent is never signed again.
 */
import { describe, expect, it } from 'vitest';
import { keccak256, type Hex } from 'viem';
import { computePlanHash, type DeployPlan } from '@omega/chain';
import { sendStep, type Rpc } from './deploy.ts';

const DEPLOYER = '0xde91000000000000000000000000000000e2e001';
const TARGET = '0x00000000000000000000000000000000000c0ffe';

function plan(): DeployPlan {
  const p = {
    format: 'omega-deploy-plan/1',
    planHash: '0x',
    chainId: 42161,
    deployer: DEPLOYER,
    startNonce: 22,
    config: { file: 'c.json', sha256: '0x01' },
    build: { solc: '0.8.28', forge: 'f', sourcesHash: '0x02', sourceFiles: 1, scriptsHash: '0x03' },
    roles: {},
    labels: { addresses: {}, bytes32: {} },
    phases: [
      {
        id: 'remote',
        title: 'Deploy',
        script: 's',
        configSha256: '0x01',
        steps: [{ index: 0, phase: 'remote', nonce: 22, kind: 'call', from: DEPLOYER, to: TARGET, data: '0x2f2ff15d', value: '0x0', gasUsedOnFork: 50_000, expectedAddress: null, contractName: 'OmegaSwapFeeAdapter', function: null, functionAbi: null, args: [], runtimeCode: null, additionalContracts: [], initcodeMatchesArtifact: null, timeDependentData: false, label: '' }],
        verification: null,
        notes: [],
        deploymentAfter: {},
        safeActions: [],
      },
    ],
    totals: { steps: 1, gasUsedOnFork: 50_000 },
    warnings: [],
    generation: {},
  } as unknown as DeployPlan;
  p.planHash = computePlanHash(p);
  return p;
}

function wallet(pendingCount: number) {
  const sent: unknown[] = [];
  const rpc: Rpc = {
    request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      if (method === 'eth_chainId') return '0xa4b1';
      if (method === 'eth_getTransactionCount') {
        expect(params).toEqual([DEPLOYER, 'pending']);
        return `0x${pendingCount.toString(16)}`;
      }
      if (method === 'eth_sendTransaction') {
        sent.push(params![0]);
        return `0x${'11'.repeat(32)}`;
      }
      throw new Error(method);
    },
  } as unknown as Rpc;
  return { rpc, sent };
}

describe('a deploy step is never sent twice', () => {
  it('refuses when the step number was already used (pending included)', async () => {
    const p = plan();
    const w = wallet(23);
    await expect(sendStep(w.rpc, p, p.phases[0]!.steps[0]!, 80_000n)).rejects.toThrow(/already sent for it.*Nothing was sent/);
    expect(w.sent).toHaveLength(0);
  });

  it('sends when the count is the step number', async () => {
    const p = plan();
    const w = wallet(22);
    await sendStep(w.rpc, p, p.phases[0]!.steps[0]!, 80_000n);
    expect(w.sent).toHaveLength(1);
    expect((w.sent[0] as Record<string, string>).nonce).toBe('0x16');
  });
});
