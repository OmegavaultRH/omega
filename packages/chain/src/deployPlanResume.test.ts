// plan.mjs --resume (contracts/script/deploy/plan-resume.mjs): the address move after a stray transaction.
import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
// @ts-expect-error plain .mjs deploy tool, no types
import { remapAddresses, resumeLayout } from '../../../contracts/script/deploy/plan-resume.mjs';
import { predictCreateAddress } from './deployPlan.ts';

const D = '0x9E698A48C9A6009559E235271683990D40F4aB75';
const step = (i: number, kind: 'create' | 'call') => ({ index: i, nonce: i, kind, expectedAddress: kind === 'create' ? predictCreateAddress(D, i) : null, additionalContracts: [] as unknown[] });

describe('plan.mjs --resume', () => {
  it('moves every remaining creation to deployer + (old nonce + extra transactions)', () => {
    const plan = { startNonce: 0, deployer: D, phases: [{ steps: [step(0, 'create'), step(1, 'call'), step(2, 'create'), step(3, 'create'), step(4, 'call')] }] };
    const L = resumeLayout(plan, 2, 3);
    expect(L.shift).toBe(1);
    expect(L.startNonce).toBe(3);
    expect(L.remaining).toHaveLength(3);
    expect(L.map[predictCreateAddress(D, 2).toLowerCase()]).toBe(predictCreateAddress(D, 3));
    expect(L.map[predictCreateAddress(D, 3).toLowerCase()]).toBe(predictCreateAddress(D, 4));
  });

  it('remaps a chain of addresses at once (old B becomes new A while old A becomes new B), in any case', () => {
    const a = predictCreateAddress(D, 25);
    const b = predictCreateAddress(D, 26);
    const c = predictCreateAddress(D, 27);
    const map = { [a.toLowerCase()]: b, [b.toLowerCase()]: c };
    const input = { data: `0x1234${'0'.repeat(24)}${b.slice(2).toLowerCase()}`, label: `router ${a}`, keys: { [a.toLowerCase()]: 'router' } };
    const out = remapAddresses(input, map);
    expect(out.data).toBe(`0x1234${'0'.repeat(24)}${c.slice(2).toLowerCase()}`);
    expect(out.label).toBe(`router ${getAddress(b)}`);
    expect(out.keys).toEqual({ [b.toLowerCase()]: 'router' });
  });

  it('refuses when fewer transactions were sent than the steps marked done, or nested creations remain', () => {
    const plan = { startNonce: 0, deployer: D, phases: [{ steps: [step(0, 'create'), step(1, 'create')] }] };
    expect(() => resumeLayout(plan, 1, 0)).toThrow(/not all sent/);
    const nested = { startNonce: 0, deployer: D, phases: [{ steps: [step(0, 'create'), { ...step(1, 'create'), additionalContracts: [{}] }] }] };
    expect(() => resumeLayout(nested, 1, 1)).toThrow(/inside another contract/);
  });
});
