/**
 * Vault flow logic for the web app: the local devnet manifest and this browser's vault registry. The transaction
 * builders and checks live in @omega/security (vaultCore.ts) so the extension builds exactly the same transactions.
 */
import { z } from 'zod';
import { createStore } from '../lib/store.ts';
import { load, save } from '../lib/persist.ts';
import { networkByChainId } from '@omega/domain';
export { VAULT_FACTORY_ABI, VAULT_ABI, VAULT_TRANSFER_ABI, RECOVERY_DELAY_PRESETS_DAYS, recoveryDelaySeconds, buildCreateVaultTx, predictVault, buildNativeDepositTx, txMaterial, readVault, newPairingOffer, PAIRING_SECONDS, fingerprint, randomHex32, saltedDigest, planVaultWithdraw, vaultStepsGate, vaultCreateFeeText, vaultFactoryFor, vaultFactoriesFor, vaultCreationMode, allowsNoDelay, delayText, vaultWithdrawFee, buildVaultTransferTx, checkVaultTransferTx, resolveVaultCreation, type CreateVaultInput, type OnchainVaultState, type PairingDisplay, type VaultBuiltTx, type VaultCheck, type VaultCreationOutcome, type VaultStepsGate, type VaultWithdrawInput, type VaultWithdrawPlan } from '@omega/security';

/** The network a vault lives on, for labels ("Robinhood Chain 4663", "Base 8453", "Local devnet 31337"). */
export function vaultNetworkName(chainId: number): string {
  return chainId === 31337 ? 'Local devnet' : chainId === 4663 ? 'Robinhood Chain' : chainId === 46630 ? 'Robinhood Chain Testnet' : chainId === 8453 ? 'Base' : networkByChainId(chainId)?.name ?? `Chain ${chainId}`;
}

// ---- local devnet manifest ----
export const DevnetManifestSchema = z
  .object({
    chainId: z.literal(31337),
    factory: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    verifier: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    verifierKind: z.enum(['MLDSA65Verifier', 'MockVerifier_TESTONLY']),
    deployedAt: z.string(),
    note: z.string().optional(),
    /** Privacy stack (validated separately by privacy/config.ts DevnetPrivacySchema). */
    privacy: z.unknown().optional(),
    testToken: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  })
  .strict();
export type DevnetManifest = z.infer<typeof DevnetManifestSchema>;

/** Written by apps/web/e2e/devnet.mjs into public/devnet.json. Absent → vault creation can't be submitted. */
export async function loadDevnetManifest(fetchFn: typeof fetch = fetch): Promise<DevnetManifest | null> {
  try {
    const r = await fetchFn('/devnet.json', { cache: 'no-store' });
    if (!r.ok) return null;
    const p = DevnetManifestSchema.safeParse(await r.json());
    return p.success ? p.data : null;
  } catch {
    return null;
  }
}

