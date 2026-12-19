/**
 * Recovery from the phone (docs/key-lifecycle.md §8): every device is lost, the 24 backup words (or, for an older vault,
 * the recovery kit) and a NEW key made on this phone start the timelocked recovery. The words are used once, in memory,
 * and never saved. Nothing changes during the vault's waiting time; any device still held can cancel. After the wait,
 * the phone finishes it on the vault screen. Recovery has no Omega fee; the built-in wallet pays gas.
 */
import { useEffect, useState } from 'react';
import { useRouter } from 'expo-router';
import { isAddress } from 'viem';
import { delayText } from '@omega/security';
import { phoneAvailability } from '../../src/lib/phoneAvailability';
import { findVaultByRecoveryKey, fpKey, parseKitText, PHONE_NO_FEE, startPhoneRecovery, type RecoveryBackup } from '../../src/lib/vaultPhone';
import type { VaultBackup } from '../../src/lib/vaultCreate';
import { readClient } from '../../src/chain/reads';
import { PHONE_VAULT_CHAIN, phoneVaultFactories, readVaultNow } from '../../src/vault/phoneVault';
import { vaultWords } from '../../src/vault/words';
import { storeDeviceContainer } from '../../src/platform/secureKeys';
import { useSecretScreen } from '../../src/platform/screenCapture';
import { recordError, session, setState, useApp } from '../../src/state/store';
import type { WalletAuth } from '../../src/wallet/service';
import { AvailabilityTag, Btn, Choice, Field, Note, Screen, Section } from '../../src/ui';
import { VaultStepsReview, type PhoneVaultStep } from '../../src/ui/vaultReview';
import { AuthSheet } from '../../src/ui/walletKit';

type How = 'words' | 'wallet' | 'kit';

