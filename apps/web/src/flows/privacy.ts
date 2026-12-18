/**
 * Privacy page data: what is visible for each action, pool status, the 0xbow integration gates (ADR-002 §6), and
 * local inspection of a note backup file without displaying secrets (docs/privacy-notes.md §1, §6, §7).
 */
import { PRIVACY_ADDON_LIVE } from '@omega/domain';
import { z } from 'zod';

export type Visibility = 'public' | 'hidden' | 'depends';

export interface VisibilityRow {
  field: string;
  deposit: Visibility;
  withdraw: Visibility;
  swap: Visibility;
  bridge: Visibility;
  note: string;
}

/** For the OMEGA privacy pool (0xbow-v1 style). Deposits and withdrawals are public transactions. */
export const VISIBILITY: readonly VisibilityRow[] = [
  { field: 'Depositing address', deposit: 'public', withdraw: 'hidden', swap: 'public', bridge: 'public', note: 'The deposit transaction is public. The withdrawal does not name the depositor.' },
  { field: 'Asset and amount', deposit: 'public', withdraw: 'public', swap: 'public', bridge: 'public', note: 'Amounts are public on both ends; unusual amounts can link a deposit to a withdrawal.' },
  { field: 'Recipient', deposit: 'hidden', withdraw: 'public', swap: 'public', bridge: 'public', note: 'The withdrawal recipient is public.' },
  { field: 'Link deposit → withdrawal', deposit: 'depends', withdraw: 'depends', swap: 'public', bridge: 'public', note: 'Hidden only by the zero-knowledge proof and the number of deposits it hides among; timing and amounts can still correlate.' },
  { field: 'Relayer and fee', deposit: 'hidden', withdraw: 'public', swap: 'public', bridge: 'public', note: 'If a relayer submits the withdrawal, its address and fee are public.' },
  { field: 'Timing', deposit: 'public', withdraw: 'public', swap: 'public', bridge: 'public', note: 'Block times are public everywhere.' },
  { field: 'Your IP address', deposit: 'depends', withdraw: 'depends', swap: 'depends', bridge: 'depends', note: 'RPC providers, relayers and the API can see your IP and timing. Omega does not hide your IP address or network traffic.' },
];

export const POOLS = [
  { name: 'OMEGA privacy pool (0xbow-v1 style)', where: PRIVACY_ADDON_LIVE ? 'Robinhood Chain 4663 (ETH and USDG pools)' : 'Test network only', status: PRIVACY_ADDON_LIVE ? ('Live' as const) : ('Coming soon' as const), detail: PRIVACY_ADDON_LIVE ? 'Proofs are made in your browser with PLONK on the public Hermez Powers of Tau, so no setup ceremony is needed.' : 'Opens after deployment. Proofs use PLONK with the public Hermez Powers of Tau, so no setup ceremony is needed.' },
  { name: 'Quantum Privacy Pool (post-quantum spend authorization)', where: PRIVACY_ADDON_LIVE ? 'Robinhood Chain 4663 (ETH and USDG pools)' : 'Test network only', status: PRIVACY_ADDON_LIVE ? ('Live' as const) : ('Coming soon' as const), detail: 'Spending needs a post-quantum signature (ML-DSA). The rest, the proofs and the encryption, is not claimed quantum resistant.' },
  { name: '0xbow Privacy Pools v2', where: 'Its code exists on Robinhood Chain 4663', status: 'Coming soon' as const, detail: '0xbow doesn’t list it for this chain yet. We will only connect after the 7 checks in the expert details below.' },
];

export const OXBOW_GATES: readonly { id: number; gate: string; state: 'open' }[] = [
  { id: 1, gate: '0xbow confirms 4663 is a supported deployment and lists pool addresses per asset.', state: 'open' },
  { id: 2, gate: 'The v2 security reports are located and read; unresolved findings recorded.', state: 'open' },
  { id: 3, gate: 'The v2 trusted-setup transcript is verified against the deployed verification keys.', state: 'open' },
  { id: 4, gate: 'Proxy admin, upgrade timelock and fee-setting powers identified (vetting fees up to 99.99 % are admin-settable on v2).', state: 'open' },
  { id: 5, gate: 'An ASP operates for 4663 with a published policy; relayer availability confirmed.', state: 'open' },
  { id: 6, gate: 'Omega’s integration (client proving, relayer, scanning) is complete and tested end to end.', state: 'open' },
  { id: 7, gate: 'A founder decision covers legal and compliance assessment for the jurisdictions served.', state: 'open' },
];

