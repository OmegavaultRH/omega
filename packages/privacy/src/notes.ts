/**
 * Privacy-pool notes kept on this device (docs/privacy/shielded-actions.md §2.2, §2.5). Pure data and maths; the
 * sealed storage lives in noteVault.ts. Every secret here is a decimal string inside the encrypted OMGS file and is
 * never written to localStorage, logs, diagnostics or the URL.
 *
 *   precommitment = Poseidon(nullifier, secret)
 *   commitment    = Poseidon(value, label, precommitment)        label = keccak256(SCOPE, depositNonce) mod r (on chain)
 *   nullifierHash = Poseidon(nullifier)
 *   exitCommitment = keccak256(abi.encode(exitOwner, salt))     (ShieldedExit, notes created by an action)
 */
import { z } from 'zod';
import { getAddress, type Address, type Hex } from 'viem';
import { BN254_SCALAR_FIELD, poseidon1, poseidon2, poseidon3, randomBelow, randomHex } from '@omega/crypto';
import { shieldedExitCommitment } from '@omega/sdk';
import { authKeyHashOfSeed } from './quantum.ts';

const dec = z.string().regex(/^\d{1,78}$/);
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const h32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

export const ExitSchema = z.object({ owner: addr, salt: h32, commitment: h32, adapter: addr }).strict();
export type ExitSecrets = z.infer<typeof ExitSchema>;

export const NOTE_STATUSES = ['pending', 'unspent', 'spent', 'exited'] as const;
export const ORIGIN_KINDS = ['deposit', 'change', 'action', 'received'] as const;
/** `withdraw`: a plain private withdrawal to an address (no adapter). */
export const ACTION_KINDS = ['swap', 'send', 'bridge', 'batch', 'withdraw'] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export const NoteSchema = z
  .object({
    id: z.string().regex(/^n_[0-9a-f]{16}$/),
    chainId: z.number().int().positive(),
    pool: addr,
    asset: addr,
    /** Note value in base units (after the pool's vetting fee). For `pending` the expected value. */
    value: dec,
    label: dec.optional(),
    nullifier: dec,
    secret: dec,
    precommitment: dec,
    commitment: dec.optional(),
    leafIndex: z.number().int().nonnegative().optional(),
    status: z.enum(NOTE_STATUSES),
    origin: z.object({ kind: z.enum(ORIGIN_KINDS), txHash: h32.optional(), action: z.enum(ACTION_KINDS).optional(), parent: z.string().optional() }).strict(),
    /** Present for notes an adapter deposited (ShieldedExit): the ragequit path that needs no ASP approval. */
    exit: ExitSchema.optional(),
    /**
     * Quantum Privacy Pool note: seed of its one-time ML-DSA-65 key (quantum.ts). precommitment = Poseidon(nullifier,
     * secret, authKeyHash(publicKey)); every spend needs a signature from this key.
     */
    pq: z.object({ seed: h32 }).strict().optional(),
    /** The note was deposited by this account (pool.ragequit is open to it). */
    depositor: addr.optional(),
    spentBy: z.object({ txHash: h32, action: z.enum([...ACTION_KINDS, 'exit', 'ragequit']) }).strict().optional(),
    createdAt: z.number().int(),
  })
  .strict();
export type Note = z.infer<typeof NoteSchema>;

export const ReceiveCodeRecordSchema = z
  .object({
    code: z.string().max(300),
    chainId: z.number().int().positive(),
    pool: addr,
    nullifier: dec,
    secret: dec,
    precommitment: dec,
    exit: z.object({ owner: addr, salt: h32, commitment: h32 }).strict(),
    status: z.enum(['open', 'received']),
    createdAt: z.number().int(),
  })
  .strict();
export type ReceiveCodeRecord = z.infer<typeof ReceiveCodeRecordSchema>;

/** Scanning material only: the viewing key reveals incoming stealth payments, it cannot spend them. */
export const StealthViewerRecordSchema = z
  .object({ account: addr, viewingKey: h32, spendingPublicKey: z.string().regex(/^0x0[23][0-9a-fA-F]{64}$/), metaAddress: z.string().regex(/^0x[0-9a-fA-F]{132}$/), createdAt: z.number().int() })
  .strict();
export type StealthViewerRecord = z.infer<typeof StealthViewerRecordSchema>;

export const BatchIntentRecordSchema = z
  .object({
    id: z.string().max(80),
    chainId: z.number().int().positive(),
    batchContract: addr,
    batchId: h32,
    epoch: dec,
    sourcePool: addr,
    outputPool: addr,
    amountIn: dec,
    output: z.object({ nullifier: dec, secret: dec, precommitment: dec }).strict(),
    refund: z.object({ nullifier: dec, secret: dec, precommitment: dec }).strict(),
    exit: ExitSchema,
    txHash: h32.optional(),
    createdAt: z.number().int(),
  })
  .strict();
export type BatchIntentRecord = z.infer<typeof BatchIntentRecordSchema>;

