export const LAB_EXHIBITS = [
  { id: 'deposit', no: 'E1', name: 'Mock deposit', line: 'Move demo funds from a wallet into a vault and watch finality.' },
  { id: 'approval', no: 'E2', name: 'Transaction approval', line: 'A site asks for an unlimited approval. Decide what to sign.' },
  { id: 'shielded', no: 'E3', name: 'Simulated shielded transfer', line: 'Deposit into a pool, withdraw to someone else, see what the ledger shows.' },
  { id: 'recovery', no: 'E4', name: 'Mock recovery', line: 'Lose your devices, or have your recovery kit stolen.' },
  { id: 'compare', no: 'E5', name: 'Find the link', line: 'Try to match a withdrawal to its deposit in synthetic data.' },
] as const;
export type ExhibitId = (typeof LAB_EXHIBITS)[number]['id'];
