import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { getReadableChain, omegaDeployment, type ReadClient } from '@omega/chain';
import { checkRecipient } from './send.ts';

// SEC-V-01: an Omega vault or agent wallet exists on one chain only; a send to its address on another chain is blocked.
const VAULT = '0x1111111111111111111111111111111111111111' as Address;
const OTHER = '0x3333333333333333333333333333333333333333' as Address;

function rc(chainId: number, codes: Address[], members: Record<string, Address[]> = {}): ReadClient {
  return {
    chain: getReadableChain(chainId)!,
    provider: 'test',
    client: {
      getCode: async ({ address }: { address: Address }) => (codes.some((c) => c.toLowerCase() === address.toLowerCase()) ? '0x60' : '0x'),
      readContract: async ({ address, args }: { address: Address; args: [Address] }) => (members[address.toLowerCase()] ?? []).some((m) => m.toLowerCase() === args[0].toLowerCase()),
    },
  } as unknown as ReadClient;
}

describe('send: wrong-chain vault and agent wallet guard', () => {
  const baseStaged = omegaDeployment(8453, 'vaultFactoryStaged')!.toLowerCase();
  const base = rc(8453, [VAULT], { [baseStaged]: [VAULT] });

  it('blocks a Robinhood Chain send to a vault that exists only on Base', async () => {
    const c = await checkRecipient(rc(4663, []), VAULT, null, undefined, (id) => (id === 8453 ? base : undefined));
    expect(c.level).toBe('block');
    expect(c.text).toMatch(/Omega vault on Base only/);
  });

  it('blocks the same on a next network (OP Mainnet)', async () => {
    const c = await checkRecipient(rc(10, []), VAULT, null, undefined, (id) => (id === 8453 ? base : undefined));
    expect(c.level).toBe('block');
  });

  it('passes an ordinary address, and the vault on its own chain', async () => {
    expect((await checkRecipient(rc(4663, []), OTHER, null, undefined, (id) => (id === 8453 ? base : undefined))).level).toBe('ok');
    const here = await checkRecipient(rc(8453, [VAULT]), VAULT, null, undefined, () => base);
    expect(here.level).toBe('warn');
    expect(here.isContract).toBe(true);
  });

  it('without other-chain readers, behaves as before', async () => {
    expect((await checkRecipient(rc(4663, []), VAULT, null)).level).toBe('ok');
  });
});
