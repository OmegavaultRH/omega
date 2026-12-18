/**
 * Device list + REVOKE_DEVICE, and ROTATE_RECOVERY (replace the recovery kit), on the web (docs/key-lifecycle.md §5, §8).
 *
 *  - DevicesPanel: every key the vault ever had (from its own DeviceEnrolled events, status read from the contract),
 *    with "Remove" on active devices. This browser's key signs REVOKE_DEVICE; the wallet sends it after the usual
 *    review. The vault refuses to remove its last device; the button says so before anything is signed.
 *  - ReplaceKit: a new recovery kit is made in a separate key session and downloaded, then opened again with its
 *    passphrase (this proves the file works and makes the proof of possession), then this browser's device key signs
 *    ROTATE_RECOVERY. The old kit stops working once the network confirms it; a waiting recovery is cancelled too.
 *
 * Passphrases are copied out of React state and cleared before they go to the key worker. Both steps have no Omega fee.
 */
import { useEffect, useMemo, useState } from 'react';
import { newMnemonic } from '@omega/crypto/hdwallet';
import { Button, Field, Receipt, Row, RuledList, Stamp, useFeedback } from '@omega/design';
import { useView } from '../app/hooks.ts';
import { HelpTip, Note } from '../app/ui.tsx';
import { readClient } from '../data/clients.ts';
import { useQuery } from '../data/queryCache.ts';
import { keyClient } from '../vault/keyClient.ts';
import { containerBytes, publicKeyBytes, type DeviceKeyRecord } from '../vault/keyStore.ts';
import { allowsNoDelay, delayText, fingerprint, patchVault, randomHex32, recoveryDelaySeconds, RECOVERY_DELAY_PRESETS_DAYS, vaultFactoryFor, type VaultRecord } from '../flows/vault.ts';
import {
  buildRevokeDeviceAction,
  buildRevokeDeviceTx,
  buildRotateRecoveryAction,
  buildRotateRecoveryTx,
  checkRevokeDeviceTx,
  checkRotateRecoveryTx,
  deviceLogStart,
  readRecoveryState,
  readVaultDevices,
  revokeBlocker,
  vaultStepFeeText,
  type VaultDevices,
} from '../flows/vaultActions.ts';
import { prepareVaultStep, VaultStepReview, type VaultStep } from './VaultSteps.tsx';

const passMessage = (e: unknown) => (/passphrase|decrypt|auth|tag/i.test((e as Error).message) ? 'Wrong passphrase.' : (e as Error).message);

const STATUS_WORD: Record<VaultDevices['devices'][number]['status'], string> = {
  active: 'active',
  removed: 'removed',
  replaced_by_recovery: 'ended by recovery',
};

