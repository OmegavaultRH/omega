/**
 * Security audit PoC (2026-12-18): /admin/deploy sends plan steps without a chainId binding. Chain-1 plans are now
 * signed by the same deployer as the 4663 plans, so the same nonce exists on both chains. The page checks the wallet's
 * chain (preflight) and then awaits eth_estimateGas and the wallet prompt; a network switch in that window (or a
 * WalletConnect wallet whose active chain differs) signs the step on the other chain. Fixed: sendStep re-reads the
 * chain right before the prompt and binds chainId; the test now asserts that.
 */
import { describe, expect, it } from 'vitest';
import { keccak256, type Hex } from 'viem';
import { computePlanHash, predictCreateAddress, type DeployPlan } from '@omega/chain';
import { sendStep, txRequest, type Rpc } from './deploy.ts';

const DEPLOYER = '0xde91000000000000000000000000000000e2e001';
const CODE = ('0x6080' + 'ab'.repeat(40)) as Hex;
const C0 = predictCreateAddress(DEPLOYER, 3);

function plan(chainId: number): DeployPlan {
  const p = {
    format: 'omega-deploy-plan/1',
    planHash: '0x',
    chainId,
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
        steps: [{ index: 0, phase: 'main', nonce: 3, kind: 'create', from: DEPLOYER, to: null, data: '0x60806040', value: '0x0', gasUsedOnFork: 1_000_000, expectedAddress: C0, contractName: 'FeeCollector', function: null, functionAbi: null, args: [], runtimeCode: { hash: keccak256(CODE), length: 42, mask: [], maskedHash: keccak256(CODE) }, additionalContracts: [], initcodeMatchesArtifact: true, timeDependentData: false, label: '' }],
        verification: null,
        notes: [],
        deploymentAfter: {},
        safeActions: [],
      },
    ],
    totals: { steps: 1, gasUsedOnFork: 1_000_000 },
    warnings: [],
    generation: {},
  } as unknown as DeployPlan;
  p.planHash = computePlanHash(p);
  return p;
}

describe('AUDIT-L3 deploy steps are not bound to the plan chain', () => {
  it('txRequest has no chainId field, for a 4663 plan and for a chain-1 plan', () => {
    expect(txRequest(plan(4663), plan(4663).phases[0]!.steps[0]!)).not.toHaveProperty('chainId');
    expect(txRequest(plan(1), plan(1).phases[0]!.steps[0]!)).not.toHaveProperty('chainId');
  });

  it('sendStep forwards the step to whatever chain the wallet is on at prompt time', async () => {
    const p = plan(4663);
    let walletChain = 4663;
    const sent: unknown[] = [];
    const rpc: Rpc = {
      request: async ({ method, params }: { method: string; params?: unknown[] }) => {
        if (method === 'eth_chainId') return `0x${walletChain.toString(16)}`;
        if (method === 'eth_sendTransaction') {
          sent.push({ chain: walletChain, tx: params![0] });
          return `0x${'11'.repeat(32)}`;
        }
        throw new Error(method);
      },
    } as unknown as Rpc;
    // Preflight saw 4663; the user switches to Ethereum before the wallet prompt: nothing is sent.
    walletChain = 1;
    await expect(sendStep(rpc, p, p.phases[0]!.steps[0]!, 1_200_000n)).rejects.toThrow(/Nothing was sent/);
    expect(sent).toHaveLength(0);
    // On the right chain the request carries the plan's chainId.
    walletChain = 4663;
    await sendStep(rpc, p, p.phases[0]!.steps[0]!, 1_200_000n);
    expect((sent[0] as { tx: Record<string, string> }).tx.chainId).toBe('0x1237');
  });
});
