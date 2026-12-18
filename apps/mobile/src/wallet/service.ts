/**
 * Built-in wallet service: ties the pure sealing code (seedWallet.ts) to secure storage (keystore.ts) and app state.
 *
 * Secrets are decrypted only for the duration of one operation (one signature, one reveal) and dropped right after.
 * There is no long-lived unlocked key in memory: every signature asks for Face ID / fingerprint (if turned on) or the
 * password. The app lock (lockTimer) is separate and only hides the UI.
 */
import { wipe } from '@omega/crypto';
import type { PrivateKeyAccount } from 'viem/accounts';
import { MOBILE_DEVICE_KDF } from '../lib/vaultSetup';
import { getState, session, setState } from '../state/store';
import { deleteBioKey, deleteWalletStorage, loadBioKey, loadSealed, saveBioKey, saveSealed } from './keystore';
import { isValidMnemonic, newMnemonic, nextHdAccount, normalizeMnemonic, openWithDataKey, parsePrivateKey, sealWallet, signerFor, unwrapWithPassword, WalletError, type SealedWallet, type WalletAccount, type WalletSecrets } from './seedWallet';

export type WalletAuth = { password: string } | { biometric: true };
export const WALLET_KDF = MOBILE_DEVICE_KDF;
export const kdfLabel = `Argon2id ${WALLET_KDF.kind === 'argon2id' ? `${Math.round(WALLET_KDF.mKiB / 1024)} MiB · t=${WALLET_KDF.t}` : ''}`;

const frame = () => new Promise((r) => setTimeout(r, 40));

function publish(r: SealedWallet, patch: Partial<{ backedUp: boolean; biometric: boolean; selected: `0x${string}` }> = {}) {
  const prev = getState().wallet;
  const selected = patch.selected ?? (prev && r.accounts.some((a) => a.address === prev.selected) ? (prev.selected as `0x${string}`) : r.accounts[0]!.address);
  setState({
    wallet: {
      accounts: r.accounts.map((a) => ({ address: a.address, label: a.label, kind: a.kind, ...(a.index !== undefined ? { index: a.index } : {}) })),
      selected,
      backedUp: patch.backedUp ?? prev?.backedUp ?? false,
      biometric: patch.biometric ?? prev?.biometric ?? false,
      hasMnemonic: r.hasMnemonic,
      createdAt: r.createdAt,
      kdf: kdfLabel,
    },
    // The wallet's address is what the app reads balances, approvals and locks for.
    mode: 'watch',
    watch: { address: selected, chainId: 4663 },
    onboarded: true,
  });
}

async function store(secrets: WalletSecrets, password: string, biometric: boolean, backedUp: boolean): Promise<SealedWallet> {
  if (await loadSealed()) throw new WalletError('format', 'A wallet already exists on this phone. Remove it first.');
  await frame();
  const { record, dk } = sealWallet(secrets, password, WALLET_KDF, Date.now());
  try {
    await saveSealed(record);
    let bio = false;
    if (biometric) {
      try {
        await saveBioKey(dk);
        bio = true;
      } catch {
        bio = false;
      }
    }
    publish(record, { backedUp, biometric: bio });
    session.unlock(Date.now());
    setState({ locked: false }, false);
    return record;
  } finally {
    wipe(dk);
  }
}

/** New wallet. Returns the phrase ONCE for the backup screen; it is not kept anywhere in the clear. */
export async function createWallet(password: string, opts: { words?: 12 | 24; biometric: boolean }): Promise<string> {
  const mnemonic = newMnemonic(opts.words ?? 24);
  await store({ mnemonic, keys: [] }, password, opts.biometric, false);
  return mnemonic;
}

export async function importWallet(password: string, kind: 'mnemonic' | 'privateKey', secret: string, opts: { biometric: boolean }): Promise<void> {
  if (kind === 'mnemonic') {
    const n = normalizeMnemonic(secret);
    if (!isValidMnemonic(n)) throw new WalletError('bad_phrase', 'That is not a valid 12 or 24 word recovery phrase. Check the spelling and order.');
    await store({ mnemonic: n, keys: [] }, password, opts.biometric, true);
    return;
  }
  await store({ keys: [parsePrivateKey(secret)] }, password, opts.biometric, true);
}

async function dataKey(r: SealedWallet, auth: WalletAuth): Promise<Uint8Array> {
  if ('biometric' in auth) {
    const dk = await loadBioKey();
    if (!dk) throw new WalletError('bad_password', 'Face ID / fingerprint was cancelled or changed. Use your password.');
    return dk;
  }
  await frame();
  return unwrapWithPassword(r, auth.password);
}

