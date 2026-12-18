import { describe, expect, it } from 'vitest';
import { evaluateWrite, privacyPolicy, type WriteContext } from './writeGate.ts';

const ok = { connected: true, chainId: 4663 };
const base = (p: Partial<WriteContext>): WriteContext => ({ kind: 'swap', environment: 'mainnet', txChainId: 4663, wallet: ok, ...p });

describe('write gate', () => {
  it('vault transactions: local devnet in Local, live user-signed on mainnet now the vault factory is deployed', () => {
    for (const kind of ['vault_create', 'vault_deposit', 'vault_action'] as const) {
      expect(evaluateWrite(base({ kind, environment: 'local', txChainId: 31337, wallet: { connected: true, chainId: 31337 } }))).toMatchObject({ allowed: true, mode: 'local_devnet' });
      expect(evaluateWrite(base({ kind, environment: 'testnet', txChainId: 46630, wallet: { connected: true, chainId: 46630 } }))).toMatchObject({ allowed: false, block: 'not_deployed', label: 'Launching soon' });
      // The vault factory is in the deployments file (deployed 2026-12-15): your own wallet sends, after the live ack.
      expect(evaluateWrite(base({ kind, environment: 'mainnet', txChainId: 4663 }))).toMatchObject({ allowed: false, block: 'live_ack_required' });
      expect(evaluateWrite(base({ kind, environment: 'mainnet', txChainId: 4663, liveAck: true }))).toMatchObject({ allowed: true, mode: 'live_user_signed' });
      expect(evaluateWrite(base({ kind, environment: 'testnet', txChainId: 4663, wallet: { connected: true, chainId: 4663 } }))).toMatchObject({ allowed: false, block: 'wrong_environment' });
      expect(evaluateWrite(base({ kind, environment: 'mainnet', txChainId: 31337, wallet: { connected: true, chainId: 31337 } }))).toMatchObject({ allowed: false, block: 'wrong_environment' });
    }
  });

  it('a mainnet swap is a live user-signed transaction that needs the explicit acknowledgement', () => {
    expect(evaluateWrite(base({}))).toMatchObject({ allowed: false, block: 'live_ack_required' });
    expect(evaluateWrite(base({ liveAck: true }))).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(evaluateWrite(base({ liveAck: true, environment: 'testnet' }))).toMatchObject({ allowed: false, block: 'wrong_environment' });
  });

  it('requires a connected wallet on the transaction chain', () => {
    expect(evaluateWrite(base({ liveAck: true, wallet: { connected: false, chainId: null } }))).toMatchObject({ block: 'disconnected' });
    expect(evaluateWrite(base({ liveAck: true, wallet: { connected: true, chainId: 1 } }))).toMatchObject({ block: 'wrong_network' });
  });

  it('canonical bridge: live user-signed on Robinhood Chain or its parent chain of the same environment', () => {
    expect(evaluateWrite(base({ kind: 'bridge', liveAck: true }))).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(evaluateWrite(base({ kind: 'bridge' }))).toMatchObject({ allowed: false, block: 'live_ack_required' });
    expect(evaluateWrite(base({ kind: 'bridge', txChainId: 1, wallet: { connected: true, chainId: 1 }, liveAck: true }))).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(evaluateWrite(base({ kind: 'bridge', txChainId: 1, liveAck: true }))).toMatchObject({ allowed: false, block: 'wrong_network' });
    expect(evaluateWrite(base({ kind: 'bridge', environment: 'testnet', txChainId: 1, wallet: { connected: true, chainId: 1 }, liveAck: true }))).toMatchObject({ allowed: false, block: 'wrong_environment' });
    expect(evaluateWrite(base({ kind: 'bridge', environment: 'testnet', txChainId: 11155111, wallet: { connected: true, chainId: 11155111 }, liveAck: true }))).toMatchObject({ allowed: true });
    expect(evaluateWrite(base({ kind: 'bridge', environment: 'local', txChainId: 31337, wallet: { connected: true, chainId: 31337 } }))).toMatchObject({ allowed: false, block: 'not_deployed' });
    expect(evaluateWrite(base({ kind: 'handoff', txChainId: 1, wallet: { connected: true, chainId: 1 }, liveAck: true }))).toMatchObject({ allowed: true });
    expect(evaluateWrite(base({ kind: 'handoff', txChainId: 10, wallet: { connected: true, chainId: 10 }, liveAck: true }))).toMatchObject({ allowed: false, block: 'wrong_environment' });
  });

  it('liquidity is design-only', () => {
    expect(evaluateWrite(base({ kind: 'liquidity', liveAck: true }))).toMatchObject({ allowed: false, block: 'design_only' });
  });

  it('privacy pools: local devnet, and live user-signed on Robinhood Chain since the add-on deploy; the testnet says not deployed', () => {
    const local = { environment: 'local' as const, txChainId: 31337, wallet: { connected: true, chainId: 31337 } };
    expect(evaluateWrite(base({ kind: 'privacy', ...local }))).toMatchObject({ allowed: true, mode: 'local_devnet' });
    expect(evaluateWrite(base({ kind: 'privacy', liveAck: true }))).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(evaluateWrite(base({ kind: 'privacy', environment: 'testnet', txChainId: 46630, wallet: { connected: true, chainId: 46630 } }))).toMatchObject({ allowed: false, block: 'not_deployed' });
    expect(evaluateWrite(base({ kind: 'privacy', environment: 'mainnet', txChainId: 31337, wallet: { connected: true, chainId: 31337 } }))).toMatchObject({ allowed: false, block: 'wrong_environment' });
    expect(privacyPolicy('local', 31337)).toMatchObject({ allowed: true });
    expect(privacyPolicy('mainnet', 4663)).toMatchObject({ allowed: true, mode: 'live_user_signed' });
  });

  it('stealth registration: the standard singleton, live and acknowledged, only where it is verified', () => {
    expect(evaluateWrite(base({ kind: 'stealth' }))).toMatchObject({ allowed: false, block: 'live_ack_required' });
    expect(evaluateWrite(base({ kind: 'stealth', liveAck: true }))).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(evaluateWrite(base({ kind: 'stealth', environment: 'local', txChainId: 31337, wallet: { connected: true, chainId: 31337 } }))).toMatchObject({ allowed: false, block: 'not_deployed' });
    expect(evaluateWrite(base({ kind: 'stealth', environment: 'testnet', liveAck: true }))).toMatchObject({ allowed: false, block: 'wrong_environment' });
  });

  it('revoke works on mainnet (live, acknowledged) and on the local devnet', () => {
    expect(evaluateWrite(base({ kind: 'revoke', liveAck: true }))).toMatchObject({ allowed: true });
    expect(evaluateWrite(base({ kind: 'revoke', environment: 'local', txChainId: 31337, wallet: { connected: true, chainId: 31337 } }))).toMatchObject({ allowed: true, mode: 'local_devnet' });
    expect(evaluateWrite(base({ kind: 'revoke', environment: 'testnet', txChainId: 46630, wallet: { connected: true, chainId: 46630 } }))).toMatchObject({ allowed: false });
  });
});

describe('write gate: switch on a swap route (/admin/activate)', () => {
  it('any connected wallet on 4663 in Mainnet, after the live acknowledgement; never in another environment', () => {
    expect(evaluateWrite(base({ kind: 'activate' }))).toMatchObject({ allowed: false, block: 'live_ack_required' });
    expect(evaluateWrite(base({ kind: 'activate', liveAck: true }))).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(evaluateWrite(base({ kind: 'activate', liveAck: true, wallet: { connected: false, chainId: null } }))).toMatchObject({ allowed: false, block: 'disconnected' });
    expect(evaluateWrite(base({ kind: 'activate', liveAck: true, environment: 'testnet' }))).toMatchObject({ allowed: false, block: 'wrong_environment' });
  });
});
