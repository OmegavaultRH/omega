import { describe, expect, it } from 'vitest';
import { keccak256, numberToHex, type Hex } from 'viem';
import { computePlanHash, predictCreateAddress, type DeployPlan } from '@omega/chain';
import { confirmStep, fmtEth, preflight, runVerification, StopError, txRequest, type ChainState, type Rpc } from './deploy.ts';

// Synthetic addresses only.
const DEPLOYER = '0xde91000000000000000000000000000000e2e001';
const CODE = ('0x6080' + 'ab'.repeat(40)) as Hex;
const C0 = predictCreateAddress(DEPLOYER, 3);

function plan(): DeployPlan {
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
        steps: [{ index: 0, phase: 'main', nonce: 3, kind: 'create', from: DEPLOYER, to: null, data: '0x60806040', value: '0x0', gasUsedOnFork: 1_000_000, expectedAddress: C0, contractName: 'FeeCollector', function: null, functionAbi: null, args: [], runtimeCode: { hash: keccak256(CODE), length: 42, mask: [], maskedHash: keccak256(CODE) }, additionalContracts: [], initcodeMatchesArtifact: true, timeDependentData: false, label: '' }],
        verification: {
          script: 'v',
          forkPassed: 2,
          forkFailed: 0,
          checks: [
            { label: 'PASS owner', reads: [{ from: null, to: C0, data: '0x8da5cb5b', expectOk: true, expectOutput: '0x01', signature: 'owner()', target: 'deployed', dynamic: false }] },
            { label: 'PASS eta', reads: [{ from: null, to: C0, data: '0x11111111', expectOk: true, expectOutput: '0x05', signature: 'eta()', target: 'deployed', dynamic: true }] },
            { label: 'PASS ext', reads: [{ from: null, to: DEPLOYER, data: '0x22222222', expectOk: true, expectOutput: '0x07', signature: 'x()', target: 'external', dynamic: false }] },
          ],
        },
        notes: [],
        deploymentAfter: {},
        safeActions: [],
      },
    ],
    totals: { steps: 1, gasUsedOnFork: 1_000_000 },
    warnings: [],
    generation: {},
  };
  p.planHash = computePlanHash(p);
  return p;
}

const st = (o: Partial<ChainState>): ChainState => ({ chainId: 4663, account: DEPLOYER, nonceLatest: 3, noncePending: 3, balance: 10n ** 18n, gasPrice: 10n ** 7n, readAt: 0, ...o });
const fake = (answers: Record<string, unknown>): Rpc => ({ request: async ({ method, params }) => {
  const k = method === 'eth_call' ? `eth_call:${(params as [{ data: string }])[0].data}` : method;
  const v = answers[k];
  if (v instanceof Error) throw v;
  return v;
} });

