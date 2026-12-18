import type { Job } from '@omega/domain';
export type Snapshot = {
  version: string;
  flavour: 'dev' | 'prod';
  handoffAvailable: boolean;
  profile: { onboarded: boolean; choice?: 'demo' | 'watch' | 'pair' | 'skip'; demo: boolean; chainId: number; watch?: { address: `0x${string}`; label?: string; addedAt: number } };
  settings: { idleLockMinutes: 1 | 2 | 5; motion: 'system' | 'reduced' | 'full'; sound: boolean; theme: 'system' | 'graphite' | 'paper'; notifications: boolean; textView: boolean };
  lock: 'no_key' | 'locked' | 'unlocked';
  lockExpiresAt: number | null;
  vault: { label: string; keyHash: string; createdAt: number; kdf: string; chainId: number } | null;
  recovery: { recoveryKeyHash?: string; kitCreatedAt?: number; verifiedAt?: number; lastResult?: 'match' | 'mismatch' };
  grants: { origin: string; grantedAt: number; findings: { code: string; severity: string; message: string; resembles?: string }[] }[];
  jobs: { job: Job; summary: string; display?: Record<string, string>; handoff?: { expiresAt: number; fetched: boolean } }[];
  reviews: { id: string; origin: string; receivedAt: number; findings: number }[];
  missions: Record<string, number>;
  /** Built-in wallet (background: src/background wallet). Absent on older workers. */
  wallet?: WalletSnap | null;
  walletRequests?: { id: string; origin: string; method: string; receivedAt: number; expiresAt?: number; via?: 'walletconnect'; app?: string }[];
  /** WalletConnect: `available` is false in builds without a project id (shown as Coming soon). */
  walletConnect?: { available: boolean; sessions: WcSessionView[]; problem?: { at: number; message: string } };
  connections?: { origin: string; accounts: string[]; grantedAt: number }[];
  /** Stored key material that exists but could not be read (never replaced automatically). */
  unreadable?: ('vault' | 'wallet')[];
};
export type WalletAccount = { address: `0x${string}`; label: string; kind: 'hd' | 'imported'; index?: number };
export type WalletSnap = { locked: boolean; lockExpiresAt: number | null; accounts: WalletAccount[]; selected: string | null; backedUp: boolean; hasMnemonic: boolean; kdf: string; createdAt: number };
export type WcSessionView = { topic: string; peer: { name: string; url: string; description: string }; origin: string; accounts: string[]; chains: number[]; connectedAt: number; expiresAt: number; verify: 'valid' | 'invalid' | 'unknown' | 'scam' };
export type Surface = 'popup' | 'sidepanel' | 'dashboard';
