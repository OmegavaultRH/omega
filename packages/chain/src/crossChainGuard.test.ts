import { describe, expect, it } from 'vitest';
import { type Address } from 'viem';
import { checkOmegaAccountChain, omegaAccountFactories } from './crossChainGuard.ts';
import { omegaDeployment } from './deployments.ts';

const VAULT = '0x1111111111111111111111111111111111111111' as Address;
const AGENT = '0x2222222222222222222222222222222222222222' as Address;

/** A fake reader: code at `codes`, factories answering true for `members` (factory -> addresses). */
function reader(codes: Address[], members: Record<string, Address[]> = {}) {
  return {
    client: {
      getCode: async ({ address }: { address: Address }) => (codes.some((c) => c.toLowerCase() === address.toLowerCase()) ? '0x60' : undefined),
      readContract: async ({ address, args }: { address: Address; abi: unknown; functionName: string; args: [Address] }) =>
        (members[address.toLowerCase()] ?? []).some((m) => m.toLowerCase() === args[0].toLowerCase()),
    },
  } as never;
}

describe('wrong-chain guard (SEC-V-01)', () => {
  const baseStaged = omegaDeployment(8453, 'vaultFactoryStaged')!;
  const baseAgent = omegaDeployment(8453, 'agentWalletFactory')!;
  const rhFactory = omegaDeployment(4663, 'vaultFactory');

  it('knows the live vault and agent wallet factories', () => {
    expect(baseStaged).toBeDefined();
    expect(omegaAccountFactories(8453).map((f) => f.key)).toEqual(expect.arrayContaining(['vaultFactoryStaged', 'agentWalletFactory']));
  });

  it('blocks a send on Robinhood Chain to a vault that exists only on Base', async () => {
    const r = await checkOmegaAccountChain({ to: VAULT, destChainId: 4663, dest: reader([]), readers: { 8453: reader([VAULT], { [baseStaged.toLowerCase()]: [VAULT] }) } });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.elsewhere).toMatchObject({ chainId: 8453, kind: 'vault' });
      expect(r.message).toMatch(/Omega vault on Base only/);
      expect(r.message).toMatch(/Send on Base instead/);
    }
  });

  it('blocks a send on Base to an agent wallet that exists only on another chain, and to a Robinhood vault', async () => {
    const readers: Record<number, never> = { 8453: reader([AGENT], { [baseAgent.toLowerCase()]: [AGENT] }) };
    if (rhFactory) readers[4663] = reader([VAULT], { [rhFactory.toLowerCase()]: [VAULT] });
    const a = await checkOmegaAccountChain({ to: AGENT, destChainId: 4663, dest: reader([]), readers });
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.elsewhere.kind).toBe('agent_wallet');
    if (rhFactory) {
      const v = await checkOmegaAccountChain({ to: VAULT, destChainId: 8453, dest: reader([]), readers });
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.elsewhere.recreatableOnDestination).toBe(false);
    }
  });

  it('lets a send through when the account exists on the destination, or is not an Omega account', async () => {
    const readers = { 8453: reader([VAULT], { [baseStaged.toLowerCase()]: [VAULT] }) };
    expect(await checkOmegaAccountChain({ to: VAULT, destChainId: 4663, dest: reader([VAULT]), readers })).toEqual({ ok: true, reason: 'has_code_here' });
    expect(await checkOmegaAccountChain({ to: AGENT, destChainId: 4663, dest: reader([]), readers })).toEqual({ ok: true, reason: 'not_an_omega_account' });
  });

  it('a failing factory read does not block (no false alarm)', async () => {
    const calls: string[] = [];
    const broken = {
      client: {
        getCode: async () => undefined,
        readContract: async (x: { functionName: string }) => {
          calls.push(x.functionName);
          throw new Error('rpc down');
        },
      },
    } as never;
    const r = await checkOmegaAccountChain({ to: VAULT, destChainId: 4663, dest: reader([]), readers: { 8453: broken } });
    expect(r).toEqual({ ok: true, reason: 'not_an_omega_account' });
    expect(new Set(calls)).toEqual(new Set(['isVault', 'isWallet']));
  });
});
