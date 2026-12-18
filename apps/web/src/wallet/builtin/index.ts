/**
 * The page's single built-in wallet: keystore (encrypted record in this origin's IndexedDB, unlocked secrets in memory
 * only) + EIP-1193 provider. Created on first use. The wallet locks when the page is hidden for good (pagehide: tab
 * closed, reloaded or navigated away), so a reload always asks for the password again.
 */
import { IDLE_DEFAULT_MIN, WebKeystore, indexedDbStorage, memoryStorage } from './keystore.ts';
import { createBuiltinWallet, type BuiltinWallet } from './provider.ts';
import { knownContract } from '../../flows/swap.ts';
import { fullBook } from '../../flows/security.ts';
import { TOKENS_4663 } from '../../flows/tokens.ts';

/** Message that locks every other tab of this app (the Lock button). */
export const LOCK_MESSAGE = 'lock';

let ks: WebKeystore | undefined;
let wallet: BuiltinWallet | undefined;

export function builtinKeystore(): WebKeystore {
  if (ks) return ks;
  ks = new WebKeystore({ storage: typeof indexedDB !== 'undefined' ? indexedDbStorage() : memoryStorage() });
  if (typeof window !== 'undefined') {
    const k = ks;
    void k.refresh();
    window.addEventListener('pagehide', () => k.lockNow());
    // Another tab of this app changed the record (new account, removal, new password): re-read it here.
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel('omega-web-wallet');
      // Lock in one tab locks them all; anything else: re-read the record.
      ch.onmessage = (e: MessageEvent) => (e.data === LOCK_MESSAGE ? k.lockNow() : void k.refresh());
      k.onLock(() => ch.postMessage(LOCK_MESSAGE));
      k.store.subscribe(() => {
        const v = k.store.get();
        const sig = `${v.exists}|${v.accounts.length}|${v.accounts.map((a) => a.label).join()}|${v.backedUp}|${v.idleMinutes}`;
        if (sig !== lastSig) {
          if (lastSig !== null) ch.postMessage('changed');
          lastSig = sig;
        }
      });
    }
  }
  return ks;
}
let lastSig: string | null = null;

export function builtinWallet(): BuiltinWallet {
  wallet ??= createBuiltinWallet({
    keystore: builtinKeystore(),
    contractInfo: (chainId, address) => (chainId === 4663 ? knownContract(address) : undefined),
    addressBook: fullBook,
    tokenInfo: (chainId, address) => {
      if (chainId !== 4663) return undefined;
      const t = TOKENS_4663.find((x) => x.address !== 'native' && String(x.address).toLowerCase() === address.toLowerCase());
      return t ? { symbol: t.symbol, decimals: t.decimals } : undefined;
    },
  });
  return wallet;
}

export { IDLE_DEFAULT_MIN };
