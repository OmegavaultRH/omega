/**
 * Typed persistence over chrome.storage. Every key has a zod schema; reads that fail validation fall back to the
 * default (corrupt or tampered data never crashes the worker). Writes go through a per-key mutex so concurrent
 * messages cannot lose updates.
 *
 * What lives where (and nothing else):
 *   local   : settings, profile (watch address, demo flag), vault container (OMGK, encrypted only), recovery
 *             metadata (public key hash only), site grants, jobs (non-sensitive), dApp review requests, audit log,
 *             address book (labels the user typed; local only), privacy notes file (sealed OMGS ciphertext only,
 *             written by extension pages: ui/privacy/notes.ts)
 *   session : unlocked session (seed wrapped with a random session key; memory-only storage, cleared on browser
 *             exit; TRUSTED_CONTEXTS), request-id ledger
 */
import { z } from 'zod';
import { JobSchema } from '@omega/domain';
import type { StorageArea } from '../platform/ext.ts';
import { MessageError } from './messages.ts';

export const SettingsSchema = z.object({
  idleLockMinutes: z.union([z.literal(1), z.literal(2), z.literal(5)]).default(5),
  motion: z.enum(['system', 'reduced', 'full']).default('system'),
  sound: z.boolean().default(false),
  theme: z.enum(['system', 'graphite', 'paper']).default('paper'),
  notifications: z.boolean().default(false),
  textView: z.boolean().default(false),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const ProfileSchema = z.object({
  onboarded: z.boolean().default(false),
  choice: z.enum(['demo', 'watch', 'pair', 'skip']).optional(),
  demo: z.boolean().default(false),
  chainId: z.number().int().default(4663),
  watch: z.object({ address: z.string(), label: z.string().optional(), addedAt: z.number() }).optional(),
});
export type Profile = z.infer<typeof ProfileSchema>;

export const VaultRecordSchema = z.object({
  /** OMGK v1 container, base64url. Encrypted; holds the seed only. */
  container: z.string().regex(/^[A-Za-z0-9_-]+$/),
  keyHash: z.string().regex(/^0x[0-9a-f]{64}$/),
  label: z.string(),
  chainId: z.number().int(),
  createdAt: z.number(),
  kdf: z.string(),
});
export type VaultRecord = z.infer<typeof VaultRecordSchema>;

export const RecoverySchema = z.object({
  recoveryKeyHash: z.string().regex(/^0x[0-9a-f]{64}$/).optional(),
  kitCreatedAt: z.number().optional(),
  verifiedAt: z.number().optional(),
  lastResult: z.enum(['match', 'mismatch']).optional(),
});
export type RecoveryRecord = z.infer<typeof RecoverySchema>;

export const GrantSchema = z.object({ origin: z.string(), grantedAt: z.number(), scriptIds: z.array(z.string()) });
export const GrantsSchema = z.object({ grants: z.array(GrantSchema).default([]) });
export type Grant = z.infer<typeof GrantSchema>;

export const TxPayloadSchema = z.object({ to: z.string(), data: z.string(), value: z.string(), chainId: z.number(), summary: z.string(), display: z.record(z.string(), z.string()).optional() });
/** `retired`: earlier tokens of the same job, replaced after their tab fetched the transaction. Report/reject only. */
/** `retiredFetched`: fetch time and expiry of each retired token whose tab fetched the transaction (report binding). */
export const HandoffSchema = z.object({ token: z.string(), createdAt: z.number(), expiresAt: z.number(), fetchedAt: z.number().optional(), reportedAt: z.number().optional(), retired: z.array(z.string()).max(8).optional(), retiredFetched: z.record(z.string(), z.object({ fetchedAt: z.number(), expiresAt: z.number() })).optional() });
export const JobsSchema = z.object({
  jobs: z.record(z.string(), JobSchema).default({}),
  payloads: z.record(z.string(), TxPayloadSchema).default({}),
  handoffs: z.record(z.string(), HandoffSchema).default({}),
  byIdempotency: z.record(z.string(), z.string()).default({}),
  dismissed: z.array(z.string()).default([]),
  pollLog: z.record(z.string(), z.object({ at: z.number(), status: z.string(), polls: z.number() })).default({}),
});
export type JobsState = z.infer<typeof JobsSchema>;

export const ReviewSchema = z.object({
  id: z.string(),
  origin: z.string(),
  tabId: z.number(),
  receivedAt: z.number(),
  tx: z.object({ from: z.string().optional(), to: z.string(), data: z.string().optional(), value: z.string().optional(), chainId: z.number().optional() }),
  originFindings: z.array(z.object({ code: z.string(), severity: z.string(), message: z.string(), resembles: z.string().optional() })),
  decision: z.enum(['pending', 'dismissed', 'acknowledged']).default('pending'),
});
export const ReviewsSchema = z.object({ reviews: z.array(ReviewSchema).default([]) });
export type ReviewRecord = z.infer<typeof ReviewSchema>;

/**
 * Address book (local only; never sent anywhere, never in diagnostics). Entries are saved by the user after a
 * confirmation step. Recent counterparties are NOT stored here: they are derived on read from the user's own submitted
 * jobs (addresses the user sent to or called), never from received transfers, so planted poisoning transfers can't
 * become "known" (redteam-clients open item 5).
 */
export const AddressBookEntrySchema = z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), label: z.string().min(1).max(40), addedAt: z.number() });
export const AddressBookSchema = z.object({ entries: z.array(AddressBookEntrySchema).max(500).default([]) });
export type AddressBookRecord = z.infer<typeof AddressBookEntrySchema>;
export const ADDRESS_BOOK_MAX = 200;

