/**
 * Versioned, typed message schema (zod). Every message between extension contexts goes through `parseRequest`.
 * There is deliberately NO generic "sign" or "eval" message: the extension never signs arbitrary bytes for a page
 * (see DECISIONS.md D-EXT-01). The only signing messages name a reviewed job (jobs.signLocal), carry a typed vault
 * structure for the device key (vault.signAction, vault.signPossession), or a typed vault structure for the recovery key
 * made from the 24 backup words (vault.signRecoveryPossession, vault.signRecoveryRequest); all are for extension pages only.
 */
import { z } from 'zod';
import { isAddress } from 'viem';
import { MAX_CALLDATA_HEX, MAX_MESSAGE_BYTES, MESSAGE_VERSION } from './constants.ts';

export const addressSchema = z.string().refine((s) => isAddress(s, { strict: true }), 'invalid or mis-checksummed address');
const hex = z.string().regex(/^0x[0-9a-fA-F]*$/).max(MAX_CALLDATA_HEX);
const txHash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const decimal = z.string().regex(/^\d{1,78}$/);
const origin = z.string().max(253 + 16).regex(/^https?:\/\/[^/\s?#]+$/);
const chainId = z.number().int().positive().max(2 ** 32);
const id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
/** A non-negative integer amount in wei, as a decimal string (no float rounding). */
const weiString = z.string().regex(/^\d{1,40}$/);

const b32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const plainAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const VaultActionInput = z
  .object({
    actionType: z.number().int().min(1).max(32),
    deviceKeyHash: b32,
    asset: plainAddress,
    amount: decimal,
    recipient: plainAddress,
    target: plainAddress,
    dataHash: b32,
    extra: b32,
    maxFee: decimal,
    feeRecipient: plainAddress,
    nonce: decimal,
    expiry: decimal,
  })
  .strict();
const proof = z.object({ publicKey: z.string().regex(/^0x[0-9a-f]{3904}$/), signature: z.string().regex(/^0x[0-9a-f]{6618}$/) }).strict();
/** Where the vault backup words come from: the built-in wallet's own 24, new ones made in the worker, or typed in. */
const typedWords = z.object({ words: z.string().min(1).max(400) }).strict();
const RecoveryRequestInput = z.object({ newDeviceKeyHash: b32, challengeHash: b32, recoveryNonce: decimal, expiry: decimal }).strict();
export const VaultLinkInput = z
  .object({
    chainId,
    address: z.string().regex(/^0x[0-9a-f]{40}$/),
    label: z.string().trim().min(1).max(40),
    origin: z.enum(['created', 'linked', 'recovered', 'added']),
    /** Creation inputs, kept until the vault exists on chain (all public). */
    create: z
      .object({
        factory: z.string().regex(/^0x[0-9a-f]{40}$/),
        recoveryKeyHash: z.string().regex(/^0x[0-9a-f]{64}$/),
        recoveryDelay: z.string().regex(/^\d{1,20}$/),
        userSalt: z.string().regex(/^0x[0-9a-f]{64}$/),
        challengeHash: z.string().regex(/^0x[0-9a-f]{64}$/),
        jobId: z.string().max(64).optional(),
        /** Both createVault possession proofs (public), kept so "Activate vault" works again without a secret. */
        proofs: z.object({ device: proof, recovery: proof }).strict().optional(),
      })
      .strict()
      .optional(),
    backup: z.enum(['kit', 'words', 'wallet']).optional(),
  })
  .strict();

const MaterialInput = z
  .object({
    chainId,
    destinationChainId: chainId.optional(),
    from: addressSchema,
    to: addressSchema,
    assetId: z.string().min(1).max(120),
    amountRaw: decimal,
    valueRaw: decimal.optional(),
    calldataHash: hex.optional(),
    recipient: addressSchema.optional(),
    slippageBps: z.number().int().min(0).max(10_000).optional(),
    providerId: z.string().max(64).optional(),
  })
  .strict();

const TxPayload = z.object({ to: addressSchema, data: hex, value: decimal, chainId }).strict();

const UiEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('OPEN_REVIEW') }).strict(),
  z.object({ type: z.literal('USER_CONFIRMED'), reviewedDigest: z.string().max(80) }).strict(),
  z.object({ type: z.literal('USER_REJECTED') }).strict(),
  z.object({ type: z.literal('CANCEL') }).strict(),
]);

