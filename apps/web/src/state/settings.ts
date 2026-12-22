/**
 * User preferences + deliberate environment selection (brief §17: "require deliberate environment selection").
 *
 * Environments:
 *  - mainnet  : Robinhood Chain 4663, read-only for Omega contracts. User-signed swaps/revokes through the user's
 *               own wallet are possible only behind an explicit live-transaction acknowledgement.
 *  - testnet  : Robinhood Chain Testnet 46630. Omega contracts live on mainnet, so nothing is submitted here.
 *  - local    : Local devnet (anvil 31337). The only place Omega vault transactions can be submitted.
 */
import { z } from 'zod';
import { createStore } from '../lib/store.ts';
import { load, save } from '../lib/persist.ts';

/** Production builds' CSP blocks the local anvil and API ports (csp.config.ts, G-W2); the UI says so instead of failing. */
export const LOCAL_ENDPOINTS_ALLOWED = import.meta.env.MODE !== 'production';
/** Developer settings (network choice, local endpoints, Mainnet badge) are shown only in the e2e/test builds or when a
 * developer starts the app with VITE_DEV_SETTINGS=1. Everyone else, `pnpm dev` included, sees the live site's Settings. */
export const DEV_SETTINGS =
  LOCAL_ENDPOINTS_ALLOWED && (['devnet', 'forkdeployed', 'test'].includes(import.meta.env.MODE) || import.meta.env['VITE_DEV_SETTINGS'] === '1');

export const ENVIRONMENTS = ['mainnet', 'testnet', 'local'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const ENV_INFO: Record<Environment, { label: string; chainId: number; short: string; description: string }> = {
  mainnet: {
    label: 'Mainnet',
    short: 'Mainnet',
    chainId: 4663,
    description: 'The real Robinhood Chain. Real money.',
  },
  testnet: {
    label: 'Testnet',
    short: 'Testnet',
    chainId: 46630,
    description: 'Practice network. Look only; nothing can be sent.',
  },
  local: {
    label: 'Local devnet',
    short: 'Local devnet',
    chainId: 31337,
    description: 'A test network on this computer, for developers.',
  },
};

/** http(s) only: a tampered or pasted `javascript:`/`data:`/`file:` endpoint is refused (RT-WEB-05). */
const httpUrl = z.string().url().refine((u) => /^https?:\/\/[^/]/i.test(u), 'must be an http(s) URL');

export const SettingsSchema = z.object({
  environment: z.enum(ENVIRONMENTS).default('mainnet'),
  theme: z.enum(['system', 'paper', 'graphite']).default('system'),
  motion: z.enum(['system', 'reduced', 'full']).default('system'),
  /** Omega Glass blur: auto (off on low-end devices / reduce transparency), full, or reduced (painted, no blur). */
  transparency: z.enum(['auto', 'full', 'reduced']).default('auto'),
  sound: z.enum(['off', 'on']).default('off'),
  localRpcUrl: httpUrl.default('http://127.0.0.1:8545'),
  apiBaseUrl: httpUrl.default((import.meta.env.VITE_API_BASE_URL as string | undefined) ?? (import.meta.env.PROD ? 'https://api.omegavault.tech' : 'http://127.0.0.1:3500')),
  /** Watched address (read-only view without connecting). Public data only. */
  watched: z.string().regex(/^0x[0-9a-fA-F]{40}$/).nullable().default(null),
  coreView: z.enum(['instrument', 'text']).default('instrument'),
  demoDataset: z.boolean().default(false),
  revealAddresses: z.boolean().default(false),
  /** Wallet network view (flows/multichain.ts). Robinhood Chain by default; other networks are read only when chosen. */
  networkView: z.enum(['robinhood', 'base', 'arbitrum', 'optimism', 'unichain', 'ethereum', 'all']).default('robinhood'),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = SettingsSchema.parse({});

/** The live site is always on mainnet: the network choice is a developer setting (owner 2026-12-17). A browser that
 * switched to testnet before the choice was hidden is moved back here, or it would be stuck there. */
function loadSettings(): Settings {
  const s = load('settings', SettingsSchema, DEFAULT_SETTINGS);
  // Motion follows the system setting: the in-app choice was removed (owner 2026-12-17), so an old choice is cleared.
  const t = s.motion === 'system' ? s : { ...s, motion: 'system' as const };
  return DEV_SETTINGS || t.environment === 'mainnet' ? t : { ...t, environment: 'mainnet' };
}

export const settingsStore = createStore<Settings>(loadSettings());

settingsStore.subscribe(() => {
  const s = settingsStore.get();
  save('settings', s);
  applyDocumentPreferences(s);
});

export function updateSettings(patch: Partial<Settings>): void {
  settingsStore.set((prev) => SettingsSchema.parse({ ...prev, ...patch }));
}

export function prefersReducedMotion(s: Settings = settingsStore.get()): boolean {
  if (s.motion === 'reduced') return true;
  if (s.motion === 'full') return false;
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Painted glass instead of live backdrop blur (low-end hardware, Save-Data, prefers-reduced-transparency, or chosen). */
export function glassLite(s: Settings = settingsStore.get()): boolean {
  if (s.transparency === 'reduced') return true;
  if (s.transparency === 'full' || typeof navigator === 'undefined') return false;
  const n = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };
  return (!!n.hardwareConcurrency && n.hardwareConcurrency <= 4) || (!!n.deviceMemory && n.deviceMemory <= 4) || !!n.connection?.saveData || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-transparency: reduce)').matches);
}

export function applyDocumentPreferences(s: Settings = settingsStore.get()): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (s.theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = s.theme;
  if (prefersReducedMotion(s)) root.dataset.motion = 'off';
  else delete root.dataset.motion;
  if (glassLite(s)) root.dataset.glass = 'lite';
  else delete root.dataset.glass;
}

/**
 * Environment changes are deliberate: the UI must call this only from the confirmation dialog, passing the
 * typed confirmation word. Returns an error string when the confirmation does not match.
 */
export function confirmEnvironmentChange(next: Environment, typed: string): string | null {
  const expected = next === 'local' ? 'LOCAL' : next === 'testnet' ? 'TESTNET' : 'MAINNET';
  if (typed.trim().toUpperCase() !== expected) return `Type ${expected} to confirm.`;
  updateSettings({ environment: next });
  return null;
}

export function confirmationWord(env: Environment): string {
  return env === 'local' ? 'LOCAL' : env === 'testnet' ? 'TESTNET' : 'MAINNET';
}
