/**
 * DEMO data. Isolated from real reads: every value from here is rendered with the inverted DEMO stamp, and demo
 * mode cannot be combined with a watched address. Numbers are synthetic and do not represent any real account.
 */
export type DemoScenario = 'demo' | 'pending' | 'final' | 'risk';

export interface DemoState {
  scenario: DemoScenario;
  vault: { label: string; ethRaw: bigint; usdcRaw: bigint };
  wallet: { ethRaw: bigint; usdcRaw: bigint };
  pending?: { kind: 'vault_deposit'; amountRaw: bigint; stage: string; submittedAt: string; tx: string };
  final?: { kind: 'vault_deposit'; amountRaw: bigint; block: bigint; tx: string };
  risk?: { id: number; title: string; detail: string; spender: string; token: string; basis: 'evidence' | 'heuristic' };
}

const E = 10n ** 18n;
const U = 10n ** 6n;

export function demoState(scenario: DemoScenario): DemoState {
  const base: DemoState = {
    scenario,
    vault: { label: 'Vault Ω-01', ethRaw: (24n * E) / 10n, usdcRaw: 1200n * U },
    wallet: { ethRaw: (75n * E) / 100n, usdcRaw: 310n * U },
  };
  if (scenario === 'pending') base.pending = { kind: 'vault_deposit', amountRaw: (5n * E) / 10n, stage: 'Waiting for L2 inclusion', submittedAt: '14:00', tx: '0x5c1e…a74b' };
  if (scenario === 'final') {
    base.vault.ethRaw = (29n * E) / 10n;
    base.wallet.ethRaw = (25n * E) / 100n;
    base.final = { kind: 'vault_deposit', amountRaw: (5n * E) / 10n, block: 1_284_330n, tx: '0x5c1e…a74b' };
  }
  if (scenario === 'risk') base.risk = { id: 1, title: 'A site can spend all your USDC', detail: 'An app you haven\'t used in 214 days has permission to take all the USDC in your wallet. That\'s risky.', spender: '0x9f3a…c21d', token: 'USDC', basis: 'evidence' };
  return base;
}
