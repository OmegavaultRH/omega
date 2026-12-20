/**
 * App state. Small external store (useSyncExternalStore). Persisted part holds ONLY non-sensitive data: prefs, mode,
 * watched address, public key hashes / labels, mission progress, address book. Key material lives in
 * platform/secureKeys.ts; activity jobs in lib/jobStore.ts.
 */
import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import type { Job } from '@omega/domain';
import type { AddressBookEntry } from '@omega/security';
import type { DemoScenario } from '../lib/demo';
import { JobStore } from '../lib/jobStore';
import { BridgeRecordStore, type BridgeRecord } from '../lib/officialBridge';
import { SessionLock, type LockReason } from '../lib/lockTimer';
import type { KV } from '../lib/kv';

const PrefsSchema = z.object({
  /** Glass: 'light' is the default look, 'dark' on request; 'system' follows the phone. Legacy names migrate. */
  theme: z.preprocess((v) => (v === 'graphite' ? 'dark' : v === 'paper' ? 'light' : v), z.enum(['system', 'light', 'dark'])).default('system'),
  motion: z.boolean().default(true),
  haptics: z.boolean().default(true),
  biometrics: z.boolean().default(false),
  notifications: z.boolean().default(false),
  notificationDetails: z.boolean().default(false),
  idleMinutes: z.union([z.literal(1), z.literal(2), z.literal(5)]).default(5),
  backgroundGraceSec: z.union([z.literal(0), z.literal(30), z.literal(60)]).default(0),
  textView: z.boolean().default(false),
});
export type Prefs = z.infer<typeof PrefsSchema>;

const hash32 = z.string().regex(/^0x[0-9a-f]{64}$/);
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

const hexBytes = z.string().regex(/^0x([0-9a-f]{2})+$/);
const proof = z.object({ publicKey: hexBytes, signature: hexBytes });
export const VaultCreateSchema = z.object({
  factory: z.string().regex(/^0x[0-9a-f]{40}$/),
  recoveryKeyHash: hash32,
  recoveryDelay: z.string().regex(/^\d{1,10}$/),
  userSalt: hash32,
  challengeHash: hash32,
  proofs: z.object({ device: proof, recovery: proof }),
});
export type VaultCreateRecord = z.infer<typeof VaultCreateSchema>;

const PersistedSchema = z.object({
  v: z.literal(1),
  onboarded: z.boolean().default(false),
  mode: z.enum(['none', 'demo', 'watch']).default('none'),
  demoScenario: z.enum(['demo', 'pending', 'final', 'risk']).default('demo'),
  watch: z.object({ address: addr, chainId: z.number().int() }).nullable().default(null),
  vault: z
    .object({
      deviceKeyHash: hash32,
      deviceLabel: z.string().max(64),
      createdAt: z.number(),
      kdf: z.string(),
      /** 0 = no waiting time ("None", only on vaultFactoryV2 vaults). */
      recoveryDelayDays: z.number().int().min(0).max(90).default(7),
      /** The vault this key belongs to (set when the phone is linked, creates or recovers a vault; public). */
      address: addr.optional(),
      chainId: z.number().int().optional(),
      /** What brings the vault back: the wallet's own 24 words, 24 separate backup words, or a kit file (older vaults). */
      backup: z.enum(['wallet', 'words', 'kit']).optional(),
      /**
       * The vault set-up made on this phone: the factory inputs and BOTH signed proofs of possession (public data, no
       * secret). Kept so "Activate vault" builds the same createVault call again with one tap, without the words.
       */
      create: VaultCreateSchema.optional(),
    })
    .nullable()
    .default(null),
  /**
   * Built-in wallet: PUBLIC data only (addresses, labels, flags). The encrypted phrase lives in expo-secure-store
   * (src/wallet/keystore.ts) and is never in this object.
   */
  wallet: z
    .object({
      accounts: z.array(z.object({ address: addr, label: z.string().max(64), kind: z.enum(['hd', 'imported']), index: z.number().int().min(0).optional() })).min(1).max(20),
      selected: addr,
      backedUp: z.boolean(),
      biometric: z.boolean(),
      hasMnemonic: z.boolean(),
      createdAt: z.number(),
      kdf: z.string(),
    })
    .nullable()
    .default(null),
  /** Public reference to the separately generated recovery key (its hash), never the key or kit. */
  recovery: z.object({ keyHash: hash32, createdAt: z.number(), verifiedAt: z.number().optional() }).nullable().default(null),
  devices: z.array(z.object({ keyHash: hash32, label: z.string().max(64), addedAt: z.number(), status: z.enum(['active-local', 'enroll-prepared', 'revoke-prepared']), thisDevice: z.boolean() })).default([]),
  prefs: PrefsSchema.default(PrefsSchema.parse({})),
  missions: z.record(z.string(), z.array(z.object({ stepId: z.string(), verification: z.enum(['local_state', 'onchain_read', 'user_attested']), at: z.number() }))).default({}),
  addressBook: z.array(z.object({ address: addr, label: z.string().max(64), source: z.enum(['user', 'history']) })).default([]),
});
export type Persisted = z.infer<typeof PersistedSchema>;