// ---- vault registry (public data only) ----
export const VaultRecordSchema = z
  .object({
    id: z.string(),
    label: z.string().max(64),
    chainId: z.number().int(),
    deviceKeyHash: z.string().regex(/^0x[0-9a-f]{64}$/),
    recoveryKeyHash: z.string().regex(/^0x[0-9a-f]{64}$/),
    recoveryDelay: z.string().regex(/^\d+$/),
    userSalt: z.string().regex(/^0x[0-9a-f]{64}$/),
    challengeHash: z.string().regex(/^0x[0-9a-f]{64}$/),
    factory: z.string().regex(/^0x[0-9a-f]{40}$/).nullable(),
    predicted: z.string().regex(/^0x[0-9a-f]{40}$/).nullable(),
    address: z.string().regex(/^0x[0-9a-f]{40}$/).nullable(),
    createJobId: z.string().nullable(),
    kit: z.object({ createdAt: z.number().int(), downloaded: z.boolean(), verifiedAt: z.number().int().nullable(), verifiedAgainst: z.enum(['local_record', 'onchain']).nullable() }).strict(),
    createdAt: z.number().int(),
    /** How this browser got its key for the vault: made the vault, linked by QR pairing, or recovered with the kit. */
    origin: z.enum(['created', 'linked', 'recovered']).optional(),
    /**
     * How the recovery key is backed up: a kit file (older vaults), its own 24 words, or the 24 words of this browser's
     * Omega Wallet (one phrase for wallet and vault). Missing = kit.
     */
    backup: z.enum(['kit', 'words', 'wallet']).optional(),
    /**
     * Wallets that see this vault (lowercase addresses; owner 2026-12-17: a vault shows only for the wallet that made
     * or imported it). Missing = older record, shown to any connected wallet. Empty = disconnected from every wallet:
     * kept (with its key) so "Import vault" with the 24 words brings it back.
     */
    owners: z.array(z.string().regex(/^0x[0-9a-f]{40}$/)).max(20).optional(),
    /**
     * createVault's two possession proofs, signed when the vault was set up (public data: keys and signatures, no
     * secret). They let "Activate vault" send the creation with one click, without the password or the words.
     */
    proofs: z
      .object({
        device: z.object({ publicKey: z.string().regex(/^0x[0-9a-f]{3904}$/), signature: z.string().regex(/^0x[0-9a-f]{6618}$/) }).strict(),
        recovery: z.object({ publicKey: z.string().regex(/^0x[0-9a-f]{3904}$/), signature: z.string().regex(/^0x[0-9a-f]{6618}$/) }).strict(),
      })
      .strict()
      .optional(),
    /**
     * Staged creation (Base, OmegaVaultFactoryStaged): the account both submitProof transactions must come from. The
     * proofs above sign it (creator-bound challenge), so no other account can use them. `challengeHash` then holds the
     * raw challenge given to the factory, as for createVault.
     */
    creator: z.string().regex(/^0x[0-9a-f]{40}$/).optional(),
    /** A recovery-kit replacement sent from this browser and not yet seen on chain (promoted once the vault shows it). */
    rotation: z.object({ recoveryKeyHash: z.string().regex(/^0x[0-9a-f]{64}$/), recoveryDelay: z.string().regex(/^\d+$/), sentAt: z.number().int() }).strict().optional(),
  })
  .strict();
export type VaultRecord = z.infer<typeof VaultRecordSchema>;

export const vaultsStore = createStore<VaultRecord[]>(load('vaults', z.array(VaultRecordSchema), []));
vaultsStore.subscribe(() => save('vaults', vaultsStore.get()));

export function upsertVault(v: VaultRecord): void {
  vaultsStore.set((all) => [VaultRecordSchema.parse(v), ...all.filter((x) => x.id !== v.id)]);
}
/** True when this connected wallet should see the vault. */
export function vaultVisibleTo(v: VaultRecord, account: string | null | undefined): boolean {
  if (!account) return false;
  return v.owners === undefined || v.owners.includes(account.toLowerCase());
}
/** Shows the vault for this wallet too. */
export function addVaultOwner(id: string, account: string): void {
  const a = account.toLowerCase();
  vaultsStore.set((all) => all.map((x) => (x.id === id ? VaultRecordSchema.parse({ ...x, owners: [...new Set([...(x.owners ?? []), a])] }) : x)));
}
/** Hides the vault from this wallet ("Disconnect vault"). The record and key stay, for "Import vault". */
export function removeVaultOwner(id: string, account: string): void {
  const a = account.toLowerCase();
  vaultsStore.set((all) => all.map((x) => (x.id === id ? VaultRecordSchema.parse({ ...x, owners: (x.owners ?? []).filter((o) => o !== a) }) : x)));
}

export function patchVault(id: string, patch: Partial<VaultRecord>): void {
  vaultsStore.set((all) => all.map((x) => (x.id === id ? VaultRecordSchema.parse({ ...x, ...patch }) : x)));
}

export type VaultPhase = 'needs_kit' | 'needs_verification' | 'ready_to_build' | 'built' | 'deployed';

export function vaultPhase(v: VaultRecord): VaultPhase {
  if (v.address) return 'deployed';
  // A words-backed vault has nothing to download; its proofs were signed at set-up, so it goes straight to Activate.
  if (v.backup === 'words' || v.backup === 'wallet') return v.createJobId ? 'built' : 'ready_to_build';
  if (!v.kit.downloaded) return 'needs_kit';
  if (!v.kit.verifiedAt) return 'needs_verification';
  if (v.createJobId) return 'built';
  return 'ready_to_build';
}