/** Requests that only extension pages (popup, side panel, dashboard, onboarding) may send. */
export const InternalRequests = {
  'state.get': z.object({}).strict(),
  'onboarding.complete': z.object({ choice: z.enum(['demo', 'watch', 'pair', 'skip']) }).strict(),
  'demo.set': z.object({ enabled: z.boolean() }).strict(),
  'watch.set': z.object({ address: addressSchema, label: z.string().max(40).optional() }).strict(),
  'watch.clear': z.object({}).strict(),
  'chain.select': z.object({ chainId }).strict(),
  'vault.create': z.object({ passphrase: z.string().min(10).max(1024), label: z.string().min(1).max(64) }).strict(),
  'vault.unlock': z.object({ passphrase: z.string().min(1).max(1024) }).strict(),
  /** Re-encrypt a device key whose KDF settings are below today's minimum (unlock refuses it with `weak_kdf`). */
  'vault.reencrypt': z.object({ passphrase: z.string().min(1).max(1024) }).strict(),
  'vault.lock': z.object({}).strict(),
  'vault.touch': z.object({}).strict(),
  'vault.selfTest': z.object({}).strict(),
  /**
   * QR pairing, device B side (docs/key-lifecycle.md §5): answer another device's `omega-pair:v1?…` offer with this
   * device's EXISTING key (public key + proof of possession). Needs the key unlocked. Returns public data only; it
   * signs nothing on chain and changes no state (the other device approves and submits ENROLL_DEVICE).
   */
  'vault.pairAnswer': z.object({ offer: z.string().min(1).max(512), label: z.string().min(1).max(64) }).strict(),
  'vault.wipe': z.object({ confirmText: z.string().max(64), backupAcknowledged: z.literal(true) }).strict(),
  /**
   * Device authorization of ONE vault action (docs/key-lifecycle.md §6.1), for the vault screens of this extension.
   * The page shows the decoded action first. The worker validates the action again, refuses one that names another
   * device key, signs the vault digest (chain id + vault in the domain) and verifies it locally. Public output only.
   */
  'vault.signAction': z.object({ chainId, vault: addressSchema, action: VaultActionInput }).strict(),
  /** Proof of possession of this device key for a vault and challenge (§6.2): vault creation and recovery. */
  'vault.signPossession': z.object({ chainId, vault: addressSchema, challengeHash: b32 }).strict(),
  // ---- vault backup words (src/shared/vaultWords.ts). The words stay in the worker; only vault.words.new shows them.
  /** 24 new backup words, shown once to be written down. The worker keeps them (storage.session) until used. */
  'vault.words.new': z.object({}).strict(),
  /** Three of the new words typed back; compared in the worker. Signing with new words needs this first. */
  'vault.words.check': z.object({ answers: z.array(z.object({ index: z.number().int().min(0).max(23), word: z.string().max(32) }).strict()).length(3) }).strict(),
  'vault.words.clear': z.object({}).strict(),
  /** Public key hash of the recovery key some words make on a chain. Signs nothing. */
  'vault.recoveryKey': z.object({ chainId, source: z.union([z.literal('wallet'), z.literal('pending'), typedWords]) }).strict(),
  /**
   * Proof of possession (role RECOVERY) for a vault and challenge, with the recovery key made from the wallet's own 24
   * words or from new, checked words: createVault and ROTATE_RECOVERY. Same typed structure as vault.signPossession.
   */
  'vault.signRecoveryPossession': z.object({ chainId, vault: addressSchema, challengeHash: b32, source: z.enum(['wallet', 'pending']) }).strict(),
  /**
   * Recovery request (OmegaVaultRecovery) signed with the 24 words: typed fields only, the new device must be THIS
   * browser's device key and the words must make the vault's current recovery key (both checked in the worker).
   */
  'vault.signRecoveryRequest': z.object({ chainId, vault: addressSchema, recoveryKeyHash: b32, request: RecoveryRequestInput, source: z.union([z.literal('wallet'), typedWords]) }).strict(),
  /** Remember a vault this device key belongs to (public data only: address, chain, and the creation inputs). */
  'vaults.save': VaultLinkInput,
  'vaults.remove': z.object({ chainId, address: addressSchema }).strict(),
  'recovery.recordKit': z.object({ recoveryKeyHash: z.string().regex(/^0x[0-9a-f]{64}$/) }).strict(),
  'recovery.recordVerified': z.object({ result: z.enum(['match', 'mismatch']) }).strict(),
  'jobs.list': z.object({}).strict(),
  'jobs.create': z
    .object({ kind: z.enum(['swap', 'approve', 'revoke', 'transfer', 'bridge', 'bridge_claim', 'bridge_redeem', 'hoodlock_lock', 'hoodlock_extend', 'hoodlock_withdraw', 'vault_deposit', 'vault_withdraw', 'vault_action', 'privacy_deposit', 'privacy_withdraw', 'agent_wallet']), idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/), material: MaterialInput, tx: TxPayload, quote: z.object({ quoteId: z.string().max(300), expiresAt: z.number().int(), providerId: z.string().max(64).optional() }).strict().optional(), summary: z.string().max(200), display: z.record(z.string().max(40), z.string().max(400)).refine((r) => Object.keys(r).length <= 24, 'too many display fields').optional() })
    .strict(),
  'jobs.event': z.object({ jobId: id, event: UiEvent }).strict(),
  'jobs.handoff': z.object({ jobId: id }).strict(),
  'jobs.dismiss': z.object({ jobId: id }).strict(),
  'permissions.list': z.object({}).strict(),
  'permissions.grant': z.object({ origin }).strict(),
  'permissions.revoke': z.object({ origin }).strict(),
  'review.get': z.object({ reviewId: id }).strict(),
  'review.decide': z.object({ reviewId: id, decision: z.enum(['dismissed', 'acknowledged']) }).strict(),
  'settings.update': z
    .object({
      idleLockMinutes: z.union([z.literal(1), z.literal(2), z.literal(5)]).optional(),
      motion: z.enum(['system', 'reduced', 'full']).optional(),
      sound: z.boolean().optional(),
      theme: z.enum(['system', 'graphite', 'paper']).optional(),
      notifications: z.boolean().optional(),
      textView: z.boolean().optional(),
    })
    .strict(),
  'missions.mark': z.object({ missionId: z.string().max(40), stepId: z.string().max(40) }).strict(),
  'diagnostics.preview': z.object({}).strict(),
  'addressBook.list': z.object({}).strict(),
  /** `confirmed: true` is set only by the confirmation step that shows the full address before saving. */
  'addressBook.add': z.object({ address: addressSchema, label: z.string().trim().min(1).max(40), confirmed: z.literal(true) }).strict(),
  'addressBook.remove': z.object({ address: addressSchema }).strict(),
  'audit.list': z.object({}).strict(),
  // ---- built-in wallet (src/shared/wallet.ts, src/background/wallet.ts). Secrets never come back except revealPhrase.
  'wallet.create': z.object({ password: z.string().min(10).max(1024) }).strict(),
  'wallet.import': z.object({ password: z.string().min(10).max(1024), kind: z.enum(['mnemonic', 'privateKey']), secret: z.string().min(1).max(1000) }).strict(),
  'wallet.unlock': z.object({ password: z.string().min(1).max(1024) }).strict(),
  'wallet.lock': z.object({}).strict(),
  'wallet.revealPhrase': z.object({ password: z.string().min(1).max(1024) }).strict(),
  'wallet.backupVerify': z.object({ answers: z.array(z.object({ index: z.number().int().min(0).max(23), word: z.string().max(32) }).strict()).length(3) }).strict(),
  'wallet.addAccount': z.object({ label: z.string().max(40).optional() }).strict(),
  /** Extra imported account in an existing wallet. Needs the password: the encrypted blob is re-sealed. */
  'wallet.importKey': z.object({ password: z.string().min(1).max(1024), privateKey: z.string().min(1).max(80), label: z.string().max(40).optional() }).strict(),
  'wallet.selectAccount': z.object({ address: addressSchema }).strict(),
  'wallet.renameAccount': z.object({ address: addressSchema, label: z.string().trim().min(1).max(40) }).strict(),
  'wallet.remove': z.object({ confirmText: z.string().max(64), backupAcknowledged: z.literal(true) }).strict(),
  /**
   * Private address (stealth keys, ERC-5564/6538) for one of this wallet's accounts. The worker signs OMEGA's FIXED
   * EIP-712 key message (@omega/crypto stealthKeysTypedData: no field comes from the caller except which own account)
   * and returns only the scanning half: viewing key, spending PUBLIC key and the meta-address. The spending key is
   * wiped in the worker and never leaves it. Internal channel only: a site can neither ask for this nor see the result.
   */
  'wallet.stealthKeys': z.object({ account: addressSchema }).strict(),
  'wallet.connections.list': z.object({}).strict(),
  'wallet.connections.revoke': z.object({ origin }).strict(),
  'walletRequest.get': z.object({ id }).strict(),
  /** `maxFeeWei`: the network-fee ceiling the user saw and approved (required for transactions; red team EXT-10). */
  'walletRequest.decide': z.object({ id, approve: z.boolean(), account: addressSchema.optional(), maxFeeWei: weiString.optional() }).strict(),
  /**
   * Sign + broadcast a reviewed (`authorizing`) job with the built-in wallet. `maxFeeWei` is the maximum network fee
   * (gas × maxFeePerGas) shown to the user before they approved; the worker refuses to sign above it.
   */
  'jobs.signLocal': z.object({ jobId: id, maxFeeWei: weiString }).strict(),
  /** Read-only: what the network fee would be at most for a reviewed job or a pending site transaction. Signs nothing. */
  'wallet.feeQuote': z.union([z.object({ jobId: id }).strict(), z.object({ requestId: id }).strict()]),
  // ---- WalletConnect v2 (src/background/wc.ts). Pairing only records intent; every approval goes through walletRequest.decide.
  'wc.pair': z.object({ uri: z.string().min(1).max(2048) }).strict(),
  'wc.sessions': z.object({}).strict(),
  'wc.disconnect': z.object({ topic: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
} as const;

/** Requests a granted-origin content script may send (top frame only). Origin is taken from the sender, never the payload. */
export const ContentRequests = {
  'dapp.hello': z.object({}).strict(),
  'dapp.review': z.object({ tx: z.object({ from: addressSchema.optional(), to: addressSchema, data: hex.optional(), value: decimal.optional(), chainId: chainId.optional() }).strict() }).strict(),
  /** EIP-1193 call from the "Omega" wallet provider. Signing methods only record a request and open the approval window. */
  'dapp.rpc': z.object({ method: z.string().min(1).max(64), params: z.array(z.unknown()).max(4).optional() }).strict(),
  /** Collect the result of a request this origin + tab created (long poll). */
  'dapp.poll': z.object({ requestId: id }).strict(),
} as const;

/** Requests the Omega web app may send through externally_connectable (allow-listed origins only). */
export const ExternalRequests = {
  'handoff.get': z.object({ jobId: id, token: z.string().regex(/^[0-9a-f]{32}$/) }).strict(),
  'handoff.report': z.object({ jobId: id, token: z.string().regex(/^[0-9a-f]{32}$/), txHash, chainId }).strict(),
  'handoff.reject': z.object({ jobId: id, token: z.string().regex(/^[0-9a-f]{32}$/) }).strict(),
} as const;

export type InternalType = keyof typeof InternalRequests;
export type ContentType = keyof typeof ContentRequests;
export type ExternalType = keyof typeof ExternalRequests;
export type RequestType = InternalType | ContentType | ExternalType;

export type PayloadOf<T extends RequestType> = T extends InternalType
  ? z.infer<(typeof InternalRequests)[T]>
  : T extends ContentType
    ? z.infer<(typeof ContentRequests)[T]>
    : T extends ExternalType
      ? z.infer<(typeof ExternalRequests)[T]>
      : never;

/** Mutating types are recorded in the request ledger so a replayed id never runs twice. */
export const MUTATING: ReadonlySet<RequestType> = new Set<RequestType>([
  'onboarding.complete', 'demo.set', 'watch.set', 'watch.clear', 'chain.select', 'vault.create', 'vault.unlock', 'vault.reencrypt', 'vault.lock', 'vault.wipe', 'vault.words.check', 'vault.words.clear',
  'recovery.recordKit', 'recovery.recordVerified', 'vaults.save', 'vaults.remove', 'jobs.create', 'jobs.event', 'jobs.handoff', 'jobs.dismiss', 'permissions.grant', 'permissions.revoke',
  'review.decide', 'settings.update', 'missions.mark', 'addressBook.add', 'addressBook.remove', 'dapp.review', 'handoff.report', 'handoff.reject',
  'wallet.create', 'wallet.import', 'wallet.unlock', 'wallet.lock', 'wallet.backupVerify', 'wallet.addAccount', 'wallet.importKey', 'wallet.selectAccount', 'wallet.renameAccount',
  'wallet.remove', 'wallet.connections.revoke', 'walletRequest.decide', 'jobs.signLocal', 'dapp.rpc',
  'wc.pair', 'wc.disconnect',
]);

/** Requests whose response must never be cached in the ledger (would duplicate secrets or be large). */
export const NO_LEDGER_PAYLOAD: ReadonlySet<RequestType> = new Set<RequestType>(['vault.signAction', 'vault.signPossession', 'vault.signRecoveryPossession', 'vault.signRecoveryRequest', 'vault.words.new', 'vault.words.check', 'vault.recoveryKey', 'vault.create', 'vault.unlock', 'vault.reencrypt', 'wallet.create', 'wallet.import', 'wallet.unlock', 'wallet.revealPhrase', 'wallet.importKey', 'wallet.backupVerify', 'wallet.stealthKeys',
  // Not mutating (never recorded), listed so the large answer is never cached even if that changes.
  'vault.pairAnswer']);

export const Envelope = z
  .object({ v: z.literal(MESSAGE_VERSION), id, type: z.string().max(40), payload: z.unknown() })
  .strict();

export type ErrorCode =
  | 'too_large' | 'malformed' | 'bad_version' | 'unknown_type' | 'forbidden_sender' | 'forbidden_type' | 'rate_limited'
  | 'invalid_payload' | 'in_progress' | 'not_found' | 'locked' | 'bad_passphrase' | 'weak_kdf' | 'conflict' | 'expired' | 'unavailable'
  | 'permission_missing' | 'internal';

export interface OkResponse<T = unknown> { v: 1; id: string; ok: true; data: T }
export interface ErrResponse { v: 1; id: string; ok: false; error: { code: ErrorCode; message: string } }
export type Response<T = unknown> = OkResponse<T> | ErrResponse;

export class MessageError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
  }
}

