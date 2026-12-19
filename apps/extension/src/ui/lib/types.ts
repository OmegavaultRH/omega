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
  /** Vaults this device key belongs to (public data only). Absent on older workers. */
  vaults?: VaultLinkView[];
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
export type VaultProofView = { publicKey: `0x${string}`; signature: `0x${string}` };
export type VaultLinkView = {
  chainId: number;
  address: `0x${string}`;
  label: string;
  origin: 'created' | 'linked' | 'recovered' | 'added';
  addedAt: number;
  create?: { factory: string; recoveryKeyHash: string; recoveryDelay: string; userSalt: string; challengeHash: string; jobId?: string; proofs?: { device: VaultProofView; recovery: VaultProofView } };
  /** What brings the vault back: a kit file (older vaults; also when absent), 24 backup words, or the wallet's own 24 words. */
  backup?: 'kit' | 'words' | 'wallet';
};
export type WalletAccount = { address: `0x${string}`; label: string; kind: 'hd' | 'imported'; index?: number };
export type WalletSnap = { locked: boolean; lockExpiresAt: number | null; accounts: WalletAccount[]; selected: string | null; backedUp: boolean; hasMnemonic: boolean; kdf: string; createdAt: number };
export type WcSessionView = { topic: string; peer: { name: string; url: string; description: string }; origin: string; accounts: string[]; chains: number[]; connectedAt: number; expiresAt: number; verify: 'valid' | 'invalid' | 'unknown' | 'scam' };
export type Surface = 'popup' | 'sidepanel' | 'dashboard';
