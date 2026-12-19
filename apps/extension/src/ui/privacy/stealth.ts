/**
 * Private address (stealth keys) with the Omega wallet. The worker signs OMEGA's fixed key message for one of the
 * wallet's own accounts (`wallet.stealthKeys`) and returns only the scanning half: viewing key, spending public key and
 * the meta-address. That half lives in this page's memory, and in the sealed notes file when it is unlocked (as on the
 * Omega website); it can find payments, never move them.
 */
import { createStateStore, type StealthViewerRecord } from '@omega/privacy';
import { hexToBytes, type Hex } from 'viem';
import { send } from '../lib/client.ts';
import { notesStore, saveNotes } from './notes.ts';

export interface StealthKeysAnswer {
  account: `0x${string}`;
  viewingKey: Hex;
  spendingPublicKey: Hex;
  metaAddress: Hex;
}

const viewers = createStateStore<Record<string, StealthViewerRecord>>({});
export const stealthViewers = viewers;

/** The scanning keys known for `account` on this page: memory first, then the unlocked notes file. */
export function knownViewer(account: string): StealthViewerRecord | null {
  const mem = viewers.get()[account.toLowerCase()];
  if (mem) return mem;
  const st = notesStore.get();
  return st.status === 'unlocked' && st.contents.stealth && st.contents.stealth.account.toLowerCase() === account.toLowerCase() ? st.contents.stealth : null;
}

/** Validate the worker's answer: the shapes the notes file accepts, and the meta-address built from these keys. */
export function viewerRecord(a: StealthKeysAnswer, now = Date.now()): StealthViewerRecord {
  if (!/^0x[0-9a-fA-F]{64}$/.test(a.viewingKey) || !/^0x0[23][0-9a-fA-F]{64}$/.test(a.spendingPublicKey) || !/^0x[0-9a-fA-F]{132}$/.test(a.metaAddress)) throw new Error('The wallet returned malformed keys.');
  // st:eth meta-address = spending public key ‖ viewing public key (ERC-5564 scheme 1, compressed points).
  if (a.metaAddress.slice(2, 68).toLowerCase() !== a.spendingPublicKey.slice(2).toLowerCase()) throw new Error('The private address does not match its keys.');
  return { account: a.account, viewingKey: a.viewingKey, spendingPublicKey: a.spendingPublicKey, metaAddress: a.metaAddress, createdAt: now };
}

/** Ask the Omega wallet for the private-address keys of `account` (it must be one of the wallet's, and unlocked). */
export async function deriveViewer(account: `0x${string}`): Promise<StealthViewerRecord> {
  const r = viewerRecord(await send<StealthKeysAnswer>('wallet.stealthKeys', { account }));
  viewers.set((v) => ({ ...v, [account.toLowerCase()]: r }));
  if (notesStore.get().status === 'unlocked') await saveNotes((c) => ({ ...c, stealth: r })).catch(() => undefined);
  return r;
}

export const viewerKeys = (r: StealthViewerRecord) => ({ viewingKey: hexToBytes(r.viewingKey as Hex), spendingPublicKey: hexToBytes(r.spendingPublicKey as Hex) });