/** Decrypts, runs `fn`, drops the secrets. */
export async function withSecrets<T>(auth: WalletAuth, fn: (s: WalletSecrets, r: SealedWallet) => Promise<T> | T): Promise<T> {
  const r = await loadSealed();
  if (!r) throw new WalletError('format', 'No wallet on this phone.');
  const dk = await dataKey(r, auth);
  try {
    const s = openWithDataKey(r, dk);
    try {
      return await fn(s, r);
    } finally {
      s.mnemonic = undefined;
      s.keys = [];
    }
  } finally {
    wipe(dk);
  }
}

/** One-shot signer for an account. The key lives only in the returned closure: use it and drop it. */
export async function withSigner<T>(auth: WalletAuth, address: string, fn: (account: PrivateKeyAccount) => Promise<T>): Promise<T> {
  return withSecrets(auth, async (s, r) => {
    const a = r.accounts.find((x) => x.address.toLowerCase() === address.toLowerCase());
    if (!a) throw new WalletError('mismatch', 'That account is not in this wallet.');
    return fn(signerFor(s, a));
  });
}

export async function revealPhrase(auth: WalletAuth): Promise<string> {
  return withSecrets(auth, (s) => {
    if (!s.mnemonic) throw new WalletError('format', 'This wallet was imported from a private key and has no recovery phrase.');
    return s.mnemonic;
  });
}

/** Checks the password or biometric; used by the app's unlock screen. */
export async function verifyAuth(auth: WalletAuth): Promise<void> {
  await withSecrets(auth, () => undefined);
}

export function markBackedUp() {
  const w = getState().wallet;
  if (w) setState({ wallet: { ...w, backedUp: true } });
}

export async function setBiometric(on: boolean, password?: string): Promise<void> {
  const w = getState().wallet;
  if (!w) return;
  if (!on) {
    await deleteBioKey();
    setState({ wallet: { ...w, biometric: false } });
    return;
  }
  const r = await loadSealed();
  if (!r || !password) throw new WalletError('bad_password', 'Enter your password to turn this on.');
  await frame();
  const dk = unwrapWithPassword(r, password);
  try {
    openWithDataKey(r, dk);
    await saveBioKey(dk);
    setState({ wallet: { ...w, biometric: true } });
  } finally {
    wipe(dk);
  }
}

export async function addAccount(auth: WalletAuth): Promise<WalletAccount> {
  let added: WalletAccount | null = null;
  await withSecrets(auth, async (s, r) => {
    added = nextHdAccount(s, r.accounts);
    const next = { ...r, accounts: [...r.accounts, added] };
    await saveSealed(next);
    publish(next, { selected: added.address });
  });
  return added!;
}

export function selectAccount(address: `0x${string}`) {
  const w = getState().wallet;
  if (!w || !w.accounts.some((a) => a.address === address)) return;
  setState({ wallet: { ...w, selected: address }, mode: 'watch', watch: { address, chainId: 4663 } });
}

export async function renameAccount(address: string, label: string) {
  const r = await loadSealed();
  const w = getState().wallet;
  if (!r || !w) return;
  const clean = label.trim().slice(0, 32) || 'Account';
  const next = { ...r, accounts: r.accounts.map((a) => (a.address === address ? { ...a, label: clean } : a)) };
  await saveSealed(next);
  publish(next);
}

/** Removes the wallet from this phone. The UI requires a typed confirmation and a backup acknowledgement first. */
export async function removeWallet(): Promise<void> {
  await deleteWalletStorage();
  const s = getState();
  setState({ wallet: null, ...(s.watch && s.wallet?.accounts.some((a) => a.address === s.watch!.address) ? { mode: 'none' as const, watch: null } : {}) });
}

/** True when the address the app shows is one of the built-in wallet's accounts (so it can sign). */
export function canSignFor(address: string | null | undefined): boolean {
  const w = getState().wallet;
  return !!address && !!w && w.accounts.some((a) => a.address.toLowerCase() === address.toLowerCase());
}

/**
 * Start-up check that app state and secure storage agree. iOS keeps Keychain items across a reinstall while app storage
 * is cleared; the web preview keeps app storage but not the (memory-only) wallet. Restore or drop the public metadata
 * so the app never shows a wallet it can't open, or hides one that exists.
 */
export async function reconcileWallet(): Promise<'ok' | 'restored' | 'cleared'> {
  const r = await loadSealed().catch(() => null);
  const meta = getState().wallet;
  if (r && !meta) {
    publish(r, { backedUp: false, biometric: false });
    return 'restored';
  }
  if (!r && meta) {
    const s = getState();
    const wasOwn = !!s.watch && meta.accounts.some((a) => a.address === s.watch!.address);
    setState({ wallet: null, ...(wasOwn ? { mode: 'none' as const, watch: null } : {}) });
    return 'cleared';
  }
  return 'ok';
}
