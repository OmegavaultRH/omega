/** Red team SET-02: the root cross-check must not go green on a broken API body. */
import { describe, it, expect } from 'vitest';
import { compareRoots, parseApiEpochs } from './crosscheck.ts';

const R = (c: string) => `0x${c.repeat(64)}`;
const local = [{ epoch: 1, root: R('a') }] as never[];

describe('SET-02 cross-check input validation', () => {
  it('a body without an items array is an error, not "nothing to compare"', () => {
    // Before: `items ?? []` → compared 0, mismatches 0 → exit 0.
    expect(compareRoots(local, []).mismatches).toEqual([]);
    for (const b of [{}, { items: null }, { items: {} }, null, 'x']) expect(() => parseApiEpochs(b)).toThrow(/items array/);
  });

  it('items without an integer epoch, duplicate epochs and malformed roots are refused', () => {
    expect(() => parseApiEpochs({ items: [{ epoch: '1', computed: { root: R('a') } }] })).toThrow(/integer epoch/);
    expect(() => parseApiEpochs({ items: [{ epoch: 1, computed: { root: R('a') } }, { epoch: 1, computed: { root: R('b') } }] })).toThrow(/twice/);
    expect(() => parseApiEpochs({ items: [{ epoch: 1, computed: { root: 'ROOT' } }] })).toThrow(/malformed root/);
  });

  it('a well-formed body still finds a mismatch', () => {
    const items = parseApiEpochs({ items: [{ epoch: 1, computed: { root: R('b') }, onchainRoot: null }] });
    expect(compareRoots(local, items).mismatches).toHaveLength(1);
  });
});