describe('deploy engine', () => {
  it('preflight: chain, account, nonce, balance', () => {
    const p = plan();
    expect(preflight(p, st({}), 0).every((c) => c.ok)).toBe(true);
    expect(preflight(p, st({ chainId: 1 }), 0).find((c) => c.id === 'chain')!.ok).toBe(false);
    expect(preflight(p, st({ account: '0xde91000000000000000000000000000000e2e002' }), 0).find((c) => c.id === 'account')!.ok).toBe(false);
    const drift = preflight(p, st({ nonceLatest: 4, noncePending: 4 }), 0).find((c) => c.id === 'nonce')!;
    expect(drift.ok).toBe(false);
    expect(drift.detail).toMatch(/generate a new plan/);
    expect(preflight(p, st({ noncePending: 4 }), 0).find((c) => c.id === 'nonce')!.detail).toMatch(/pending/);
    expect(preflight(p, st({ balance: 1n }), 0).find((c) => c.id === 'balance')!.ok).toBe(false);
  });

  it('sends exactly the planned fields, with the nonce', () => {
    const p = plan();
    expect(txRequest(p, p.phases[0]!.steps[0]!)).toEqual({ from: DEPLOYER, data: '0x60806040', value: '0x0', nonce: numberToHex(3) });
  });

  it('read-back: refuses a transaction the wallet changed, a revert, a wrong address or wrong code', async () => {
    const p = plan();
    const s = p.phases[0]!.steps[0]!;
    const tx = { from: DEPLOYER, to: null, nonce: '0x3', input: '0x60806040', value: '0x0' };
    const rc = { status: '0x1', blockNumber: '0x10', contractAddress: C0, from: DEPLOYER, to: null };
    await expect(confirmStep(fake({ eth_getTransactionByHash: tx, eth_getCode: CODE }), p, s, '0xh', rc)).resolves.toEqual({ block: 16, contractAddress: C0 });
    await expect(confirmStep(fake({ eth_getTransactionByHash: { ...tx, nonce: '0x4' }, eth_getCode: CODE }), p, s, '0xh', rc)).rejects.toThrow(/different transaction.*nonce 4/);
    await expect(confirmStep(fake({ eth_getTransactionByHash: { ...tx, input: '0x6080' }, eth_getCode: CODE }), p, s, '0xh', rc)).rejects.toThrow(StopError);
    await expect(confirmStep(fake({ eth_getTransactionByHash: tx, eth_getCode: CODE }), p, s, '0xh', { ...rc, status: '0x0' })).rejects.toThrow(/reverted/);
    await expect(confirmStep(fake({ eth_getTransactionByHash: tx, eth_getCode: CODE }), p, s, '0xh', { ...rc, contractAddress: DEPLOYER })).rejects.toThrow(/predicted/);
    await expect(confirmStep(fake({ eth_getTransactionByHash: tx, eth_getCode: '0x6080' }), p, s, '0xh', rc)).rejects.toThrow(/code/);
  });

  it('read-back: a creation receipt without contractAddress passes only when the planned code is at the planned address', async () => {
    const p = plan();
    const s = p.phases[0]!.steps[0]!;
    const tx = { from: DEPLOYER, to: null, nonce: '0x3', input: '0x60806040', value: '0x0' };
    const rc = { status: '0x1', blockNumber: '0x10', contractAddress: null, from: DEPLOYER, to: null };
    await expect(confirmStep(fake({ eth_getTransactionByHash: tx, eth_getCode: CODE }), p, s, '0xh', rc)).resolves.toEqual({ block: 16, contractAddress: C0 });
    await expect(confirmStep(fake({ eth_getTransactionByHash: tx, eth_getCode: '0x' }), p, s, '0xh', rc)).rejects.toThrow(/code/);
    await expect(confirmStep(fake({ eth_getTransactionByHash: { ...tx, nonce: '0x4' }, eth_getCode: CODE }), p, s, '0xh', rc)).rejects.toThrow(/nonce 4/);
  });

  it('verification: exact for new contracts, dynamic shown, external changes warn', async () => {
    const p = plan();
    const ok = await runVerification(fake({ 'eth_call:0x8da5cb5b': '0x01', 'eth_call:0x11111111': '0x99', 'eth_call:0x22222222': '0x07' }), p.phases[0]!);
    expect(ok.map((c) => c.status)).toEqual(['pass', 'pass', 'pass']);
    expect(ok[1]!.results[0]!.status).toBe('dynamic');
    const bad = await runVerification(fake({ 'eth_call:0x8da5cb5b': '0x02', 'eth_call:0x11111111': new Error('revert'), 'eth_call:0x22222222': '0x08' }), p.phases[0]!);
    expect(bad.map((c) => c.status)).toEqual(['fail', 'fail', 'warn']);
  });

  it('formats small ETH amounts', () => {
    expect(fmtEth(20_000_000_000_000n)).toBe('0.00002');
    expect(fmtEth(1_234_500_000_000_000_000n)).toBe('1.2345');
  });
});
