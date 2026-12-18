import { describe, expect, it } from 'vitest';
import { poolsFromDeployment, resolveAllowlists } from './deployments.ts';
import { actionAdaptersFromDeployment } from './adapters.ts';

// Synthetic addresses only.
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const ZERO = A(0);
const flat = {
  chainId: 4663,
  privacyPoolRegistry: A(0x10),
  privacyPoolFactory: A(0x11),
  quantumPoolFactory: A(0x12),
  privacyPoolEth: A(0x20),
  privacyPoolUsdg: A(0x21),
  quantumPoolEth: A(0x30),
  quantumPoolUsdg: ZERO,
  shieldedSwapAdapter: A(0x40),
  shieldedSendAdapter: A(0x41),
  shieldedBridgeAdapter: ZERO,
  shieldedBatchSwap: A(0x43),
  privacyFeeSink: A(0x50),
};

describe('deployment file → allowlists', () => {
  it('reads pool keys privacyPool<Name> / quantumPool<Name>, never the registry or factories', () => {
    const pools = poolsFromDeployment(flat);
    expect(pools.map((p) => [p.address.toLowerCase(), p.kind, p.source])).toEqual([
      [A(0x20), 'classical', 'privacyPoolEth'],
      [A(0x21), 'classical', 'privacyPoolUsdg'],
      [A(0x30), 'quantum', 'quantumPoolEth'],
    ]);
  });

  it('accepts the nested omega.json shape and the privacyPools array', () => {
    const nested = { format: 'omega-deployments/1', chainId: 4663, contracts: flat, transactions: [{ block: 900 }, { block: 800 }, { block: null }] };
    const r = resolveAllowlists({}, nested);
    expect(r.relayPools.map((x) => x.toLowerCase())).toEqual([A(0x20), A(0x21)]); // quantum pools are not relayed
    expect(r.officialPools).toHaveLength(3);
    expect(r.adapters.map((x) => x.toLowerCase())).toEqual([A(0x40), A(0x41), A(0x43)]);
    expect(r.batchSwap?.toLowerCase()).toBe(A(0x43));
    expect(r.deploymentStartBlock).toBe(800n);
    expect(actionAdaptersFromDeployment(nested).map((x) => x.toLowerCase())).toEqual([A(0x40), A(0x41), A(0x43)]);
    const arr = poolsFromDeployment({ privacyPools: [{ address: A(0x60), asset: A(1), kind: 'quantum', minDeposit: '1' }] });
    expect(arr).toEqual([{ address: expect.stringMatching(/^0x0+60$/i), kind: 'quantum', source: 'privacyPools[0]' }]);
    expect(() => poolsFromDeployment({ privacyPools: [{ address: A(0x60), kind: 'other' }] })).toThrow(/classical/);
  });

  it('env overrides add to the file and are validated', () => {
    const r = resolveAllowlists({ RELAYER_POOL_ALLOWLIST: `${A(0x20)},${A(0x70)}`, RELAYER_QUANTUM_POOLS: A(0x71), RELAYER_ACTION_ADAPTERS: A(0x72), RELAYER_BATCH_SWAP: A(0x73) }, flat);
    expect(r.relayPools.map((x) => x.toLowerCase())).toEqual([A(0x20), A(0x70), A(0x21)]);
    expect(r.officialPools.map((p) => p.kind)).toEqual(['classical', 'classical', 'quantum', 'classical', 'quantum']);
    expect(r.batchSwap?.toLowerCase()).toBe(A(0x73));
    expect(r.adapters.map((x) => x.toLowerCase())).toContain(A(0x72));
    expect(() => resolveAllowlists({ RELAYER_POOL_ALLOWLIST: '0x12' })).toThrow(/not an address/);
    expect(() => poolsFromDeployment({ privacyPoolEth: 'x' })).toThrow(/not an address/);
    expect(resolveAllowlists({}).relayPools).toEqual([]);
  });
});