export const AuditEntrySchema = z.object({ at: z.number(), kind: z.string(), text: z.string(), basis: z.enum(['local', 'chain', 'site']).default('local') });
export const AuditSchema = z.object({ entries: z.array(AuditEntrySchema).default([]) });
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

const ProofSchema = z.object({ publicKey: z.string().regex(/^0x[0-9a-f]{3904}$/), signature: z.string().regex(/^0x[0-9a-f]{6618}$/) });

/** Vaults this device key belongs to (public data only). */
export const VaultLinkSchema = z.object({
  chainId: z.number().int(),
  address: z.string().regex(/^0x[0-9a-f]{40}$/),
  label: z.string(),
  origin: z.enum(['created', 'linked', 'recovered', 'added']),
  addedAt: z.number(),
  create: z
    .object({
      factory: z.string(),
      recoveryKeyHash: z.string(),
      recoveryDelay: z.string(),
      userSalt: z.string(),
      challengeHash: z.string(),
      jobId: z.string().optional(),
      /** Both createVault possession proofs, signed at set-up (public data), so the vault can be activated again later. */
      proofs: z.object({ device: ProofSchema, recovery: ProofSchema }).optional(),
    })
    .optional(),
  /** What brings the vault back without a device: a kit file (older vaults), 24 backup words, or the wallet's own 24 words. */
  backup: z.enum(['kit', 'words', 'wallet']).optional(),
});
export type VaultLink = z.infer<typeof VaultLinkSchema>;
export const VaultLinksSchema = z.object({ vaults: z.array(VaultLinkSchema).max(16).default([]) });

export const MissionsSchema = z.object({ steps: z.record(z.string(), z.number()).default({}) });

export const SessionSchema = z.object({
  keyHash: z.string(),
  /** Random 32-byte session key (base64url). The seed below is wrapped with it; neither is ever written to local. */
  sessionKey: z.string(),
  nonce: z.string(),
  wrapped: z.string(),
  unlockedAt: z.number(),
  lastActivity: z.number(),
  idleMs: z.number(),
  absoluteMs: z.number(),
});
export type SessionRecord = z.infer<typeof SessionSchema>;

/**
 * New vault backup words waiting to be written down and checked (storage.session only, never local). Wrapped under a
 * random session key like the device seed. `verified` once three of them were typed back. Removed after use, on lock,
 * after PENDING_WORDS_TTL_MS, and on browser exit.
 */
export const PendingWordsSchema = z.object({ sessionKey: z.string(), nonce: z.string(), wrapped: z.string(), createdAt: z.number(), verified: z.boolean() });
export type PendingWordsRecord = z.infer<typeof PendingWordsSchema>;

export const KEYS = {
  settings: 'omega.settings',
  profile: 'omega.profile',
  vault: 'omega.vault',
  recovery: 'omega.recovery',
  grants: 'omega.grants',
  jobs: 'omega.jobs',
  reviews: 'omega.reviews',
  audit: 'omega.audit',
  missions: 'omega.missions',
  addressBook: 'omega.addressBook',
  privacyNotes: 'omega.privacyNotes',
  session: 'omega.session',
  vaults: 'omega.vaults',
  /** storage.session only: new vault backup words before they are used (src/shared/vaultWords.ts). */
  pendingWords: 'omega.pendingWords',
} as const;

/**
 * Built-in wallet (src/shared/wallet.ts). local: `wallet` (account metadata + ONE AES-256-GCM ciphertext; never a
 * plaintext key), `walletConnections` (origins the user connected and the accounts exposed to each). session (memory
 * only): `walletSession` (secrets wrapped under a random session key while unlocked), `walletRequests` (pending dApp
 * requests and their results), `walletSigning` (tx hash of a job being broadcast, so a retry never signs twice).
 */