export function byteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? '').length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export type ParsedRequest = { id: string; type: RequestType; payload: unknown };

/** Size → envelope → version → known type for this channel → payload schema. Throws MessageError. */
export function parseRequest(raw: unknown, channel: 'internal' | 'content' | 'external'): ParsedRequest {
  if (byteLength(raw) > MAX_MESSAGE_BYTES) throw new MessageError('too_large', 'message exceeds size limit');
  if (typeof raw === 'object' && raw !== null && 'v' in raw && (raw as { v: unknown }).v !== MESSAGE_VERSION) {
    throw new MessageError('bad_version', 'unsupported message version');
  }
  const env = Envelope.safeParse(raw);
  if (!env.success) throw new MessageError('malformed', 'malformed envelope');
  const table: Record<string, z.ZodTypeAny> = channel === 'internal' ? InternalRequests : channel === 'content' ? ContentRequests : ExternalRequests;
  const all = { ...InternalRequests, ...ContentRequests, ...ExternalRequests } as Record<string, z.ZodTypeAny>;
  if (!Object.hasOwn(all, env.data.type)) throw new MessageError('unknown_type', 'unknown message type');
  if (!Object.hasOwn(table, env.data.type)) throw new MessageError('forbidden_type', `type not allowed on ${channel} channel`);
  const schema = table[env.data.type]!;
  const p = schema.safeParse(env.data.payload ?? {});
  if (!p.success) throw new MessageError('invalid_payload', p.error.issues.map((i) => `${i.path.join('.') || 'payload'}: ${i.message}`).join('; ').slice(0, 300));
  return { id: env.data.id, type: env.data.type as RequestType, payload: p.data };
}