function download(bytes: Uint8Array, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/octet-stream' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** The vault's devices, re-read every 20 s. */
export function useVaultDevices(chainId: number, vault: string | null | undefined, factory: string | null | undefined) {
  return useQuery<VaultDevices | null>(
    vault ? `vault:devices:${chainId}:${vault}` : null,
    async () => {
      const rc = readClient(chainId);
      const head = await rc.client.getBlockNumber();
      const from = deviceLogStart(chainId, (factory ?? vaultFactoryFor(chainId, null)) as `0x${string}` | undefined, head);
      const d = await readVaultDevices(rc, vault as `0x${string}`, from);
      return { data: d, source: rc.provider, block: d.block };
    },
    { refetchMs: 20_000, maxAgeMs: 10_000, timeoutMs: 20_000 },
  );
}

export function DevicesPanel({ rec, device, keys, onChange }: { rec: VaultRecord; device: DeviceKeyRecord; keys: readonly DeviceKeyRecord[]; onChange: () => void }) {
  const v = useView();
  const { toast } = useFeedback();
  const q = useVaultDevices(rec.chainId, rec.address, rec.factory);
  const [target, setTarget] = useState<`0x${string}` | null>(null);
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<VaultStep | null>(null);
  const vault = rec.address as `0x${string}`;
  const me = rec.deviceKeyHash.toLowerCase();
  const d = q.data;
  const label = (k: string) => (k === me ? 'This browser' : keys.find((x) => x.keyHash === k)?.label ?? 'Another device');
  const meActive = !!d?.devices.find((x) => x.keyHash === me && x.status === 'active');

  if (step) {
    return (
      <div className="w-stack" data-testid="revoke-review">
        <p className="om-micro">Remove a device</p>
        <VaultStepReview
          step={step}
          onSubmitted={() => {
            toast({ title: 'Removal sent', body: 'That device stops working as soon as the network confirms it.' });
            onChange();
            q.refetch();
          }}
          onClose={() => (setStep(null), setTarget(null), q.refetch())}
        />
      </div>
    );
  }

  const review = async (keyHash: `0x${string}`) => {
    setErr(null);
    if (!v.account || v.accountSource !== 'wallet') return setErr('Connect a wallet to send this. It only pays the network fee.');
    const pw = pass;
    setPass('');
    try {
      setBusy('Checking the vault…');
      const rc = readClient(rec.chainId);
      const fresh = await readVaultDevices(rc, vault, deviceLogStart(rec.chainId, (rec.factory ?? vaultFactoryFor(rec.chainId, null)) as `0x${string}` | undefined, await rc.client.getBlockNumber()));
      const t = fresh.devices.find((x) => x.keyHash === keyHash);
      const mineActive = !!fresh.devices.find((x) => x.keyHash === me && x.status === 'active');
      const blocked = revokeBlocker(t, fresh.activeDeviceCount, mineActive);
      if (blocked) throw new Error(blocked);
      setBusy('Signing the removal on this device…');
      const expiry = fresh.chainNow + 900n;
      const action = buildRevokeDeviceAction({ deviceKeyHash: me as `0x${string}`, revokeKeyHash: keyHash, nonce: fresh.nonce, expiry });
      const proof = await keyClient.signAction(containerBytes(device), pw, { chainId: rec.chainId, vault }, action);
      const tx = buildRevokeDeviceTx(rec.chainId, vault, action, { publicKey: publicKeyBytes(device), signature: proof.signature });
      const self = keyHash === me;
      setStep(
        await prepareVaultStep({
          account: v.account,
          env: v.env,
          tx,
          title: self ? 'Remove this browser from the vault' : `Remove device ${fingerprint(keyHash)}`,
          summary: `REVOKE_DEVICE ${fingerprint(keyHash)} → ${vault}`,
          recipient: vault,
          checks: checkRevokeDeviceTx(tx, vault, { revokeKeyHash: keyHash, nonce: fresh.nonce, signerKeyHash: me as `0x${string}`, activeDeviceCount: fresh.activeDeviceCount }),
          intent: { kind: 'other', recipient: vault },
          values: {
            recipient: `${vault} (your vault)`,
            amount: 'No money moves',
            balanceChange: [{ label: 'Gas only', value: 'no assets move' }],
            permissions: [
              `Key ${fingerprint(keyHash)} (${label(keyHash)}) can never approve anything for this vault again`,
              self ? 'This browser can no longer approve moves from this vault' : 'This browser keeps working',
              `${fresh.activeDeviceCount - 1} device${fresh.activeDeviceCount - 1 === 1 ? '' : 's'} stay active`,
            ],
            feeOmega: vaultStepFeeText('revoke'),
            minReceived: 'Not applicable',
            expiresAt: Number(expiry) * 1000,
          },
        }),
      );
      setBusy(null);
    } catch (x) {
      setBusy(null);
      setErr(passMessage(x));
    }
  };

  return (
    <div className="w-stack" data-testid="devices-panel">
      <p className="om-micro w-delay__k">
        Devices that can approve moves
        <HelpTip label="this">
          {d && d.activeDeviceCount <= 1
            ? 'This is the vault’s only device, so it can’t be removed. Add another device first, or use recovery to replace it.'
            : 'Each of these devices can approve moves from the vault. Remove one if it is lost, sold or you no longer trust it.'}
        </HelpTip>
      </p>
      {!d ? (
        <p className="w-fresh" role="status">{q.error ? 'Couldn’t read the device list right now. Try again in a moment.' : 'Reading the vault’s devices…'}</p>
      ) : (
        <RuledList dense>
          {d.devices.map((x) => {
            const blocked = revokeBlocker(x, d.activeDeviceCount, meActive);
            return (
              <Row
                key={x.keyHash}
                label={label(x.keyHash)}
                value={fingerprint(x.keyHash)}
                unknown={x.status !== 'active'}
                end={
                  x.status === 'active' ? (
                    <Button variant="quiet" size="sm" disabled={!!blocked} title={blocked ?? undefined} data-testid={`revoke-pick-${x.keyHash.slice(2, 10)}`} onClick={() => (setErr(null), setTarget(x.keyHash))}>
                      Remove
                    </Button>
                  ) : (
                    <Stamp kind="unknown" size="sm" detail={STATUS_WORD[x.status]} />
                  )
                }
              />
            );
          })}
        </RuledList>
      )}
      {target ? (
        <form className="w-stack" aria-label="Remove a device" onSubmit={(e) => (e.preventDefault(), void review(target))}>
          <Note k={target === me ? 'Removing this browser' : 'Remove this device?'} tone="warn">
            {target === me
              ? 'After this, this browser can’t approve anything for the vault. Your other devices keep working. This can’t be undone: to use this browser again, link it as a new device.'
              : `Key ${fingerprint(target)} (${label(target)}) will never be able to approve anything for this vault again. Do this if that device is lost, sold or you no longer trust it. This can’t be undone.`}
          </Note>
          <Field label="Device passphrase (this browser)" hint="Signs the removal with this device’s key. Removing a device has no Omega fee.">
            {(c) => <input {...c} type="password" className="om-input" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="current-password" data-testid="revoke-pass" />}
          </Field>
          <div className="w-row">
            <Button type="submit" variant="ink" arrow busy={!!busy} data-testid="revoke-sign">
              Sign and review removal
            </Button>
            <Button variant="quiet" onClick={() => (setTarget(null), setErr(null))}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
      {err ? <Note k="Stopped" tone="warn"><span data-testid="revoke-error">{err}</span></Note> : null}
    </div>
  );
}

export function ReplaceKit({ rec, device, onChange }: { rec: VaultRecord; device: DeviceKeyRecord; onChange: () => void }) {
  const v = useView();
  const { toast } = useFeedback();
  const currentDays = Number(rec.recoveryDelay) / 86_400;
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState<number>(currentDays);
  // Owner 2026-12-17: no file to download. The new backup is 24 new words, written down and checked like at the start.
  const [words, setWords] = useState<string[]>([]);
  const [phase, setPhase] = useState<'pick' | 'words' | 'check'>('pick');
  const [wrote, setWrote] = useState(false);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<null | { step: VaultStep; newHash: `0x${string}`; delay: bigint }>(null);
  const vault = rec.address as `0x${string}`;
  const positions = useMemo(() => {
    if (!words.length) return [];
    const out = new Set<number>();
    for (const x of crypto.getRandomValues(new Uint32Array(16))) if (out.size < 3) out.add(x % words.length);
    return [...out].sort((a, b) => a - b);
  }, [words]);
  useEffect(() => () => setWords([]), []);
  const reset = () => (setWords([]), setPhase('pick'), setWrote(false), setAnswers({}), setOpen(false), setErr(null));

  if (step) {
    return (
      <div className="w-stack" data-testid="rotate-review">
        <p className="om-micro">New backup words</p>
        <VaultStepReview
          step={step.step}
          onSubmitted={() => {
            patchVault(rec.id, { rotation: { recoveryKeyHash: step.newHash, recoveryDelay: step.delay.toString(), sentAt: Date.now() } });
            toast({ title: 'New words sent', body: 'Your old words (or kit) stop working as soon as the network confirms it.' });
            onChange();
          }}
          onClose={() => (setStep(null), reset())}
        />
      </div>
    );
  }

  if (!open) {
    return (
      <div className="w-stack" data-testid="rotate-kit">
        <p className="om-micro w-delay__k">
          Backup words
          <HelpTip label="backup words">Lost your words, or think someone saw them? Make new ones. The old ones stop working once the new ones are set on the vault.</HelpTip>
        </p>
        <div>
          <Button variant="outline" onClick={() => setOpen(true)} data-testid="rotate-open">
            Make new backup words
          </Button>
        </div>
      </div>
    );
  }

  const signAndReview = async () => {
    setErr(null);
    if (!v.account || v.accountSource !== 'wallet') return setErr('Connect a wallet to send this. It only pays the network fee.');
    if (!positions.every((i) => (answers[i] ?? '').trim().toLowerCase() === words[i])) return setErr('At least one word does not match. Check your paper copy and try again.');
    const pw = pass;
    setPass('');
    const phrase = words.join(' ');
    try {
      const delay = recoveryDelaySeconds(days);
      setBusy('Reading the vault…');
      const st = await readRecoveryState(readClient(rec.chainId), vault);
      if (!st) throw new Error('The vault was not found on this network.');
      const domain = { chainId: rec.chainId, vault };
      const challengeHash = randomHex32();
      setBusy('Making the new backup key from your words (separate session)…');
      const pop = await keyClient.signPossessionPhrase(phrase, domain, challengeHash);
      const newHash = pop.keyHash.toLowerCase() as `0x${string}`;
      if (newHash === st.recoveryKeyHash.toLowerCase()) throw new Error('These are the words the vault already has.');
      setBusy('Signing the change on this device…');
      const expiry = st.chainNow + 900n;
      const action = buildRotateRecoveryAction({ deviceKeyHash: rec.deviceKeyHash as `0x${string}`, newRecoveryKeyHash: newHash, delaySeconds: delay, challengeHash, nonce: st.nonce, expiry });
      const proof = await keyClient.signAction(containerBytes(device), pw, domain, action);
      const tx = buildRotateRecoveryTx(rec.chainId, vault, action, { publicKey: publicKeyBytes(device), signature: proof.signature }, { publicKey: pop.publicKey, signature: pop.signature });
      const pending = st.pending.executeAfter !== 0n;
      const newDays = Number(delay) / 86_400;
      const s = await prepareVaultStep({
        account: v.account,
        env: v.env,
        tx,
        title: 'Set new backup words',
        summary: `ROTATE_RECOVERY ${fingerprint(st.recoveryKeyHash)} → ${fingerprint(newHash)}, ${delayText(delay)}`,
        recipient: vault,
        checks: checkRotateRecoveryTx(tx, vault, { newRecoveryKeyHash: newHash, oldRecoveryKeyHash: st.recoveryKeyHash, delaySeconds: delay, challengeHash, nonce: st.nonce, signerKeyHash: rec.deviceKeyHash as `0x${string}` }),
        intent: { kind: 'other', recipient: vault },
        values: {
          recipient: `${vault} (your vault)`,
          amount: 'No money moves',
          balanceChange: [{ label: 'Gas only', value: 'no assets move' }],
          permissions: [
            newDays === 0 ? `The new words ${fingerprint(newHash)} can take over the vault at once (no waiting time)` : `The new words ${fingerprint(newHash)} can start a recovery, with a ${newDays}-day wait`,
            `The old backup ${fingerprint(st.recoveryKeyHash)} stops working`,
            ...(pending ? ['The recovery that is waiting now is cancelled'] : []),
            'Your devices keep working as before',
          ],
          feeOmega: vaultStepFeeText('rotate'),
          minReceived: 'Not applicable',
          expiresAt: Number(expiry) * 1000,
        },
      });
      patchVault(rec.id, { backup: 'words' });
      setWords([]);
      setStep({ step: s, newHash, delay });
      setBusy(null);
    } catch (x) {
      setBusy(null);
      setErr(passMessage(x));
    }
  };

  return (
    <div className="w-stack" data-testid="rotate-kit">
      <p className="om-micro">New backup words</p>
      {phase === 'pick' ? (
        <div className="w-stack">
          <div>
            <p className="om-micro">Waiting time before a recovery can finish</p>
            <div className="w-seg" role="group" aria-label="New recovery delay">
              {[...new Set([...RECOVERY_DELAY_PRESETS_DAYS, currentDays])].sort((a, b) => a - b).map((x) => (
                <button key={x} type="button" aria-pressed={days === x} onClick={() => setDays(x)} disabled={x === 0 && !allowsNoDelay(rec.factory)} title={x === 0 && !allowsNoDelay(rec.factory) ? 'This vault was made before “None” existed' : undefined}>
                  {delayText(x * 86_400)}{x === currentDays ? ' (now)' : ''}
                </button>
              ))}
            </div>
          </div>
          <div className="w-row">
            <Button variant="ink" onClick={() => (setWords(newMnemonic(24).split(' ')), setPhase('words'))} data-testid="rotate-make">
              Show my new words
            </Button>
            <Button variant="quiet" onClick={reset}>
              Cancel
            </Button>
          </div>
        </div>
      ) : phase === 'words' ? (
        <div className="w-stack notranslate" translate="no" data-testid="rotate-words">
          <Note k="Write these down" tone="warn">Write the 24 words on paper, in order. No screenshots, no copy and paste.</Note>
          <ol className="ow-words notranslate" translate="no">
            {words.map((w, i) => (
              <li key={i}>
                <span className="ow-words__n">{i + 1}</span>
                <span className="ow-words__w">{w}</span>
              </li>
            ))}
          </ol>
          <label className="w-check">
            <input type="checkbox" checked={wrote} onChange={(e) => setWrote(e.target.checked)} data-testid="rotate-wrote" />
            <span>I wrote down all 24 words in order.</span>
          </label>
          <div className="w-row">
            <Button variant="ink" disabled={!wrote} onClick={() => setPhase('check')} arrow data-testid="rotate-to-check">
              Next
            </Button>
            <Button variant="quiet" onClick={reset}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <form className="w-stack notranslate" translate="no" onSubmit={(e) => (e.preventDefault(), void signAndReview())}>
          <p className="w-fresh">Type these words from your paper copy.</p>
          {positions.map((i) => (
            <Field key={i} label={`Word ${i + 1}`}>
              {(c) => <input {...c} className="om-input" autoComplete="off" autoCapitalize="none" spellCheck={false} value={answers[i] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [i]: e.target.value }))} data-testid={`rotate-check-${i}`} />}
            </Field>
          ))}
          <Field label="Device passphrase (this browser)">
            {(c) => <input {...c} type="password" className="om-input" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="current-password" data-testid="rotate-device-pass" />}
          </Field>
          <div className="w-row">
            <Button type="submit" variant="ink" arrow busy={!!busy} data-testid="rotate-sign">
              Check and set new words
            </Button>
            <Button variant="quiet" onClick={() => setPhase('words')}>
              Show the words again
            </Button>
          </div>
        </form>
      )}
      {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
      {err ? <Note k="Stopped" tone="warn"><span data-testid="rotate-error">{err}</span></Note> : null}
    </div>
  );
}
