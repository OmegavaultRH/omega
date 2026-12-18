import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { omegaToken } from '@omega/domain';
import { isKnownToken, KNOWN_TOKENS, readTokenMetadata } from './anyToken.ts';
import type { ReadClient } from './read.ts';

// Synthetic token address; a stub client stands in for the chain (no network).
const T = '0x00000000000000000000000000000000000c0de9' as Address;

function stub(name: string, symbol: string): ReadClient {
  const client = {
    getBlockNumber: async () => 1n,
    getCode: async () => '0x6080604052' as const,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === 'name') return name;
      if (functionName === 'symbol') return symbol;
      if (functionName === 'decimals') return 18;
      if (functionName === 'totalSupply') return 10n ** 27n;
      if (functionName === 'balanceOf') return 0n;
      throw new Error('unexpected ' + functionName);
    },
  };
  return { chain: { id: 4663 } as ReadClient['chain'], client: client as unknown as ReadClient['client'], provider: 'stub' };
}

describe('$OMEGA copycats in token metadata', () => {
  it('a token whose symbol reads OMEGA is a copy unless it is the official address', async () => {
    for (const sym of ['OMEGA', 'ΩMEGA', '0MEGA', 'OMEGA2']) {
      const m = await readTokenMetadata(stub('Omega', sym), T);
      expect(m.known).toBe(false);
      expect(m.issues).toContain('impersonates_omega');
      expect(m.issues).not.toContain('impersonates_known_symbol');
    }
  });
  it('a name-only match is flagged separately', async () => {
    const m = await readTokenMetadata(stub('Omega Inu', 'OINU'), T);
    expect(m.issues).toContain('omega_name_lookalike');
    expect(m.issues).not.toContain('impersonates_omega');
  });
  it('unrelated tokens are not flagged', async () => {
    const m = await readTokenMetadata(stub('Mega Dog', 'MDOG'), T);
    expect(m.issues.filter((i) => i.includes('omega'))).toEqual([]);
  });
  it('the official $OMEGA (once set) is a known token and never a copy', async () => {
    const t = omegaToken(4663);
    if (!t) {
      expect(KNOWN_TOKENS[4663]!.some((k) => k.symbol === 'OMEGA')).toBe(false);
      return;
    }
    expect(isKnownToken(4663, t.address)).toBe(true);
    const m = await readTokenMetadata(stub(t.name, 'OMEGA'), t.address);
    expect(m.known).toBe(true);
    expect(m.issues).toEqual([]);
  });
});