export interface AppState extends Persisted {
  ready: boolean;
  jobs: Job[];
  /** Official-bridge transfers (own storage key, lib/officialBridge.ts). */
  bridges: BridgeRecord[];
  /** Memory only. */
  locked: boolean;
  lockReason: LockReason;
  lastCopiedByApp: string | null;
  errors: string[];
}

const KEY = 'omega.app.v1';
const initial = (): AppState => ({ ...PersistedSchema.parse({ v: 1 }), ready: false, jobs: [], bridges: [], locked: true, lockReason: 'not_unlocked', lastCopiedByApp: null, errors: [] });

let state: AppState = initial();
const listeners = new Set<() => void>();
let kv: KV | null = null;
let jobStore: JobStore | null = null;
let bridgeStore: BridgeRecordStore | null = null;
export const session = new SessionLock();

function emit() {
  for (const l of listeners) l();
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePersist() {
  if (!kv) return;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const { ready: _r, jobs: _j, bridges: _b, locked: _l, lockReason: _lr, lastCopiedByApp: _c, errors: _e, ...p } = state;
    kv?.setItem(KEY, JSON.stringify(p)).catch(() => undefined);
  }, 150);
}

export function setState(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>), persist = true) {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  emit();
  if (persist) schedulePersist();
}

export function getState() {
  return state;
}

export function useApp<T>(select: (s: AppState) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => select(state),
    () => select(state),
  );
}

export async function initStore(storage: KV) {
  kv = storage;
  jobStore = new JobStore(storage);
  bridgeStore = new BridgeRecordStore(storage);
  let persisted = PersistedSchema.parse({ v: 1 });
  try {
    const raw = await storage.getItem(KEY);
    if (raw) {
      const r = PersistedSchema.safeParse(JSON.parse(raw));
      if (r.success) persisted = r.data;
    }
  } catch {
    /* corrupted → defaults */
  }
  const jobs = await jobStore.load();
  const bridges = await bridgeStore.load();
  session.setPolicy({ idleMs: persisted.prefs.idleMinutes * 60_000, backgroundGraceMs: persisted.prefs.backgroundGraceSec * 1000 });
  state = { ...state, ...persisted, jobs, bridges, ready: true };
  emit();
}

export function setPrefs(p: Partial<Prefs>) {
  setState((s) => ({ prefs: { ...s.prefs, ...p } }));
  const prefs = { ...state.prefs };
  session.setPolicy({ idleMs: prefs.idleMinutes * 60_000, backgroundGraceMs: prefs.backgroundGraceSec * 1000 });
}

export async function saveJob(job: Job) {
  if (!jobStore) return;
  await jobStore.upsert(job);
  setState({ jobs: jobStore.list() }, false);
}

export async function clearJobs() {
  await jobStore?.clear();
  await bridgeStore?.clear();
  setState({ jobs: [], bridges: [] }, false);
}

/** Keep an official-bridge transfer record (created when the wallet sends, updated by every check). */
export async function saveBridgeRecord(r: BridgeRecord) {
  if (!bridgeStore) return;
  await bridgeStore.upsert(r);
  setState({ bridges: bridgeStore.list() }, false);
}

export function recordError(e: unknown) {
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  setState((s) => ({ errors: [...s.errors, msg].slice(-20) }), false);
}

export function setDemo(scenario: DemoScenario) {
  setState({ mode: 'demo', demoScenario: scenario, watch: null });
}

export function completeMissionStep(missionId: string, stepId: string, verification: 'local_state' | 'onchain_read' | 'user_attested') {
  setState((s) => {
    const prev = s.missions[missionId] ?? [];
    if (prev.some((r) => r.stepId === stepId)) return {};
    return { missions: { ...s.missions, [missionId]: [...prev, { stepId, verification, at: Date.now() }] } };
  });
}

/** Local wipe of non-sensitive state (key material is wiped separately in secureKeys). */
export async function resetAll() {
  await clearJobs();
  await kv?.removeItem(KEY);
  state = { ...initial(), ready: true };
  session.lock('manual');
  emit();
}

export type { AddressBookEntry };
