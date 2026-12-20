/**
 * The notes file on the phone (src/privacy/notes.ts): the shared NoteVault over one sealed file. Round trip (create,
 * save a note, lock, unlock), the backup moving both ways between the phone and the web app / extension format (the
 * same OMGS file), refusals (wrong passphrase, a file that is not sealed notes), the app lock, and the private balance
 * and deposit bookkeeping the screens show (src/privacy/flows.ts).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { getAddress, type Hex } from 'viem';
import { checkNote, commitmentOf, emptyContents, memorySealedBackend, NoteVault, precommitmentOf, type Note, type PoolInfo, type ShieldedNetwork, type VaultContents } from '@omega/privacy';
import { cleanBackupText, fileSealedBackend, lockNotesWithApp, notes, notesStore, saveNotes, SEALED_RE, setNotesBackend, type TextFile } from '../src/privacy/notes';
import { dropPendingDeposit, markExited, privateBalances, startDeposit } from '../src/privacy/flows';
import { afterDepositFee, poolAmount } from '../src/privacy/intents';

const FAST = { kind: 'scrypt', log2N: 10, r: 8, p: 1 } as const;
const PASS = 'notes passphrase 123';
const ME = getAddress('0x00000000000000000000000000000000000a11ce');

function memoryFile(): TextFile & { value: string | null; writes: number } {
  const f = {
    value: null as string | null,
    writes: 0,
    read: async () => f.value,
    write: async (v: string) => {
      f.writes++;
      f.value = v;
    },
    remove: async () => void (f.value = null),
  };
  return f;
}

const ETH_POOL: PoolInfo = { address: getAddress('0x1F9Fc585dafAD327484F8ce517f98cCDb23215E4'), asset: '0x0000000000000000000000000000000000000000', symbol: 'ETH', decimals: 18, minDeposit: 10n ** 15n, vettingFeeBps: 25, label: 'ETH privacy pool', kind: 'classical' };
const USDG_POOL: PoolInfo = { address: getAddress('0xE6a228015Ef3844C2cF3353433768b0Cf24C1e00'), asset: getAddress('0x5fc1a2c3e9b8a7d6e5f4a3b2c1d0e9f8a7b6c5d4'), symbol: 'USDG', decimals: 6, minDeposit: 1_000_000n, vettingFeeBps: 25, label: 'USDG privacy pool', kind: 'classical' };
const NET = { chainId: 4663, pools: [ETH_POOL, USDG_POOL] } as unknown as ShieldedNetwork;

const unlocked = (): VaultContents => {
  const s = notesStore.get();
  if (s.status !== 'unlocked') throw new Error(`notes are ${s.status}`);
  return s.contents;
};

describe('notes file on the phone', () => {
  let file: ReturnType<typeof memoryFile>;
  beforeEach(() => {
    file = memoryFile();
    setNotesBackend(fileSealedBackend(file), FAST);
  });

  it('create → deposit note sealed before the wallet sees it → lock → unlock: the note is back, the file holds only ciphertext', async () => {
    await notes.load();
    expect(notesStore.get().status).toBe('none');
    await notes.create(PASS);
    const { noteId, tx } = await startDeposit(NET, ETH_POOL, ME, 10n ** 17n, saveNotes, 1_000);
    expect(file.writes).toBe(2);
    expect(SEALED_RE.test(file.value!)).toBe(true);
    const n = unlocked().notes.find((x) => x.id === noteId)!;
    // Secrets never appear in the stored file.
    expect(file.value).not.toContain(n.secret);
    expect(file.value).not.toContain(n.nullifier);
    expect(n).toMatchObject({ status: 'pending', depositor: ME, value: afterDepositFee(10n ** 17n, ETH_POOL).toString(), origin: { kind: 'deposit' } });
    expect(n.precommitment).toBe(precommitmentOf(BigInt(n.nullifier), BigInt(n.secret)).toString());
    expect(checkNote(n)).toBeNull();
    // The deposit transaction commits to exactly that precommitment.
    expect(tx.intent.data!.toLowerCase()).toContain(BigInt(n.precommitment).toString(16).padStart(64, '0'));
    expect(tx.intent).toMatchObject({ to: ETH_POOL.address, value: 10n ** 17n, kind: 'privacy_deposit', chainId: 4663 });
    notes.lock();
    expect(notesStore.get().status).toBe('locked');
    await expect(notes.unlock('wrong passphrase 123')).rejects.toThrow();
    expect(notesStore.get().status).toBe('locked');
    await notes.unlock(PASS);
    expect(unlocked().notes.map((x) => x.id)).toEqual([noteId]);
  });

  it('the app lock locks the notes and drops their key', async () => {
    await notes.create(PASS);
    lockNotesWithApp();
    expect(notesStore.get().status).toBe('locked');
    await expect(saveNotes((c) => c)).rejects.toThrow(/Unlock your notes first/);
  });

  it('a backup moves both ways between the phone and the web app / extension format', async () => {
    // Made by the web app (the same NoteVault over its own storage), restored on the phone.
    const web = new NoteVault(() => webBackend, undefined, () => FAST);
    const webBackend = memorySealedBackend();
    await web.create(PASS, 5);
    const label = 77n;
    const note: Note = { id: 'n_0123456789abcdef', chainId: 4663, pool: ETH_POOL.address, asset: ETH_POOL.asset, value: '1000', label: label.toString(), nullifier: '11', secret: '22', precommitment: precommitmentOf(11n, 22n).toString(), commitment: commitmentOf(1000n, label, precommitmentOf(11n, 22n)).toString(), leafIndex: 3, status: 'unspent', origin: { kind: 'deposit', txHash: `0x${'ab'.repeat(32)}` as Hex }, depositor: ME, createdAt: 5 };
    await web.update((c) => ({ ...c, notes: [note] }), 6);
    const backup = await web.exportSealed();
    // Pasted with line breaks and a file prefix: still the same backup.
    const pasted = cleanBackupText(`data:application/octet-stream;base64,${backup.slice(0, 40)}\n${backup.slice(40)}  `);
    expect(pasted).toBe(backup);
    await notes.restore(pasted!, PASS);
    expect(unlocked().notes).toEqual([note]);
    expect(file.value).toBe(backup);
    // Changed on the phone, exported, opened by the web app.
    await saveNotes((c) => ({ ...c, notes: c.notes.map((x) => ({ ...x, status: 'spent' as const })) }), 9);
    const fromPhone = await notes.exportSealed();
    await web.restore(fromPhone, PASS);
    const w = web.store.get();
    expect(w.status === 'unlocked' ? w.contents.notes[0]!.status : null).toBe('spent');
  });

  it('refuses a wrong passphrase, a damaged backup and anything that is not sealed notes', async () => {
    await notes.create(PASS);
    const sealed = await notes.exportSealed();
    await expect(notes.restore(sealed, 'another passphrase')).rejects.toThrow();
    const damaged = sealed.slice(0, 80) + (sealed[80] === 'A' ? 'B' : 'A') + sealed.slice(81);
    await expect(notes.restore(damaged, PASS)).rejects.toThrow();
    expect(cleanBackupText('hello')).toBeNull();
    await expect(fileSealedBackend(file).put('{"notes":[]}')).rejects.toThrow(/Not a sealed notes file/);
    // A file that is not sealed text reads as "no notes file" (never parsed).
    const bad = memoryFile();
    bad.value = 'garbage';
    expect(await fileSealedBackend(bad).get()).toBeNull();
    await expect(notes.create(PASS)).rejects.toThrow(/already exists/);
  });
});

describe('private balance and deposit bookkeeping (src/privacy/flows.ts)', () => {
  it('sums unspent and pending notes per pool; a closed deposit review drops its pending note; an exit closes the note', async () => {
    setNotesBackend(fileSealedBackend(memoryFile()), FAST);
    await notes.create(PASS);
    const a = await startDeposit(NET, ETH_POOL, ME, 10n ** 17n, saveNotes);
    const b = await startDeposit(NET, USDG_POOL, ME, 5_000_000n, saveNotes);
    await saveNotes((c) => ({ ...c, notes: c.notes.map((n) => (n.id === b.noteId ? { ...n, status: 'unspent' as const } : n)) }));
    const bal = privateBalances(NET, unlocked());
    expect(bal.map((x) => [x.pool.symbol, x.unspent, x.pending, x.notes])).toEqual([
      ['ETH', 0n, afterDepositFee(10n ** 17n, ETH_POOL), 1],
      ['USDG', afterDepositFee(5_000_000n, USDG_POOL), 0n, 1],
    ]);
    expect(poolAmount(afterDepositFee(5_000_000n, USDG_POOL), USDG_POOL)).toBe('4.9875 USDG');
    await dropPendingDeposit(a.noteId, saveNotes);
    await dropPendingDeposit(b.noteId, saveNotes); // not pending: kept
    expect(unlocked().notes.map((n) => n.id)).toEqual([b.noteId]);
    await markExited(b.noteId, `0x${'cd'.repeat(32)}`, saveNotes);
    expect(unlocked().notes[0]).toMatchObject({ status: 'exited', spentBy: { action: 'ragequit' } });
    expect(privateBalances(NET, unlocked())).toEqual([]);
    await expect(startDeposit(NET, ETH_POOL, ME, 1n, saveNotes)).rejects.toThrow(/smallest deposit/);
    expect(emptyContents(1).notes).toEqual([]);
  });

  it('a Quantum Privacy Pool deposit gets its own one-time post-quantum key in the note', async () => {
    setNotesBackend(fileSealedBackend(memoryFile()), FAST);
    await notes.create(PASS);
    const q: PoolInfo = { ...ETH_POOL, address: getAddress('0x869C2c254A8A17535f39803ebe7D045515189A6b'), kind: 'quantum', label: 'ETH Quantum Privacy Pool' };
    const { noteId } = await startDeposit({ ...NET, pools: [q] } as ShieldedNetwork, q, ME, 10n ** 16n, saveNotes);
    const n = unlocked().notes.find((x) => x.id === noteId)!;
    expect(n.pq?.seed).toMatch(/^0x[0-9a-f]{64}$/);
    expect(checkNote(n)).toBeNull();
  }, 30_000);
});
