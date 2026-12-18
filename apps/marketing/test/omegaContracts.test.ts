import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OMEGA_CONTRACTS_4663 } from '../src/content/omegaContracts.ts';

describe('Omega contract addresses on the site', () => {
  it('equal the published 4663 deployments file', () => {
    const read = (f: string) => (JSON.parse(readFileSync(new URL(`../../../contracts/deployments/4663/${f}`, import.meta.url), 'utf8')) as { contracts: Record<string, string> }).contracts;
    const dep = { ...read('omega.json'), ...read('swaprouter.json') };
    for (const c of OMEGA_CONTRACTS_4663) expect([c.key, c.address]).toEqual([c.key, dep[c.key]]);
  });
});
