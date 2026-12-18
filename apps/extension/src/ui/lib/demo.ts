/**
 * Demo mode fixtures. Synthetic, isolated, never mixed with live reads, never persisted as jobs, and every block
 * that shows them carries a DEMO stamp. Nothing in demo mode can be authorized.
 */
export const DEMO = {
  vaultName: 'Vault Ω-01',
  /** Synthetic demo address (not anyone's). */
  address: '0xDe00000000000000000000000000000000000001' as `0x${string}`,
  vault: { raw: 2_900_000_000_000_000_000n, decimals: 18, symbol: 'ETH' },
  wallet: { raw: 750_000_000_000_000_000n, decimals: 18, symbol: 'ETH' },
  walletSecondary: ['310.00 USDC'],
  vaultSecondary: ['1,200.00 USDC'],
  pending: { id: 'demo-p1', kind: 'deposit' as const, amountRaw: 500_000_000_000_000_000n, stage: 'confirming' as const },
  finding: {
    id: 'demo-f1',
    severity: 'warning' as const,
    targetSide: 'wallet' as const,
    label: 'An unknown app has permission to spend all your USDC',
    destinationId: 'security',
  },
  finalBlock: 1_284_331n,
  // Obviously synthetic "demo address" values; never real contracts or people (integration rule, 2026-12-14).
  spender: '0xDe00000000000000000000000000000000000Ae1',
  token: '0xDe00000000000000000000000000000000000c01',
  locks: [
    { id: 412n, token: 'DEMO-LP', amount: '1,000.00', unlock: '2027-03-01' },
    { id: 655n, token: 'DEMO', amount: '250,000.00', unlock: '2027-06-15' },
  ],
};