export const WALLET_KEYS = {
  wallet: 'omega.wallet',
  connections: 'omega.walletConnections',
  session: 'omega.walletSession',
  requests: 'omega.walletRequests',
  signing: 'omega.walletSigning',
  /** WalletConnect: Omega's own list of approved sessions (what the UI shows) and the SDK's key-value store. */
  wcSessions: 'omega.wcSessions',
  wcStore: 'omega.walletconnect',
} as const;

export const WalletAccountSchema = z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), label: z.string().max(40), kind: z.enum(['hd', 'imported']), index: z.number().int().min(0).optional() });
export type WalletAccount = z.infer<typeof WalletAccountSchema>;
const b64 = z.string().regex(/^[A-Za-z0-9_-]+$/);
export const WalletRecordSchema = z.object({
  v: z.number().int(),
  kdf: z.object({ kind: z.literal('argon2id'), mKiB: z.number().int(), t: z.number().int(), p: z.number().int() }),
  salt: b64,
  nonce: b64,
  /** AES-256-GCM ciphertext of { mnemonic?, keys[] }. */
  ct: b64,
  hasMnemonic: z.boolean(),
  accounts: z.array(WalletAccountSchema).max(64),
  selected: z.string().nullable(),
  backedUp: z.boolean(),
  createdAt: z.number(),
  nextIndex: z.number().int().min(0),
});
export type WalletRecord = z.infer<typeof WalletRecordSchema>;
/** Read-modify-write slot: either a wallet or `{}` (none). */
export const WalletSlotSchema = z.union([WalletRecordSchema, z.object({}).strict()]);

export const WalletSessionSchema = z.object({ sessionKey: b64, nonce: b64, wrapped: b64, unlockedAt: z.number(), lastActivity: z.number(), idleMs: z.number(), absoluteMs: z.number() });
export type WalletSessionRecord = z.infer<typeof WalletSessionSchema>;

export const WalletConnectionSchema = z.object({ origin: z.string(), accounts: z.array(z.string()).max(64), grantedAt: z.number(), chainId: z.number().int().optional() });
export const WalletConnectionsSchema = z.object({ connections: z.array(WalletConnectionSchema).max(500).default([]) });
export type WalletConnection = z.infer<typeof WalletConnectionSchema>;

const RpcErr = z.object({ code: z.number().int(), message: z.string() });

/** A request that came through WalletConnect instead of a page (origin = the app's CLAIMED URL; see `verify`). */
export const WcViaSchema = z.object({
  kind: z.literal('walletconnect'),
  /** Session topic for requests; pairing topic for proposals. */
  topic: z.string().regex(/^[0-9a-f]{64}$/),
  /** JSON-RPC id (requests) or proposal id. */
  rpcId: z.number().int().nonnegative(),
  peer: z.object({ name: z.string().max(60), url: z.string().max(200), description: z.string().max(200) }),
  verify: z.enum(['valid', 'invalid', 'unknown', 'scam']),
});
export type WcVia = z.infer<typeof WcViaSchema>;

export const WcSessionSchema = z.object({
  topic: z.string().regex(/^[0-9a-f]{64}$/),
  peer: z.object({ name: z.string().max(60), url: z.string().max(200), description: z.string().max(200) }),
  origin: z.string().max(300),
  accounts: z.array(z.string()).max(8),
  chains: z.array(z.number().int()).max(16),
  connectedAt: z.number(),
  expiresAt: z.number(),
  verify: z.enum(['valid', 'invalid', 'unknown', 'scam']),
});
export type WcSessionRecord = z.infer<typeof WcSessionSchema>;
export const WcSessionsSchema = z.object({ sessions: z.array(WcSessionSchema).max(50).default([]) });
/** The WalletConnect SDK's own storage (session keys, pairing and history). Never holds a wallet key. */
export const WcStoreSchema = z.object({ items: z.record(z.string(), z.unknown()).default({}) });
export const WalletRequestSchema = z.object({
  id: z.string(),
  origin: z.string(),
  tabId: z.number(),
  method: z.enum(['eth_requestAccounts', 'eth_sendTransaction', 'personal_sign', 'eth_signTypedData_v4']),
  receivedAt: z.number(),
  expiresAt: z.number(),
  chainId: z.number().int(),
  account: z.string().optional(),
  tx: z.object({ from: z.string(), to: z.string(), data: z.string(), value: z.string(), gas: z.string().optional() }).optional(),
  message: z.object({ hex: z.string(), utf8: z.string().nullable() }).optional(),
  typedData: z.unknown().optional(),
  screening: z.object({ verdict: z.enum(['ok', 'caution', 'high']), findings: z.array(z.object({ code: z.string(), severity: z.string(), message: z.string() })), decoded: z.unknown().optional() }),
  originFindings: z.array(z.object({ code: z.string(), severity: z.string(), message: z.string(), resembles: z.string().optional() })),
  via: WcViaSchema.optional(),
  /** WalletConnect session proposal: the networks it asked for and the ones Omega would approve. */
  proposal: z.object({ chains: z.array(z.number().int()).max(16), requiredChains: z.array(z.number().int()).max(16), methods: z.array(z.string().max(64)).max(32) }).optional(),
  /** `signing`: claimed by an approval; never signed twice. A `signing` request older than 2 min fails closed. */
  status: z.enum(['pending', 'signing', 'approved', 'rejected', 'failed', 'expired']),
  result: z.unknown().optional(),
  error: RpcErr.optional(),
  finishedAt: z.number().optional(),
});
export type WalletRequestRecord = z.infer<typeof WalletRequestSchema>;
export const WalletRequestsSchema = z.object({ requests: z.array(WalletRequestSchema).max(100).default([]) });
export const WalletSigningSchema = z.object({ jobs: z.record(z.string(), z.object({ at: z.number(), txHash: z.string(), raw: z.string().optional() })).default({}) });