export const VaultContentsSchema = z
  .object({
    v: z.literal(1),
    notes: z.array(NoteSchema).max(2000),
    receiveCodes: z.array(ReceiveCodeRecordSchema).max(500),
    intents: z.array(BatchIntentRecordSchema).max(500),
    stealth: StealthViewerRecordSchema.nullable(),
    /** The user confirmed a backup of this file after the last change that added secrets. */
    backedUpAt: z.number().int().nullable(),
    changedAt: z.number().int(),
  })
  .strict();
export type VaultContents = z.infer<typeof VaultContentsSchema>;

export const emptyContents = (now = Date.now()): VaultContents => ({ v: 1, notes: [], receiveCodes: [], intents: [], stealth: null, backedUpAt: null, changedAt: now });

// ---------------------------------------------------------------------------------------------------- maths
export const R = BN254_SCALAR_FIELD;
/** Uniform non-zero field element. */
export const randomField = (): bigint => randomBelow(R - 1n) + 1n;

export interface NoteSecrets {
  nullifier: bigint;
  secret: bigint;
  precommitment: bigint;
}

export function newSecrets(): NoteSecrets {
  const nullifier = randomField();
  const secret = randomField();
  return { nullifier, secret, precommitment: poseidon2(nullifier, secret) };
}

export const precommitmentOf = (nullifier: bigint, secret: bigint) => poseidon2(nullifier, secret);
export const commitmentOf = (value: bigint, label: bigint, precommitment: bigint) => poseidon3(value, label, precommitment);
export const nullifierHashOf = (nullifier: bigint) => poseidon1(nullifier);

/** A fresh exit path for a note an action will create. `owner` is the address that may later ragequit it. */
export function newExit(owner: Address, adapter: Address): ExitSecrets {
  const salt = randomHex(32);
  return { owner: getAddress(owner), salt, commitment: shieldedExitCommitment(getAddress(owner), salt), adapter: getAddress(adapter) };
}

export const noteId = (): string => `n_${randomHex(8).slice(2)}`;

export function secretsRecord(s: NoteSecrets) {
  return { nullifier: s.nullifier.toString(), secret: s.secret.toString(), precommitment: s.precommitment.toString() };
}

/** Recompute everything derivable and refuse a note whose stored fields disagree (damaged or edited file). */
export function checkNote(n: Note): string | null {
  const pre = n.pq ? poseidon3(BigInt(n.nullifier), BigInt(n.secret), authKeyHashOfSeed(n.pq.seed as Hex)) : precommitmentOf(BigInt(n.nullifier), BigInt(n.secret));
  if (pre.toString() !== n.precommitment) return 'precommitment does not match the secrets';
  if (n.commitment && n.label && commitmentOf(BigInt(n.value), BigInt(n.label), BigInt(n.precommitment)).toString() !== n.commitment) return 'commitment does not match value, label and secrets';
  if (n.exit && shieldedExitCommitment(n.exit.owner as Address, n.exit.salt as Hex).toLowerCase() !== n.exit.commitment.toLowerCase()) return 'exit commitment does not match owner and salt';
  return null;
}

export const isSpendable = (n: Note) => n.status === 'unspent' && !!n.label && n.leafIndex !== undefined && !!n.commitment;

export type ExitPath =
  | { kind: 'ragequit'; by: string; text: string }
  | { kind: 'exit_ragequit'; adapter: string; owner: string; text: string }
  | { kind: 'asp_only'; text: string }
  | { kind: 'none'; text: string };

/**
 * How this note can leave the pool without an ASP-approved proof. Deposits: the depositor's own `ragequit`.
 * Notes an adapter created: `exitRagequit` on that adapter by the exit owner (ShieldedExit). Change notes keep the
 * label of the note they came from, so they inherit its path. Using either is public and links the caller to the note.
 */
export function exitPathOf(n: Note, all: readonly Note[] = []): ExitPath {
  if (n.status === 'spent' || n.status === 'exited') return { kind: 'none', text: n.status === 'spent' ? 'Spent' : 'Already exited' };
  let src: Note | undefined = n;
  for (let i = 0; i < 64 && src?.origin.kind === 'change' && src.origin.parent; i++) src = all.find((x) => x.id === src!.origin.parent);
  const base = src ?? n;
  if (base.exit ?? n.exit) {
    const e = (base.exit ?? n.exit)!;
    return { kind: 'exit_ragequit', adapter: e.adapter, owner: e.owner, text: `Emergency exit by ${short(e.owner)} (through ${short(e.adapter)}; exit ragequit). Public: it shows this money belonged to that address.` };
  }
  if (base.depositor ?? n.depositor) {
    const d = (base.depositor ?? n.depositor)!;
    return { kind: 'ragequit', by: d, text: `Emergency exit back to the account that put it in, ${short(d)} (ragequit). Public: it shows the deposit and the exit belong together.` };
  }
  return { kind: 'asp_only', text: 'No emergency exit saved on this device (no ragequit path): it can only be taken out once the pool approves it (ASP).' };
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
