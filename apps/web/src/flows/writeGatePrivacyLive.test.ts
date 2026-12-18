/**
 * Robinhood Chain privacy writes open exactly when the privacy add-on (registry + a pool) is in the deployments file.
 * The deployments are mocked here; the committed file has no add-on (writeGate.test.ts covers that state).
 */
import { describe, expect, it, vi } from 'vitest';

const DEPLOYED: Record<string, string> = {
  privacyPoolRegistry: '0x45FEbFAE74530c2AC1bf13e59E1DD10dE5e22622',
  privacyPoolEth: '0x1a9Ed8Bed46BD49529b786321cef64CF9F59527c',
};
vi.mock('@omega/chain', async (orig) => {
  const real = await orig<typeof import('@omega/chain')>();
  return { ...real, omegaDeployment: (chainId: number, key: string) => (chainId === 4663 ? DEPLOYED[key] : real.omegaDeployment(chainId, key)) };
});

const { evaluateWrite, privacyAddonDeployed, privacyPolicy } = await import('./writeGate.ts');

describe('privacy writes on Robinhood Chain after the add-on deploy', () => {
  const live = { kind: 'privacy' as const, environment: 'mainnet' as const, txChainId: 4663, wallet: { connected: true, chainId: 4663 } };
  it('mainnet environment: your wallet sends after the live acknowledgement', () => {
    expect(privacyAddonDeployed(4663)).toBe(true);
    expect(privacyPolicy('mainnet', 4663)).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(evaluateWrite(live)).toMatchObject({ allowed: false, block: 'live_ack_required' });
    expect(evaluateWrite({ ...live, liveAck: true })).toMatchObject({ allowed: true, mode: 'live_user_signed' });
  });
  it('other environments and chains stay closed', () => {
    expect(privacyPolicy('testnet', 4663)).toMatchObject({ allowed: false, block: 'wrong_environment' });
    expect(privacyPolicy('mainnet', 46630)).toMatchObject({ allowed: false, block: 'not_deployed' });
    expect(evaluateWrite({ ...live, liveAck: true, wallet: { connected: true, chainId: 1 } })).toMatchObject({ allowed: false, block: 'wrong_network' });
  });
  it('a registry without any pool is not a deployment', () => {
    delete DEPLOYED.privacyPoolEth;
    expect(privacyAddonDeployed(4663)).toBe(false);
    expect(privacyPolicy('mainnet', 4663)).toMatchObject({ allowed: false, block: 'not_deployed' });
  });
});
