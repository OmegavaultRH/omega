/**
 * Base privacy pools (contracts/deployments/8453/privacy.json, in the committed deployments file): offered where this
 * build has a Base relayer (production) or is a local / e2e build, then wallet-signed pool calls on Base follow the same
 * rules as Robinhood Chain (Mainnet environment, wallet on Base, live acknowledgement).
 */
import { describe, expect, it } from 'vitest';
import { BASE, ROBINHOOD } from '@omega/domain';
import { evaluateWrite, privacyAddonDeployed, privacyPolicy } from './writeGate.ts';
import { basePrivacyOffered, webCell } from './multichain.ts';

const w = { connected: true, chainId: 8453 };

describe('Base privacy pools in the web app', () => {
  it('the Base add-on is in the deployments file, with the USDC pool keys', () => {
    expect(privacyAddonDeployed(8453)).toBe(true);
    expect(privacyAddonDeployed(4663)).toBe(true);
  });

  it('production offers Base privacy only with a configured Base relayer; local builds always', () => {
    for (const op of ['private_receive', 'private_spend', 'private_swap'] as const) {
      expect(webCell(BASE, op, null).state).toBe('local');
      expect(webCell(BASE, op, 'https://relay-base.omegavault.tech').state).toBe('live');
      // Robinhood cells are untouched by the Base condition.
      expect(webCell(ROBINHOOD, op, 'https://relay-base.omegavault.tech')).toEqual(webCell(ROBINHOOD, op, null));
    }
    expect(basePrivacyOffered('production', null)).toBe(false);
    expect(basePrivacyOffered('production', 'https://relay-base.omegavault.tech')).toBe(true);
    expect(basePrivacyOffered('local', null)).toBe(true);
  });

  it('wallet-signed pool calls on Base: Mainnet environment, wallet on Base, after the acknowledgement (local build)', () => {
    expect(privacyPolicy('mainnet', 8453)).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(privacyPolicy('testnet', 8453)).toMatchObject({ allowed: false, block: 'wrong_environment' });
    expect(privacyPolicy('local', 8453)).toMatchObject({ allowed: false, block: 'wrong_environment' });
    const live = { kind: 'privacy' as const, environment: 'mainnet' as const, txChainId: 8453, wallet: w };
    expect(evaluateWrite(live)).toMatchObject({ allowed: false, block: 'live_ack_required' });
    expect(evaluateWrite({ ...live, liveAck: true })).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(evaluateWrite({ ...live, liveAck: true, wallet: { connected: true, chainId: 4663 } })).toMatchObject({ allowed: false, block: 'wrong_network' });
    // Robinhood Chain is unchanged.
    expect(privacyPolicy('mainnet', 4663)).toMatchObject({ allowed: true, mode: 'live_user_signed' });
  });
});