/**
 * Keys whose stored value must never be replaced when it fails validation (red team EXT-01/02): a record written by a
 * newer build, a schema tightened by an update, or bit rot would otherwise read as "empty" and the next write would
 * erase every job (and the idempotency map that stops a double job), the device key container, the site grants or the
 * address book. Writes to these keys fail closed instead; the raw value stays for diagnostics or a fixed build.
 * Cosmetic keys (audit log, missions, reviews, settings, profile) keep self-healing to their defaults.
 */
export const FAIL_CLOSED_KEYS: ReadonlySet<string> = new Set([KEYS.vault, KEYS.jobs, KEYS.grants, KEYS.addressBook, KEYS.recovery, WALLET_KEYS.wallet, WALLET_KEYS.connections, WALLET_KEYS.wcSessions]);

/** Allow-list of keys that may exist in storage.local. Tests assert nothing else is ever written there. */
export const LOCAL_KEYS: ReadonlySet<string> = new Set([KEYS.settings, KEYS.profile, KEYS.vault, KEYS.vaults, KEYS.recovery, KEYS.grants, KEYS.jobs, KEYS.reviews, KEYS.audit, KEYS.missions, KEYS.addressBook, KEYS.privacyNotes, WALLET_KEYS.wallet, WALLET_KEYS.connections, WALLET_KEYS.wcSessions, WALLET_KEYS.wcStore]);

class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

export class TypedStore {
  private locks = new Map<string, Mutex>();
  constructor(readonly area: StorageArea) {}

  async read<S extends z.ZodTypeAny>(key: string, schema: S): Promise<z.output<S> | undefined> {
    const raw = (await this.area.get(key))[key];
    if (raw === undefined) return undefined;
    const p = schema.safeParse(raw);
    return p.success ? p.data : undefined;
  }

  async readOr<S extends z.ZodTypeAny>(key: string, schema: S): Promise<z.output<S>> {
    return (await this.read(key, schema)) ?? schema.parse({});
  }

  /** True when any value (valid or not) is stored under `key`. */
  async hasRaw(key: string): Promise<boolean> {
    return (await this.area.get(key))[key] !== undefined;
  }

  async write<S extends z.ZodTypeAny>(key: string, schema: S, value: z.input<S>): Promise<void> {
    const parsed = schema.parse(value);
    await this.area.set({ [key]: parsed });
  }

  async remove(key: string): Promise<void> {
    await this.area.remove(key);
  }

  /** Serialized read-modify-write. */
  update<S extends z.ZodTypeAny, R = void>(key: string, schema: S, fn: (cur: z.output<S>) => { next: z.input<S>; result: R } | Promise<{ next: z.input<S>; result: R }>): Promise<R> {
    let m = this.locks.get(key);
    if (!m) this.locks.set(key, (m = new Mutex()));
    return m.run(async () => {
      const raw = (await this.area.get(key))[key];
      let cur: z.output<S>;
      if (raw === undefined) cur = schema.parse({});
      else {
        const p = schema.safeParse(raw);
        if (p.success) cur = p.data;
        else if (FAIL_CLOSED_KEYS.has(key)) throw new MessageError('internal', `stored ${key.replace(/^omega\./, '')} data could not be read, so nothing was changed`);
        else cur = schema.parse({});
      }
      const { next, result } = await fn(cur);
      await this.write(key, schema, next);
      return result;
    });
  }
}
