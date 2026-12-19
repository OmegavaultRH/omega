/**
 * Make new backup words (ROTATE_RECOVERY), as in the extension: 24 new words shown once and checked by typing three back,
 * then the words sign a proof of possession and this phone's key approves the change. The old backup (the wallet's
 * words, older words or a kit file) stops working once it is confirmed. No Omega fee; the built-in wallet pays gas.
 */
import { useEffect, useState } from 'react';
import { useRouter } from 'expo-router';
import { delayText, randomHex32, recoveryDelaySeconds } from '@omega/security';
import { phoneAvailability } from '../../src/lib/phoneAvailability';
import { buildPhoneRotateAction, buildPhoneRotateTx, checkPhoneRotateTx, fpKey, PHONE_NO_FEE } from '../../src/lib/vaultPhone';
import { phoneAllowsNoDelay, phoneSigner, readVaultNow, useLinkedVault, usePhoneVaultState } from '../../src/vault/phoneVault';
import { vaultWords } from '../../src/vault/words';
import { recordError, setState, useApp } from '../../src/state/store';
import { AvailabilityTag, Btn, Field, Note, Screen, Section } from '../../src/ui';
import { VaultStepsReview, type PhoneVaultStep } from '../../src/ui/vaultReview';
import { DelayPick, NewWords } from '../../src/ui/vaultWordsKit';

export default function NewBackupWords() {
  const router = useRouter();
  const linked = useLinkedVault();
  const setup = useApp((s) => s.vault);
  const from = useApp((s) => (s.wallet?.selected ?? null) as `0x${string}` | null);
  const [st] = usePhoneVaultState(linked?.address ?? null, linked?.keyHash);
  const madeBy = st.status === 'ok' ? (st.data?.madeBy ?? null) : null;
  const noneOk = phoneAllowsNoDelay(madeBy ?? setup?.create?.factory ?? null);
  const [days, setDays] = useState(7);
  const [phase, setPhase] = useState<'pick' | 'words' | 'sign'>('pick');
  const [words, setWords] = useState<string[] | null>(null);
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [review, setReview] = useState<{ steps: PhoneVaultStep[]; summary: { label: string; value: string }[] } | null>(null);
  useEffect(
    () => () => {
      setWords(null);
      vaultWords.clear();
    },
    [],
  );

  if (!linked) {
    return (
      <Screen title="New backup words">
        <Note tone="dotted">No vault on this phone yet.</Note>
        <Btn label="Back" onPress={() => router.back()} />
      </Screen>
    );
  }

  const sign = async () => {
    setErr(null);
    setBusy(true);
    const pw = pass;
    setPass('');
    try {
      const s = await readVaultNow(linked.address, linked.keyHash);
      if (!s.phoneActive) throw new Error('This phone’s key is not active on the vault.');
      const delay = recoveryDelaySeconds(days);
      if (delay === 0n && !phoneAllowsNoDelay(s.madeBy ?? setup?.create?.factory)) throw new Error('This vault contract needs a recovery wait of at least 2 days.');
      const d = { chainId: linked.chainId, vault: linked.address };
      const challengeHash = randomHex32();
      const pop = await vaultWords.signPossession(d, challengeHash, 'pending');
      if (pop.keyHash === s.recoveryKeyHash.toLowerCase()) throw new Error('These are the words the vault already has.');
      const action = buildPhoneRotateAction({ deviceKeyHash: linked.keyHash, newRecoveryKeyHash: pop.keyHash, delaySeconds: delay, challengeHash, nonce: s.nonce, expiry: s.chainNow + 900n });
      const tx = buildPhoneRotateTx(linked.chainId, linked.address, action, await phoneSigner(d, pw)(action), pop);
      const checks = checkPhoneRotateTx(tx, linked.address, { newRecoveryKeyHash: pop.keyHash, oldRecoveryKeyHash: s.recoveryKeyHash, delaySeconds: delay, challengeHash, nonce: s.nonce, signerKeyHash: linked.keyHash });
      vaultWords.clear();
      // The phone now knows the vault is backed up by separate words (public; the words are not kept).
      setState((x) => ({ vault: x.vault ? { ...x.vault, backup: 'words', recoveryDelayDays: days } : x.vault }));
      setReview({
        steps: [{ title: 'Set new backup words', tx, checks }],
        summary: [
          { label: 'New backup', value: `your new words ${fpKey(pop.keyHash)}` },
          { label: 'Recovery wait', value: delayText(delay) },
          { label: 'Old backup', value: `${fpKey(s.recoveryKeyHash)} stops working${setup?.backup === 'wallet' ? ' (your wallet’s words no longer bring back this vault)' : ''}` },
          ...(s.pending.executeAfter !== 0n ? [{ label: 'Waiting recovery', value: 'cancelled' }] : []),
        ],
      });
    } catch (e) {
      recordError(e);
      const m = e instanceof Error ? e.message : String(e);
      setErr(/passphrase|decrypt|auth|tag/i.test(m) && !/words/i.test(m) ? 'Wrong passphrase.' : m);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title="New backup words" kicker="REPLACE YOUR VAULT BACKUP" right={<AvailabilityTag state={phoneAvailability('vault-recovery')} />}>
      {review ? (
        <Section label="REVIEW" n="01">
          <VaultStepsReview from={from} steps={review.steps} summary={review.summary} omegaFee={PHONE_NO_FEE.rotate} />
          <Btn kind="secondary" label="Back to your vault" onPress={() => router.replace('/vault/manage')} />
        </Section>
      ) : phase === 'pick' ? (
        <>
          <Note>Lost your words, or think someone saw them? Make new ones. The old ones{setup?.backup === 'kit' || !setup?.backup ? ' (or the old kit file)' : ''} stop working once the new ones are set on the vault.</Note>
          {setup?.backup === 'wallet' ? <Note tone="dotted">This vault is backed up by your wallet’s 24 words. After this, only the new words bring it back; your wallet keeps its own words.</Note> : null}
          <DelayPick days={days} onDays={setDays} noneAllowed={noneOk} />
          <Btn
            label="Show my new words"
            onPress={() => {
              setErr(null);
              setWords(vaultWords.create());
              setPhase('words');
            }}
          />
        </>
      ) : phase === 'words' && words ? (
        <NewWords
          words={words}
          onChecked={() => {
            setWords(null);
            setPhase('sign');
          }}
        />
      ) : (
        <>
          <Note>Your new words are checked. This phone's key now approves the change; nothing is sent until you approve it.</Note>
          <Field label="DEVICE PASSPHRASE (THIS PHONE)" value={pass} onChangeText={setPass} secureTextEntry autoComplete="off" importantForAutofill="no" />
          <Btn label="Sign on this phone and review" busy={busy} disabled={busy || pass.length === 0} onPress={() => void sign()} />
        </>
      )}
      {err ? <Note tone="signal" title="Stopped">{err}</Note> : null}
    </Screen>
  );
}