export default function VaultRecover() {
  useSecretScreen('recovery');
  const router = useRouter();
  const hasKey = useApp((s) => !!s.vault);
  const walletWords = useApp((s) => !!s.wallet?.hasMnemonic);
  const from = useApp((s) => (s.wallet?.selected ?? null) as `0x${string}` | null);
  const [how, setHow] = useState<How>('words');
  const [vaultText, setVaultText] = useState('');
  const [phrase, setPhrase] = useState('');
  const [kitText, setKitText] = useState('');
  const [kitPass, setKitPass] = useState('');
  const [label, setLabel] = useState('Recovered phone');
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [review, setReview] = useState<{ steps: PhoneVaultStep[]; summary: { label: string; value: string }[] } | null>(null);
  // The typed words never outlive this screen.
  useEffect(() => () => setPhrase(''), []);

  if (hasKey && !review) {
    return (
      <Screen title="Recover a vault" kicker="WITH YOUR 24 WORDS" right={<AvailabilityTag state={phoneAvailability('vault-recovery')} />}>
        <Note tone="signal" title="This phone already has a vault key">Recovery makes a new key on this phone. If this phone’s key is lost or belongs to another vault, erase local data first (Settings). If a recovery is already waiting for this phone, open your vault to see the countdown.</Note>
        <Btn label="Open your vault" onPress={() => router.replace('/vault/manage')} />
      </Screen>
    );
  }

  const ready = (how === 'kit' ? !!vaultText && !!kitText && !!kitPass : how === 'words' ? !!phrase.trim() : true) && p1.length >= 10;

  const go = async (walletAuth?: WalletAuth) => {
    setErr(null);
    if (vaultText.trim() && !isAddress(vaultText.trim())) return setErr('Type the vault address (0x followed by 40 letters and numbers).');
    if (p1 !== p2) return setErr('The new passphrases don’t match.');
    const pw = p1;
    const kpw = kitPass;
    const typed = phrase;
    setBusy('Reading your backup…');
    try {
      const chainId = PHONE_VAULT_CHAIN;
      const src = how === 'wallet' ? { wallet: walletAuth! } : how === 'words' ? { words: typed } : null;
      const wordsHash = src ? await vaultWords.recoveryKey(chainId, src) : null;
      let vault: `0x${string}`;
      if (vaultText.trim()) vault = vaultText.trim().toLowerCase() as `0x${string}`;
      else if (wordsHash) {
        setBusy('Looking for your vault on the network…');
        const found = await findVaultByRecoveryKey(readClient(), chainId, phoneVaultFactories(), wordsHash);
        if (!found) throw new Error('No vault was found for these words. If you set new words later, or the vault was never activated, type the vault address.');
        vault = found;
      } else throw new Error('Type the vault address.');
      const st = await readVaultNow(vault);
      if (st.pending.executeAfter !== 0n) throw new Error('A recovery for this vault is already waiting.');
      if (wordsHash && wordsHash !== st.recoveryKeyHash.toLowerCase()) throw new Error('These words are not the backup words of this vault. Check them, or use the newest ones.');
      setBusy(how === 'kit' ? 'Opening the recovery kit… (slow on purpose)' : 'Signing the recovery on this phone…');
      // A short break so the status shows before the slow, synchronous key work.
      await new Promise((r) => setTimeout(r, 50));
      const start = (backup: RecoveryBackup) => startPhoneRecovery({ chainId, state: st, devicePassphrase: pw, ...backup });
      const r = src ? await vaultWords.withPhrase(src, (m) => start({ words: m })) : start({ kit: parseKitText(kitText), kitPassphrase: kpw });
      setP1('');
      setP2('');
      setKitPass('');
      setPhrase('');
      // The new key is kept now, before anything is sent: without it the recovery could never be finished.
      await storeDeviceContainer(r.device.container, { requireBiometrics: false });
      r.device.container.fill(0);
      const now = Date.now();
      const backup: VaultBackup = how;
      const days = Math.max(0, Math.min(90, Number(st.recoveryDelay / 86_400n)));
      setState((s) => ({ vault: { deviceKeyHash: r.device.keyHash, deviceLabel: label.trim() || 'Recovered phone', createdAt: now, kdf: 'Argon2id 19 MiB t=2', recoveryDelayDays: days, address: vault, chainId, backup }, devices: [...s.devices.filter((d) => !d.thisDevice), { keyHash: r.device.keyHash, label: label.trim() || 'Recovered phone', addedAt: now, status: 'enroll-prepared', thisDevice: true }] }));
      session.unlock(now);
      setState({ locked: false }, false);
      setReview({
        steps: [{ title: 'Start recovery of your vault', tx: r.tx, checks: r.checks }],
        summary: [
          { label: 'After the wait', value: `${delayText(st.recoveryDelay)}: this phone’s new key ${fpKey(r.device.keyHash)} becomes the vault’s only device` },
          { label: 'Other devices', value: 'stop working then; until then any of them can cancel' },
        ],
      });
    } catch (e) {
      recordError(e);
      const m = e instanceof Error ? e.message : String(e);
      setErr(/not the recovery key/.test(m) ? 'This recovery kit belongs to a different vault.' : /role/.test(m) ? 'This is a device key, not a recovery kit.' : how === 'kit' && /passphrase|decrypt|auth|tag/i.test(m) ? 'Wrong recovery passphrase.' : m);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Screen title="Recover a vault" kicker="WITH YOUR 24 WORDS" right={<AvailabilityTag state={phoneAvailability('vault-recovery')} />}>
      <Note tone="dotted">Your 24 backup words and a new key made on this phone start a recovery. Nothing changes until the vault’s waiting time has passed, and any device you still have can cancel it in that time. Recovery has no Omega fee.</Note>
      {!review ? (
        <Section label="START RECOVERY" n="01">
          <Choice label="Recover with" value={how} options={[{ key: 'words', label: '24 words' }, ...(walletWords ? [{ key: 'wallet' as const, label: "My wallet's words" }] : []), { key: 'kit', label: 'Kit (older vaults)' }]} onChange={setHow} />
          {how === 'words' ? <Field label="YOUR 24 BACKUP WORDS" value={phrase} onChangeText={setPhrase} autoCapitalize="none" autoCorrect={false} autoComplete="off" importantForAutofill="no" spellCheck={false} multiline hint="In order, with a space between them. Used once on this phone and never saved." /> : null}
          {how === 'wallet' ? <Note tone="dotted">This phone’s Omega wallet words are used, after you unlock the wallet. Nothing to type.</Note> : null}
          <Field label={how === 'kit' ? 'VAULT ADDRESS' : 'VAULT ADDRESS (OPTIONAL)'} value={vaultText} onChangeText={setVaultText} autoCapitalize="none" autoCorrect={false} placeholder="0x…" hint={how === 'kit' ? undefined : 'Leave it empty to find the vault from your words.'} />
          {how === 'kit' ? (
            <>
              <Field label="RECOVERY KIT CODE (omgk:…)" value={kitText} onChangeText={setKitText} autoCapitalize="none" autoCorrect={false} multiline hint="Paste the locked kit code. It is useless without its passphrase." />
              <Field label="RECOVERY PASSPHRASE" value={kitPass} onChangeText={setKitPass} secureTextEntry autoComplete="off" importantForAutofill="no" />
            </>
          ) : null}
          <Field label="NAME FOR THIS PHONE" value={label} onChangeText={setLabel} maxLength={64} />
          <Field label="NEW PASSPHRASE FOR THIS PHONE’S KEY (AT LEAST 10)" value={p1} onChangeText={setP1} secureTextEntry autoComplete="off" importantForAutofill="no" />
          <Field label="REPEAT IT" value={p2} onChangeText={setP2} secureTextEntry autoComplete="off" importantForAutofill="no" />
          <Btn label={busy ?? 'Sign and review'} busy={!!busy} disabled={!!busy || !ready} onPress={() => (how === 'wallet' ? setAsk(true) : void go())} />
        </Section>
      ) : (
        <Section label="REVIEW" n="02">
          <VaultStepsReview from={from} steps={review.steps} summary={review.summary} omegaFee={PHONE_NO_FEE.recovery} />
          <Btn kind="secondary" label="Open your vault (countdown)" onPress={() => router.replace('/vault/manage')} />
        </Section>
      )}
      {err ? <Note tone="signal" title="Stopped">{err}</Note> : null}
      <AuthSheet visible={ask} onClose={() => setAsk(false)} title="Unlock your wallet's words" cta="Use my wallet's words" action={async (auth) => void (await go(auth))} />
    </Screen>
  );
}