// ---- note backup inspection ----
const dec = z.string().regex(/^\d+$/);
const NoteSchema = z
  .object({
    v: z.literal(0),
    chainId: dec,
    pool: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    asset: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    scope: z.string().optional(),
    label: z.string().optional(),
    value: dec,
    nullifier: z.string().optional(),
    secret: z.string().optional(),
    authKeyIndex: z.number().int().optional(),
    precommitment: z.string().optional(),
    commitment: z.string().optional(),
    leafIndex: z.number().int().optional(),
    origin: z.object({ kind: z.enum(['deposit', 'change']), txHash: z.string(), block: z.string(), blockHash: z.string().optional() }).partial().optional(),
    status: z.enum(['pending', 'sequenced', 'finalized', 'spent', 'ragequit', 'orphaned']),
    spentBy: z.unknown().optional(),
  })
  .passthrough();

export interface NoteSummary {
  kind: 'plaintext_notes';
  count: number;
  invalid: number;
  byStatus: Record<string, number>;
  /** Per (chain, pool, asset): count and unspent total (shown only when the user asks). */
  groups: { chainId: string; pool: string; asset: string; notes: number; unspentRaw: bigint }[];
  secretsPresent: boolean;
  warning: string;
}

export type BackupInspection = NoteSummary | { kind: 'encrypted'; bytes: number; detail: string } | { kind: 'unrecognized'; detail: string };

/**
 * Inspect a backup file locally. Secrets are never returned: the summary only says whether secret fields exist.
 * A plaintext note file is itself a security problem (privacy-notes §6/§7) and the result says so.
 */
export function inspectBackup(text: string): BackupInspection {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    const bytes = new TextEncoder().encode(text).length;
    if (/^[A-Za-z0-9+/=_-]{40,}$/.test(text.trim())) return { kind: 'encrypted', bytes, detail: 'This looks like a locked (encrypted) export. Opening it needs the backup key made from your seed, which this app does not hold. Nothing was decrypted.' };
    return { kind: 'unrecognized', detail: 'Not a JSON note backup.' };
  }
  const arr = Array.isArray(json) ? json : Array.isArray((json as { notes?: unknown })?.notes) ? (json as { notes: unknown[] }).notes : null;
  if (!arr) return { kind: 'unrecognized', detail: 'Expected a list of notes (privacy-notes §1 format v0).' };
  const byStatus: Record<string, number> = {};
  const groups = new Map<string, NoteSummary['groups'][number]>();
  let invalid = 0;
  let secretsPresent = false;
  for (const raw of arr) {
    const p = NoteSchema.safeParse(raw);
    if (!p.success) {
      invalid++;
      continue;
    }
    const n = p.data;
    if (n.nullifier || n.secret || n.precommitment) secretsPresent = true;
    byStatus[n.status] = (byStatus[n.status] ?? 0) + 1;
    const key = `${n.chainId}|${n.pool.toLowerCase()}|${n.asset.toLowerCase()}`;
    const g = groups.get(key) ?? { chainId: n.chainId, pool: n.pool.toLowerCase(), asset: n.asset.toLowerCase(), notes: 0, unspentRaw: 0n };
    g.notes++;
    if (n.status !== 'spent' && n.status !== 'ragequit' && n.status !== 'orphaned') g.unspentRaw += BigInt(n.value);
    groups.set(key, g);
  }
  return {
    kind: 'plaintext_notes',
    count: arr.length - invalid,
    invalid,
    byStatus,
    groups: [...groups.values()],
    secretsPresent,
    warning: secretsPresent ? 'Careful: this file contains your secret keys in plain text. Anyone with it can spend this money. Keep it offline and locked; your main backup is your seed phrase.' : 'No secret fields found in this file.',
  };
}
