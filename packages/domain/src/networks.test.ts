import { describe, expect, it } from 'vitest';
import { ARBITRUM, BASE, CAPABILITIES, ETHEREUM, OPTIMISM, UNICHAIN, CLIENTS, ROBINHOOD, WALLET_NETWORKS, capabilityCell, cellUsable, networkByChainId, offeredNetworks, withBuildConditions } from './networks.ts';

describe('network registry and capability matrix', () => {
  it('identifies networks by CAIP-2 id and chain id, home first', () => {
    expect(WALLET_NETWORKS.map((n) => n.id)).toEqual(['eip155:4663', 'eip155:8453', 'eip155:42161', 'eip155:10', 'eip155:130', 'eip155:1']);
    expect(networkByChainId(42161)).toBe(ARBITRUM);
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

  it('offers no $OMEGA or app sessions on Base yet', () => {
    for (const op of ['buy_omega', 'dapp_sessions'] as const) {
      expect(capabilityCell('web', BASE, op).state, op).toBe('unsupported');
    }
    expect(capabilityCell('web', BASE, 'bridge').state).toBe('unsupported');
  });

  it('Base privacy: local until the build has a Base relayer, then live in production', () => {
    for (const op of ['private_receive', 'private_spend', 'private_swap'] as const) {
      const c = capabilityCell('web', BASE, op);
      expect(c.state, op).toBe('local');
      expect(c.liveWhen, op).toBe('base_privacy_relayer');
      expect(c.evidence).toContain('contracts/deployments/8453/privacy.json');
      expect(cellUsable(c, 'production'), op).toBe(false);
      expect(cellUsable(c, 'local'), op).toBe(true);
      expect(cellUsable(withBuildConditions(c, { base_privacy_relayer: false }), 'production'), op).toBe(false);
      const on = withBuildConditions(c, { base_privacy_relayer: true });
      expect(on.state, op).toBe('live');
      expect(cellUsable(on, 'production'), op).toBe(true);
      for (const cl of ['mobile', 'sdk'] as const) expect(capabilityCell(cl, BASE, op).state).toBe('unsupported');
      expect(cellUsable(capabilityCell('extension', BASE, op), 'local'), op).toBe(false);
    }
    // A condition never promotes a cell that is not local.
    expect(withBuildConditions(capabilityCell('web', BASE, 'buy_omega'), { base_privacy_relayer: true }).state).toBe('unsupported');
  });

  it('offers Base balances, receive, sends, checks and swaps live in the web app (Base deployment, 2026-12-21)', () => {
    for (const op of ['discover', 'watch', 'receive', 'send', 'simulation', 'swap'] as const) {
      expect(capabilityCell('web', BASE, op).state, op).toBe('live');
      expect(cellUsable(capabilityCell('web', BASE, op), 'production'), op).toBe(true);
    }
    // Swaps on Base only through Omega's swap contract, with the Omega fee (the page also needs its deployment).
    expect(capabilityCell('web', BASE, 'swap').reason).toMatch(/Omega’s swap contract on Base/);
    expect(capabilityCell('web', BASE, 'swap').reason).toMatch(/0\.30%.*0\.10%/);
    expect(capabilityCell('web', BASE, 'swap').evidence).toContain('contracts/deployments/8453/omega.json');
    expect(capabilityCell('web', BASE, 'approval_management').state).toBe('planned');
    for (const c of ['mobile', 'sdk'] as const) expect(capabilityCell(c, BASE, 'swap').state).toBe('unsupported');
  });

  it('Base in the browser extension: balances, receive, sends, checks and swaps, capped like every extension cell until it is released', () => {
    for (const op of ['discover', 'watch', 'receive', 'send', 'simulation', 'swap'] as const) {
      const c = capabilityCell('extension', BASE, op);
      // The extension is not released yet (feature registry): the same cap as its Robinhood Chain cells.
      expect(c.state, op).toBe(capabilityCell('extension', ROBINHOOD, 'send').state === 'live' ? 'live' : 'local');
      expect(c.evidence).toContain('apps/extension/e2e/baseFork.mjs');
      expect(c.evidence).toContain('contracts/deployments/8453/omega.json');
      expect(cellUsable(c, 'local'), op).toBe(true);
    }
    expect(capabilityCell('extension', BASE, 'swap').reason).toMatch(/Omega’s swap contract on Base/);
    // Not wired in the extension: never usable, whatever the build.
    for (const op of ['dapp_sessions', 'bridge', 'buy_omega', 'approval_management', 'vault_deposit', 'protected_withdrawal', 'recovery', 'private_receive', 'private_spend', 'private_swap'] as const) {
      const c = capabilityCell('extension', BASE, op);
      expect(['unsupported', 'planned'], op).toContain(c.state);
      expect(cellUsable(c, 'local'), op).toBe(false);
    }
  });

  it('offers vaults on Base in the web app (staged factory, two-step creation), in the web app only', () => {
    for (const op of ['vault_deposit', 'protected_withdrawal', 'recovery'] as const) {
      const c = capabilityCell('web', BASE, op);
      expect(c.state, op).toBe('live');
      expect(cellUsable(c, 'production'), op).toBe(true);
      expect(c.evidence).toContain('apps/web/e2e/base-vault-fork.mjs');
      for (const client of ['mobile', 'sdk'] as const) expect(capabilityCell(client, BASE, op).state).toBe('unsupported');
      expect(cellUsable(capabilityCell('extension', BASE, op), 'local'), op).toBe(false);
    }
    expect(capabilityCell('web', BASE, 'vault_deposit').reason).toMatch(/two steps/);
    expect(capabilityCell('web', BASE, 'protected_withdrawal').reason).toMatch(/0\.10%/);
  });

  it('offers Base in production web builds; other clients stay on Robinhood Chain, which is always offered', () => {
    expect(offeredNetworks('web', 'production')).toEqual([ROBINHOOD, BASE]);
    for (const c of ['extension', 'mobile', 'sdk'] as const) expect(offeredNetworks(c, 'production')).toEqual([ROBINHOOD]);
    expect(offeredNetworks('web', 'local')).toEqual([ROBINHOOD, BASE, ARBITRUM, OPTIMISM, UNICHAIN, ETHEREUM]);
    for (const c of ['mobile', 'sdk'] as const) expect(offeredNetworks(c, 'local')).toEqual([ROBINHOOD]);
    // The extension offers Base in dev / e2e builds; in release builds once the extension is released.
    expect(offeredNetworks('extension', 'local')).toEqual([ROBINHOOD, BASE]);
    expect(cellUsable({ state: 'paused', reason: 'x', restrictions: [], dependsOn: [], evidence: [], owner: 'engineering' }, 'local')).toBe(false);
  });

  it('offers Arbitrum One, OP Mainnet, Unichain and Ethereum read-only in local builds only (contracts prepared, not deployed)', () => {
    for (const n of [ARBITRUM, OPTIMISM, UNICHAIN, ETHEREUM]) {
      for (const op of CAPABILITIES) {
        const c = capabilityCell('web', n, op);
        expect(['live', 'reviewed_pilot', 'testnet'], `${n.short} ${op}`).not.toContain(c.state);
        expect(cellUsable(c, 'production'), `${n.short} ${op}`).toBe(false);
      }
      for (const op of ['discover', 'watch', 'receive'] as const) {
        expect(capabilityCell('web', n, op).state).toBe('local');
        expect(capabilityCell('web', n, op).restrictions).toContain('read_only');
      }
      // Sends and checks need no Omega contract: local builds only until the network's core is deployed.
      for (const op of ['send', 'simulation'] as const) expect(capabilityCell('web', n, op).state).toBe('local');
      for (const op of ['swap', 'vault_deposit', 'protected_withdrawal', 'recovery', 'private_receive', 'private_spend', 'private_swap'] as const) expect(capabilityCell('web', n, op).state).toBe('planned');
      expect(capabilityCell('web', n, 'buy_omega').state).toBe('unsupported');
      for (const c of ['mobile', 'sdk'] as const) expect(capabilityCell(c, n, 'discover').state).toBe('unsupported');
      for (const op of CAPABILITIES) expect(cellUsable(capabilityCell('extension', n, op), 'local'), `${n.short} extension ${op}`).toBe(false);
    }
  });

  it('opens a next network feature by feature as its deployments file fills (core, swap, vaults, privacy)', () => {
    for (const n of [ARBITRUM, OPTIMISM, UNICHAIN, ETHEREUM]) {
      // A swap router without the core record changes nothing.
      expect(capabilityCell('web', n, 'swap', { swap: true }).state).toBe('planned');
      const core = { core: true };
      for (const op of ['discover', 'watch', 'receive', 'send', 'simulation'] as const) {
        expect(capabilityCell('web', n, op, core).state, `${n.short} ${op}`).toBe('live');
        expect(capabilityCell('web', n, op, core).reason).not.toMatch(/Local builds only/);
      }
      expect(offeredNetworks('web', 'production', (id) => (id === n.chainId ? core : {}))).toEqual([ROBINHOOD, BASE, n]);
      expect(capabilityCell('web', n, 'swap', core).state).toBe('planned');
      const swap = capabilityCell('web', n, 'swap', { core: true, swap: true });
      expect(swap.state).toBe('live');
      expect(swap.reason).toContain(`Omega’s swap contract on ${n.name}`);
      for (const op of ['vault_deposit', 'protected_withdrawal', 'recovery'] as const) {
        expect(capabilityCell('web', n, op, core).state).toBe('planned');
        expect(capabilityCell('web', n, op, { core: true, vaults: true }).state).toBe('live');
      }
      expect(capabilityCell('web', n, 'vault_deposit', { core: true, vaults: true }).reason).toMatch(n.chainId === 42161 ? /one transaction/ : /two steps/);
      for (const op of ['private_receive', 'private_spend', 'private_swap'] as const) {
        const c = capabilityCell('web', n, op, { core: true, privacy: true });
        expect(c.state).toBe('local');
        expect(c.liveWhen).toBe(`privacy_relayer_${n.chainId}`);
        expect(withBuildConditions(c, { [`privacy_relayer_${n.chainId}`]: true }).state).toBe('live');
        expect(withBuildConditions(c, { base_privacy_relayer: true }).state).toBe('local');
      }
      // The extension: Base's operations, capped until the extension is released.
      const ext = capabilityCell('extension', n, 'swap', { core: true, swap: true });
      expect(ext.state).toBe(capabilityCell('extension', ROBINHOOD, 'send').state === 'live' ? 'live' : 'local');
      expect(capabilityCell('extension', n, 'vault_deposit', { core: true, vaults: true }).state).toBe('planned');
    }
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
