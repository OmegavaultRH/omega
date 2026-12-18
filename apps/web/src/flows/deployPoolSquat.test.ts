/**
 * RT3-P-01 (reported by track B; proof on a fork: contracts/test/redteam3/privacy/RT3PrivacyWiringFork.t.sol
 * test_fork_RT3P01_poolCreationStepCanBeSquatted). PrivacyPoolRegistry.createPool is permissionless and CREATE2 of the
 * public config, so anyone can create the planned pool before the founder's step: same address, same immutable
 * settings. Before the fix /admin/deploy stopped ("generate a new plan") on every such step, repeatably. Now a revert
 * is accepted only when the registry's latest pool for exactly this config is the planned address, generation 1, with
 * the planned code. Synthetic plan, addresses and RPC.
 */
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, keccak256, numberToHex, parseAbi, parseAbiItem, type Hex } from 'viem';
import { computePlanHash, type DeployPlan, type PlanStep } from '@omega/chain';
import { confirmStep, estimateStep, poolCreatedByOthers, StopError, type Rpc } from './deploy.ts';

const DEPLOYER = '0xde91000000000000000000000000000000e2e006';
const REG = '0x37dc1838768ab51e74432cd787a81b7396c5dcc1';
const POOL = '0x548f61f2a08f0489e5569f6bf90c4bba005c5913';
const OTHER = '0x000000000000000000000000000000000000bad3';
const CODE = ('0x6080' + 'ef'.repeat(30)) as Hex;
const SIG = 'function createPool(tuple(address asset, uint16 vettingFeeBps, address feeSink, address aspPostman, uint128 minDeposit) c) returns (address pool)';
const CFG = { asset: '0x0000000000000000000000000000000000000000', vettingFeeBps: 0, feeSink: '0x2bd40edd918bd1fc46bf80c9ebc5a0acb13e597a', aspPostman: '0x5afe0000000000000000000000000000000a5b01', minDeposit: 10n ** 15n } as const;
const KEY = keccak256(encodeAbiParameters([{ type: 'uint8' }, { type: 'address' }, { type: 'uint16' }, { type: 'address' }, { type: 'address' }, { type: 'uint128' }], [0, CFG.asset, CFG.vettingFeeBps, CFG.feeSink, CFG.aspPostman, CFG.minDeposit]));
const DATA = encodeFunctionData({ abi: [parseAbiItem(SIG.replace(/\btuple\(/g, '('))], args: [CFG] });
const READS = parseAbi(['function latestPool(bytes32 key) view returns (address)', 'function generations(bytes32 key) view returns (uint32)']);

const STEP: PlanStep = { index: 9, phase: 'privacy', nonce: 9, kind: 'call', from: DEPLOYER, to: REG, data: DATA, value: '0x0', gasUsedOnFork: 4_000_000, expectedAddress: null, contractName: 'PrivacyPoolRegistry', function: 'createPool((address,uint16,address,address,uint128))', functionAbi: SIG, args: [], runtimeCode: null, additionalContracts: [{ address: POOL, contractName: 'OmegaPrivacyPool', runtimeCode: { hash: keccak256(CODE), length: 32, mask: [], maskedHash: keccak256(CODE) } }], initcodeMatchesArtifact: null, timeDependentData: false, label: '' };

function plan(): DeployPlan {
  const p = { format: 'omega-deploy-plan/1', planHash: '0x', chainId: 4663, deployer: DEPLOYER, startNonce: 9, config: { file: 'p', sha256: '0x01' }, build: { solc: 's', forge: 'f', sourcesHash: '0x02', sourceFiles: 1, scriptsHash: '0x03' }, roles: {}, labels: { addresses: {}, bytes32: {} }, phases: [{ id: 'privacy', title: 't', script: 's', configSha256: '0x01', steps: [{ ...STEP, index: 0 }], verification: null, notes: [], deploymentAfter: {}, safeActions: [] }], totals: { steps: 1, gasUsedOnFork: 1 }, warnings: [], generation: {} } as DeployPlan;
  p.planHash = computePlanHash(p);
  return p;
}

/** Fake node: estimate fails (DuplicatePool); registry and code answers configurable. */
function node(o: { latest?: string; gen?: number; code?: Hex }): Rpc {
  return {
    request: async ({ method, params }) => {
      const ps = params as any[];
      if (method === 'eth_estimateGas') throw new Error('execution reverted: DuplicatePool(0x548f…)');
      if (method === 'eth_getCode') return o.code ?? CODE;
      if (method === 'eth_call') {
        const d = decodeFunctionData({ abi: READS, data: ps[0].data });
        expect(d.args[0]).toBe(KEY);
        return d.functionName === 'latestPool' ? encodeAbiParameters([{ type: 'address' }], [(o.latest ?? POOL) as Hex]) : encodeAbiParameters([{ type: 'uint32' }], [o.gen ?? 1]);
      }
      if (method === 'eth_getTransactionByHash') return { from: DEPLOYER, to: REG, nonce: numberToHex(0 + 9), input: DATA, value: '0x0' };
      throw new Error(`unexpected ${method}`);
    },
  };
}

describe('RT3-P-01 squatted pool creation step', () => {
  const p = plan();
  const s = p.phases[0]!.steps[0]!;
  const reverted = { status: '0x0', blockNumber: '0x10', contractAddress: null, from: DEPLOYER, to: REG };

  it('the identical pool at the planned address: the step is still sent and its DuplicatePool revert is accepted', async () => {
    const e = await estimateStep(node({}), p, s);
    expect(e.alreadyDone).toBe(true);
    expect(e.gasLimit).toBeGreaterThan(4_000_000n);
    await expect(confirmStep(node({}), p, s, '0x' + 'ab'.repeat(32), reverted)).resolves.toMatchObject({ block: 16 });
  });

  it('anything else still stops: another pool, a later generation, other code, or a revert of another step', async () => {
    for (const o of [{ latest: OTHER }, { gen: 2 }, { code: ('0x6080' + '00'.repeat(30)) as Hex }]) {
      expect(await poolCreatedByOthers(node(o), s)).toBe(false);
      await expect(estimateStep(node(o), p, s)).rejects.toBeInstanceOf(StopError);
      await expect(confirmStep(node(o), p, s, '0x' + 'ab'.repeat(32), reverted)).rejects.toBeInstanceOf(StopError);
    }
    const notPool = { ...s, functionAbi: 'function transferAdmin(address next)', data: encodeFunctionData({ abi: [parseAbiItem('function transferAdmin(address next)')], args: [OTHER as Hex] }) };
    expect(await poolCreatedByOthers(node({}), notPool)).toBe(false);
  });
});
