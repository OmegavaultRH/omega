/** Vault writes on Robinhood Chain once the vault factory is deployed (deployments file mocked; synthetic address). */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@omega/chain', async (orig) => {
  const real = await orig<typeof import('@omega/chain')>();
  return { ...real, omegaDeployment: (chainId: number, key: string) => (chainId === 4663 && key === 'vaultFactory' ? '0x00000000000000000000000000000000000fac70' : undefined) };
});
import { evaluateWrite } from './writeGate.ts';

describe('write gate · vaults once deployed', () => {
  it('4663 vault writes are live user-signed in Mainnet, after the acknowledgement; devnet unchanged', () => {
    for (const kind of ['vault_create', 'vault_deposit', 'vault_action'] as const) {
      const w = { connected: true, chainId: 4663 };
      expect(evaluateWrite({ kind, environment: 'mainnet', txChainId: 4663, wallet: w })).toMatchObject({ allowed: false, block: 'live_ack_required' });
      expect(evaluateWrite({ kind, environment: 'mainnet', txChainId: 4663, wallet: w, liveAck: true })).toMatchObject({ allowed: true, mode: 'live_user_signed' });
      expect(evaluateWrite({ kind, environment: 'testnet', txChainId: 4663, wallet: w, liveAck: true })).toMatchObject({ allowed: false, block: 'wrong_environment' });
      expect(evaluateWrite({ kind, environment: 'testnet', txChainId: 46630, wallet: { connected: true, chainId: 46630 } })).toMatchObject({ allowed: false, block: 'not_deployed' });
      expect(evaluateWrite({ kind, environment: 'local', txChainId: 31337, wallet: { connected: true, chainId: 31337 } })).toMatchObject({ allowed: true, mode: 'local_devnet' });
    }
  });
});
