import { describe, expect, it } from 'vitest';
import { encodeFunctionData, parseAbi } from 'viem';
import { decodeStepCall } from './deployPlan.ts';

// The privacy add-on plan calls PrivacyPoolRegistry.createPool(PoolConfig): forge reports struct parameters as
// `tuple(...)`, which viem's human-readable parser does not accept as such.
describe('decodeStepCall with struct parameters', () => {
  const abi = parseAbi(['function createPool((address asset, uint16 vettingFeeBps, address feeSink, address aspPostman, uint128 minDeposit) c) returns (address)']);
  const cfg = { asset: '0x0000000000000000000000000000000000000000', vettingFeeBps: 0, feeSink: '0x2bd40eDd918bD1fc46bf80C9eBC5a0aCB13e597a', aspPostman: '0x5afe0000000000000000000000000000000a5b01', minDeposit: 10n ** 15n } as const;
  const data = encodeFunctionData({ abi, functionName: 'createPool', args: [cfg] });

  it('decodes the forge signature form', () => {
    const r = decodeStepCall({ data, functionAbi: 'createPool(tuple(address asset, uint16 vettingFeeBps, address feeSink, address aspPostman, uint128 minDeposit) c) returns (address pool)' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.functionName).toBe('createPool');
      expect((r.args[0] as { minDeposit: bigint }).minDeposit).toBe(10n ** 15n);
    }
  });

  it('still refuses data for another function', () => {
    const r = decodeStepCall({ data, functionAbi: 'createQuantumAuthPool(tuple(address asset, uint16 vettingFeeBps, address feeSink, address aspPostman, uint128 minDeposit) c) returns (address pool)' });
    expect(r.ok).toBe(false);
  });
});
