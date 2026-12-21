/** Base swaps once Omega's swap contract is in the Base deployments file (deployments mocked; synthetic address). */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@omega/chain', async (orig) => {
  const real = await orig<typeof import('@omega/chain')>();
  return { ...real, omegaDeployment: (chainId: number, key: string) => (chainId === 8453 && key === 'swapRouter' ? '0x00000000000000000000000000000000005a8453' : real.omegaDeployment(chainId, key)) };
});
import { evaluateWrite } from './writeGate.ts';

const w = { connected: true, chainId: 8453 };

describe('write gate · Base swaps once the Omega swap contract is deployed on Base', () => {
  it('a local build allows a Base swap and its approval only in the Mainnet environment, after the acknowledgement', () => {
    for (const kind of ['swap', 'approve'] as const) {
      expect(evaluateWrite({ kind, environment: 'mainnet', txChainId: 8453, wallet: w })).toMatchObject({ allowed: false, block: 'live_ack_required' });
      expect(evaluateWrite({ kind, environment: 'mainnet', txChainId: 8453, wallet: w, liveAck: true })).toMatchObject({ allowed: true, mode: 'live_user_signed' });
      expect(evaluateWrite({ kind, environment: 'testnet', txChainId: 8453, wallet: w, liveAck: true })).toMatchObject({ allowed: false, block: 'wrong_environment' });
      expect(evaluateWrite({ kind, environment: 'local', txChainId: 8453, wallet: w, liveAck: true })).toMatchObject({ allowed: false, block: 'wrong_environment' });
      // The wallet must be on Base.
      expect(evaluateWrite({ kind, environment: 'mainnet', txChainId: 8453, wallet: { connected: true, chainId: 4663 }, liveAck: true })).toMatchObject({ allowed: false, block: 'wrong_network' });
    }
  });
});
