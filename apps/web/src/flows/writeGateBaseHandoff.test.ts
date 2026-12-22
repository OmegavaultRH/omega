/** Extension handoffs on Base (8453): only where this build offers Base, in the Mainnet environment, with a gas limit below 2^24. */
import { describe, expect, it, vi } from 'vitest';
import { TX_GAS_CAP } from '@omega/chain';

const flags = vi.hoisted(() => ({ offered: true }));
vi.mock('./multichain.ts', async (orig) => {
  const real = await orig<typeof import('./multichain.ts')>();
  return { ...real, baseHandoffOffered: () => flags.offered };
});
import { evaluateWrite } from './writeGate.ts';
import { baseHandoffOffered } from './multichain.ts';

const w = { connected: true, chainId: 8453 };
const TX = { to: '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc', data: '0x' as const, value: 1n, gas: 51_000n };
const gate = (over: Partial<Parameters<typeof evaluateWrite>[0]> = {}) => evaluateWrite({ kind: 'handoff', environment: 'mainnet', txChainId: 8453, wallet: w, liveAck: true, tx: TX, ...over });

describe('write gate · extension handoff on Base', () => {
  it('allows a Base handoff in the Mainnet environment, after the acknowledgement, with the wallet on Base', () => {
    flags.offered = true;
    expect(baseHandoffOffered()).toBe(true);
    expect(gate()).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(gate({ liveAck: false })).toMatchObject({ allowed: false, block: 'live_ack_required' });
    expect(gate({ wallet: { connected: true, chainId: 4663 } })).toMatchObject({ allowed: false, block: 'wrong_network' });
    expect(gate({ wallet: { connected: false, chainId: null } })).toMatchObject({ allowed: false, block: 'disconnected' });
    expect(gate({ environment: 'testnet' })).toMatchObject({ allowed: false, block: 'wrong_environment' });
    expect(gate({ environment: 'local' })).toMatchObject({ allowed: false, block: 'wrong_environment' });
  });

  it('needs an explicit gas limit below Base’s 2^24 per-transaction cap', () => {
    flags.offered = true;
    const { gas: _g, ...noGas } = TX;
    expect(gate({ tx: noGas })).toMatchObject({ allowed: false, reason: /No gas limit/ });
    expect(gate({ tx: undefined })).toMatchObject({ allowed: false, reason: /No gas limit/ });
    expect(gate({ tx: { ...TX, gas: 0n } })).toMatchObject({ allowed: false });
    expect(gate({ tx: { ...TX, gas: TX_GAS_CAP } })).toMatchObject({ allowed: false, reason: /not below/ });
    expect(gate({ tx: { ...TX, gas: TX_GAS_CAP - 1n } })).toMatchObject({ allowed: true });
  });

  it('refuses Base where this build does not offer it', () => {
    flags.offered = false;
    expect(gate()).toMatchObject({ allowed: false, block: 'not_deployed', label: 'Not on Base yet' });
    flags.offered = true;
  });

  it('other chains keep the existing rule: the environment’s Robinhood Chain or its parent chain only', () => {
    flags.offered = true;
    for (const chainId of [10, 130, 137]) {
      expect(gate({ txChainId: chainId, wallet: { connected: true, chainId } })).toMatchObject({ allowed: false, block: 'wrong_environment' });
    }
    // Arbitrum One is offered once its core is deployed (contracts/deployments/42161), like Base.
    expect(gate({ txChainId: 42161, wallet: { connected: true, chainId: 42161 } })).toMatchObject({ allowed: true });
    expect(gate({ txChainId: 4663, wallet: { connected: true, chainId: 4663 }, tx: undefined })).toMatchObject({ allowed: true });
    expect(gate({ txChainId: 1, wallet: { connected: true, chainId: 1 }, tx: undefined })).toMatchObject({ allowed: true });
  });
});
