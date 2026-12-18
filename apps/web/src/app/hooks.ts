/** App-level hooks binding the stores to React. */
import { useEffect, useState } from 'react';
import { useStore } from '../lib/store.ts';
import { settingsStore, ENV_INFO, type Settings } from '../state/settings.ts';
import { walletController } from '../state/app.ts';
import { jobs, type StoredJob } from '../jobs/jobStore.ts';
import type { WalletState } from '../wallet/walletController.ts';

export const useSettings = (): Settings => useStore(settingsStore);
export const useWallet = (): WalletState => useStore(walletController().store);
export const useJobs = (): readonly StoredJob[] => useStore(jobs().store);

export interface ViewContext {
  env: Settings['environment'];
  chainId: number;
  /** Connected account, else the watched address (read-only), else null. */
  account: `0x${string}` | null;
  accountSource: 'wallet' | 'watched' | null;
  connected: boolean;
  /** Connected wallet is on a different chain than the selected environment. */
  wrongNetwork: boolean;
  walletChainId: number | null;
}

export function useView(): ViewContext {
  const s = useSettings();
  const w = useWallet();
  const chainId = ENV_INFO[s.environment].chainId;
  const connected = w.status === 'connected' && !!w.account;
  const account = connected ? w.account : ((s.watched?.toLowerCase() as `0x${string}` | undefined) ?? null);
  return {
    env: s.environment,
    chainId,
    account,
    accountSource: connected ? 'wallet' : account ? 'watched' : null,
    connected,
    wrongNetwork: connected && w.chainId !== chainId,
    walletChainId: w.chainId,
  };
}

/** Re-render every `ms` (clocks, ages). Pauses while hidden. */
export function useNow(ms = 1000): number {
  const [t, setT] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => {
      if (!document.hidden) setT(Date.now());
    }, ms);
    return () => clearInterval(id);
  }, [ms]);
  return t;
}

export function useMediaQuery(q: string): boolean {
  const [m, setM] = useState(() => typeof window !== 'undefined' && window.matchMedia(q).matches);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const on = () => setM(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [q]);
  return m;
}
