/**
 * Round 3 red team, track A (RT3-D-06): /admin/deploy showed struct arguments as "[object Object]". For the privacy
 * add-on that hid the pools' immutable ASP postman and fee sink in createPool / createQuantumAuthPool: a plan with a
 * swapped postman looked the same on the page. Synthetic addresses only; the signature is the one forge writes for
 * the privacy plan (`tuple(...)`).
 */
import { describe, expect, it } from 'vitest';
import { encodeFunctionData, parseAbiItem, type Hex } from 'viem';
import { decodeStepCall, type DeployPlan } from '@omega/chain';
import { formatStepArg, type AbiParamLike } from './deploy.ts';

const SIG = 'function createPool(tuple(address asset, uint16 vettingFeeBps, address feeSink, address aspPostman, uint128 minDeposit) c) returns (address pool)';
const POSTMAN = '0x5AFe0000000000000000000000000000000a5b01';
const SINK = '0x2bd40eDd918bD1fc46bf80C9eBC5a0aCB13e597a';
const PLAN: Pick<DeployPlan, 'labels' | 'deployer'> = {
  deployer: '0xde91000000000000000000000000000000e2e004',
  labels: { addresses: { [POSTMAN.toLowerCase()]: 'config privacy.aspPostman', [SINK.toLowerCase()]: 'privacyFeeSink (core, already deployed)' }, bytes32: {} },
};

function step(postman: string) {
  const item = parseAbiItem(SIG.replace(/\btuple\(/g, '('));
  const data = encodeFunctionData({ abi: [item], args: [{ asset: '0x0000000000000000000000000000000000000000', vettingFeeBps: 0, feeSink: SINK, aspPostman: postman as Hex, minDeposit: 10n ** 15n }] });
  return { data, functionAbi: SIG };
}

describe('RT3-D-06 struct arguments are shown in full', () => {
  it('before: the page printed String(arg) = [object Object]', () => {
    const d = decodeStepCall(step(POSTMAN));
    expect(d.ok && String(d.args[0])).toBe('[object Object]');
  });

  it('after: every field, with labels: the ASP postman and the fee sink are visible', () => {
    const d = decodeStepCall(step(POSTMAN));
    if (!d.ok) throw new Error(d.error);
    const text = formatStepArg(d.args[0], d.inputs[0] as AbiParamLike, PLAN);
    expect(text).toContain(`aspPostman=${POSTMAN} [config privacy.aspPostman]`);
    expect(text).toContain(`feeSink=${SINK} [privacyFeeSink (core, already deployed)]`);
    expect(text).toContain('minDeposit=1000000000000000');
  });

  it('a swapped postman shows up as an unlabelled address', () => {
    const other = '0x000000000000000000000000000000000000bad1';
    const d = decodeStepCall(step(other));
    if (!d.ok) throw new Error(d.error);
    const text = formatStepArg(d.args[0], d.inputs[0] as AbiParamLike, PLAN);
    expect(text.toLowerCase()).toContain(`aspPostman=${other}`.toLowerCase());
    expect(text).not.toContain('config privacy.aspPostman');
  });

  it('arrays, nested tuples and plain values', () => {
    const p: AbiParamLike = { type: 'tuple[]', components: [{ type: 'address', name: 'a' }, { type: 'uint256[]', name: 'v' }] };
    expect(formatStepArg([{ a: POSTMAN, v: [1n, 2n] }], p, PLAN)).toBe(`[(a=${POSTMAN} [config privacy.aspPostman], v=[1, 2])]`);
    expect(formatStepArg(7n, { type: 'uint256' }, PLAN)).toBe('7');
    expect(formatStepArg(PLAN.deployer, { type: 'address' }, PLAN)).toBe(`${PLAN.deployer} [your deployer wallet]`);
  });
});
