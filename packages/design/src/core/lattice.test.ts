import { describe, expect, it } from 'vitest';
import { chooseUnit, layoutLattice } from './lattice.ts';

const e18 = 10n ** 18n;
describe('lattice', () => {
  it('chooses an adaptive ×10 unit', () => {
    expect(chooseUnit(29n * e18 / 10n, 60)).toBe(e18 / 10n); // 29 cells of 0.1 ETH
    expect(chooseUnit(1_200n * 10n ** 6n, 60)).toBe(100n * 10n ** 6n); // 12 cells of 100 USDC
    expect(chooseUnit(0n, 60)).toBe(1n);
  });
  it('labels the unit', () => {
    expect(layoutLattice([{ id: 'v', amountRaw: 29n * e18 / 10n, style: 'ink', label: 'Vault' }], 18, 'ETH').unitLabel).toBe('0.1 ETH');
    expect(layoutLattice([{ id: 'v', amountRaw: 1_200n * 10n ** 6n, style: 'ink', label: 'V' }], 6, 'USDC').unitLabel).toBe('100 USDC');
  });
  it('pending cells stay hatched and partial cells are marked', () => {
    const L = layoutLattice(
      [
        { id: 'final', amountRaw: 24n * e18 / 10n, style: 'ink', label: 'Final' },
        { id: 'p', amountRaw: 55n * e18 / 100n, style: 'hatch', label: 'Pending' },
      ],
      18,
      'ETH',
    );
    const pend = L.cells.filter((c) => c.segmentId === 'p');
    expect(pend.every((c) => c.style === 'hatch')).toBe(true);
    expect(pend).toHaveLength(6);
    expect(pend.at(-1)!.fill).toBeCloseTo(0.5, 3);
    expect(L.cells.filter((c) => c.style === 'ink')).toHaveLength(24);
  });
});
