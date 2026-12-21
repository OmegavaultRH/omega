import { describe, expect, it } from 'vitest';
import { BASE, CAPABILITIES, CLIENTS, ROBINHOOD, WALLET_NETWORKS, capabilityCell, cellUsable, networkByChainId, offeredNetworks } from './networks.ts';

describe('network registry and capability matrix', () => {
  it('identifies networks by CAIP-2 id and chain id, home first', () => {
    expect(WALLET_NETWORKS.map((n) => n.id)).toEqual(['eip155:4663', 'eip155:8453']);
    expect(networkByChainId(8453)).toBe(BASE);
    expect(networkByChainId(84532)).toBeUndefined(); // Base Sepolia is a different network, not offered
    expect(WALLET_NETWORKS.filter((n) => n.home)).toEqual([ROBINHOOD]);
  });

  it('has a cell with a reason for every client, network and operation', () => {
    for (const c of CLIENTS) for (const n of WALLET_NETWORKS) for (const op of CAPABILITIES) {
      const cell = capabilityCell(c, n, op);
      expect(cell.reason.length, `${c} ${n.short} ${op}`).toBeGreaterThan(10);
    }
  });

  it('offers no vaults, privacy or $OMEGA on Base yet', () => {
    for (const op of ['vault_deposit', 'protected_withdrawal', 'recovery', 'private_receive', 'private_spend', 'private_swap', 'buy_omega', 'swap', 'dapp_sessions'] as const) {
      expect(capabilityCell('web', BASE, op).state, op).toBe('unsupported');
    }
    expect(capabilityCell('web', BASE, 'send').state).toBe('local');
    expect(capabilityCell('web', BASE, 'vault_deposit').reason).toMatch(/Robinhood Chain only/);
  });

  it('keeps Base out of production builds while it is local; Robinhood is always offered', () => {
    expect(offeredNetworks('web', 'production')).toEqual([ROBINHOOD]);
    expect(offeredNetworks('web', 'local')).toEqual([ROBINHOOD, BASE]);
    for (const c of ['extension', 'mobile', 'sdk'] as const) expect(offeredNetworks(c, 'local')).toEqual([ROBINHOOD]);
    expect(cellUsable({ state: 'paused', reason: 'x', restrictions: [], dependsOn: [], evidence: [], owner: 'engineering' }, 'local')).toBe(false);
  });

  it('derives Robinhood cells from the feature registry', () => {
    const c = capabilityCell('web', ROBINHOOD, 'vault_deposit');
    expect(c.state).toBe('live');
    expect(c.evidence).toEqual(['feature:pq-vault', 'feature:web-app']);
  });

  it('does not call a Robinhood operation live in a client that is not released, and the SDK never signs', () => {
    expect(capabilityCell('mobile', ROBINHOOD, 'send').state).toBe('local');
    expect(capabilityCell('extension', ROBINHOOD, 'send').state).toBe('local');
    expect(capabilityCell('sdk', ROBINHOOD, 'swap').restrictions).toContain('no_signing');
    expect(capabilityCell('sdk', ROBINHOOD, 'dapp_sessions').state).toBe('unsupported');
  });
});
