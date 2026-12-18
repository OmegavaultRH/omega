/** RELAYER_MIN_FEES may name pools by their deployments-file key, so the founder can set it before the deploy. */
import { describe, expect, it } from 'vitest';
import { parseMinFees } from './boot.ts';

const ETH = '0x1a9Ed8Bed46BD49529b786321cef64CF9F59527c';
const USD = '0x1C1A6CA254d4d557aa915da55F8fB6d854f33bdF';
const byKey = { privacyPoolEth: ETH, privacyPoolUsdg: USD };

describe('RELAYER_MIN_FEES by deployment key', () => {
  it('resolves keys and addresses to the same pools', () => {
    expect(parseMinFees('{"privacyPoolEth":"30000000000000","privacyPoolUsdg":"100000"}', [ETH, USD], byKey)).toEqual({ [ETH.toLowerCase()]: 30000000000000n, [USD.toLowerCase()]: 100000n });
    expect(parseMinFees(JSON.stringify({ [ETH]: '1' }), [ETH, USD], byKey)).toEqual({ [ETH.toLowerCase()]: 1n });
  });
  it('refuses unknown keys, a pool given twice and zero fees', () => {
    expect(() => parseMinFees('{"quantumPoolEth":"1"}', [ETH, USD], byKey)).toThrow(/not a relayed pool/);
    expect(() => parseMinFees(JSON.stringify({ privacyPoolEth: '1', [ETH]: '2' }), [ETH, USD], byKey)).toThrow(/given twice/);
    expect(() => parseMinFees('{"privacyPoolEth":"0"}', [ETH, USD], byKey)).toThrow(/> 0/);
  });
});
