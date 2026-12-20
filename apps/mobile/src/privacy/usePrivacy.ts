/**
 * What the privacy screens share: the pools on Robinhood Chain (read once per screen visit), the notes file on this
 * phone, the wallet account that signs, and the key download progress while a proof waits for its keys.
 */
import { useEffect, useState } from 'react';
import type { ShieldedNetwork } from '@omega/privacy';
import { readClient, useLoad, type Loadable } from '../chain/reads';
import { useApp } from '../state/store';
import { deviceKeyCache, installPhoneNotes, installPhonePrivacy, onKeyProgress } from './device';
import { loadPhoneNetwork } from './network';
import { notes } from './notes';
import type { CacheProgress } from './keyCache';

export const PRIVACY_CHAIN = 4663;

/** The pools, the pinned keys and the relayer. Also opens the notes file (locked until the user unlocks it). */
export function usePrivacyNetwork(): [Loadable<ShieldedNetwork>, () => void] {
  useEffect(() => {
    installPhoneNotes();
    void notes.load();
  }, []);
  return useLoad(`privacy-net-${PRIVACY_CHAIN}`, () => loadPhoneNetwork(readClient(), PRIVACY_CHAIN, () => installPhonePrivacy(PRIVACY_CHAIN)));
}

/** The wallet account on this phone that signs (null when the app looks at an address it cannot sign for). */
export function useSigningAccount(): `0x${string}` | null {
  const wallet = useApp((s) => s.wallet);
  const watch = useApp((s) => s.watch);
  const mode = useApp((s) => s.mode);
  if (!wallet || mode !== 'watch' || !watch) return null;
  return wallet.accounts.some((a) => a.address.toLowerCase() === watch.address.toLowerCase()) ? (watch.address as `0x${string}`) : null;
}

/** Latest key download / check progress (null when nothing is in progress). */
export function useKeyProgress(): CacheProgress | null {
  const [p, setP] = useState<CacheProgress | null>(null);
  useEffect(() => onKeyProgress((x) => setP(x.state === 'ready' ? null : x)), []);
  return p;
}

/** Megabytes the phone still downloads before the first proof of `kind` (0 when the keys are already here). */
export function useMissingKeyMb(net: ShieldedNetwork | null, circuits: readonly ('withdraw_main' | 'withdraw_pq_main' | 'ragequit_main')[]): number | null {
  const [mb, setMb] = useState<number | null>(null);
  const key = circuits.join(',');
  useEffect(() => {
    if (!net?.keys) return;
    let live = true;
    deviceKeyCache()
      .missingBytes(net.keys, circuits)
      .then((b) => live && setMb(Math.ceil(b / 1_000_000)))
      .catch(() => live && setMb(null));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [net, key]);
  return mb;
}
