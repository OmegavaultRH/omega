/**
 * Recovery from the phone (docs/key-lifecycle.md §8): every device is lost, the recovery kit and a NEW key made on this
 * phone start the timelocked recovery. Nothing changes during the vault's waiting time; any device still held can cancel.
 * After the wait, the phone finishes it on the vault screen. Recovery has no Omega fee; the built-in wallet pays gas.
 */
import { useState } from 'react';
import { useRouter } from 'expo-router';
import { isAddress } from 'viem';
import { phoneAvailability } from '../../src/lib/phoneAvailability';
import { fpKey, parseKitText, PHONE_NO_FEE, startPhoneRecovery } from '../../src/lib/vaultPhone';
import { PHONE_VAULT_CHAIN, readVaultNow } from '../../src/vault/phoneVault';
import { storeDeviceContainer } from '../../src/platform/secureKeys';
import { useSecretScreen } from '../../src/platform/screenCapture';
import { recordError, session, setState, useApp } from '../../src/state/store';
import { AvailabilityTag, Btn, Field, Note, Screen, Section } from '../../src/ui';
import { VaultStepsReview, type PhoneVaultStep } from '../../src/ui/vaultReview';

export default function VaultRecover() {
  useSecretScreen('recovery');
  const router = useRouter();
  const hasKey = useApp((s) => !!s.vault);
  const from = useApp((s) => (s.wallet?.selected ?? null) as `0x${string}` | null);
  const [vaultText, setVaultText] = useState('');
  const [kitText, setKitText] = useState('');
  const [kitPass, setKitPass] = useState('');
  const [label, setLabel] = useState('Recovered phone');
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [review, setReview] = useState<{ steps: PhoneVaultStep[]; summary: { label: string; value: string }[] } | null>(null);

  if (hasKey && !review) {
    return (
      <Screen title="Recover a vault" kicker="WITH YOUR RECOVERY KIT" right={<AvailabilityTag state={phoneAvailability('vault-recovery')} />}>
        <Note tone="signal" title="This phone already has a vault key">Recovery makes a new key on this phone. If this phone’s key is lost or belongs to another vault, erase local data first (Settings). If a recovery is already waiting for this phone, open your vault to see the countdown.</Note>
        <Btn label="Open your vault" onPress={() => router.replace('/vault/manage')} />
      </Screen>
    );
  }

  return (
    <Screen title="Recover a vault" kicker="WITH YOUR RECOVERY KIT" right={<AvailabilityTag state={phoneAvailability('vault-recovery')} />}>
      <Note tone="dotted">Your recovery kit and a new key made on this phone start a recovery. Nothing changes until the vault’s waiting time has passed, and any device you still have can cancel it in that time. Recovery has no Omega fee.</Note>
      {!review ? (
        <Section label="START RECOVERY" n="01">
          <Field label="VAULT ADDRESS" value={vaultText} onChangeText={setVaultText} autoCapitalize="none" autoCorrect={false} placeholder="0x…" />
          <Field label="RECOVERY KIT CODE (omgk:…)" value={kitText} onChangeText={setKitText} autoCapitalize="none" autoCorrect={false} multiline hint="Paste the locked kit code. It is useless without its passphrase." />
          <Field label="RECOVERY PASSPHRASE" value={kitPass} onChangeText={setKitPass} secureTextEntry autoComplete="off" importantForAutofill="no" />
          <Field label="NAME FOR THIS PHONE" value={label} onChangeText={setLabel} maxLength={64} />
          <Field label="NEW PASSPHRASE FOR THIS PHONE’S KEY (AT LEAST 10)" value={p1} onChangeText={setP1} secureTextEntry autoComplete="off" importantForAutofill="no" />
          <Field label="REPEAT IT" value={p2} onChangeText={setP2} secureTextEntry autoComplete="off" importantForAutofill="no" />
          <Btn
            label={busy ? 'Working… (the kit is slow to open on purpose)' : 'Sign with the kit and review'}
            busy={busy}
            disabled={busy || !vaultText || !kitText || !kitPass || p1.length < 10}
            onPress={() => {
              setErr(null);
              if (!isAddress(vaultText.trim())) return setErr('Type the vault address (0x followed by 40 letters and numbers).');
              if (p1 !== p2) return setErr('The new passphrases don’t match.');
              const pw = p1;
              const kpw = kitPass;
              setP1('');
              setP2('');
              setKitPass('');
              setBusy(true);
              setTimeout(async () => {
                try {
                  const vault = vaultText.trim().toLowerCase() as `0x${string}`;
                  const kit = parseKitText(kitText);
                  const st = await readVaultNow(vault);
                  const r = startPhoneRecovery({ chainId: PHONE_VAULT_CHAIN, state: st, kit, kitPassphrase: kpw, devicePassphrase: pw });
                  kit.fill(0);
                  // The new key is kept now, before anything is sent: without it the recovery could never be finished.
                  await storeDeviceContainer(r.device.container, { requireBiometrics: false });
                  r.device.container.fill(0);
                  const now = Date.now();
                  setState((s) => ({ vault: { deviceKeyHash: r.device.keyHash, deviceLabel: label.trim() || 'Recovered phone', createdAt: now, kdf: 'Argon2id 19 MiB t=2', recoveryDelayDays: Math.max(2, Math.min(90, Number(st.recoveryDelay / 86_400n))), address: vault, chainId: PHONE_VAULT_CHAIN }, devices: [...s.devices.filter((d) => !d.thisDevice), { keyHash: r.device.keyHash, label: label.trim() || 'Recovered phone', addedAt: now, status: 'enroll-prepared', thisDevice: true }] }));
                  session.unlock(now);
                  setState({ locked: false }, false);
                  const days = Number(st.recoveryDelay) / 86_400;
                  setReview({
                    steps: [{ title: 'Start recovery of your vault', tx: r.tx, checks: r.checks }],
                    summary: [
                      { label: 'After the wait', value: `${days} days: this phone’s new key ${fpKey(r.device.keyHash)} becomes the vault’s only device` },
                      { label: 'Other devices', value: 'stop working then; until then any of them can cancel' },
                    ],
                  });
                } catch (e) {
                  recordError(e);
                  const m = e instanceof Error ? e.message : String(e);
                  setErr(/not the recovery key/.test(m) ? 'This recovery kit belongs to a different vault.' : /role/.test(m) ? 'This is a device key, not a recovery kit.' : /passphrase|decrypt|auth|tag/i.test(m) ? 'Wrong recovery passphrase.' : m);
                } finally {
                  setBusy(false);
                }
              }, 50);
            }}
          />
        </Section>
      ) : (
        <Section label="REVIEW" n="02">
          <VaultStepsReview from={from} steps={review.steps} summary={review.summary} omegaFee={PHONE_NO_FEE.recovery} />
          <Btn kind="secondary" label="Open your vault (countdown)" onPress={() => router.replace('/vault/manage')} />
        </Section>
      )}
      {err ? <Note tone="signal" title="Stopped">{err}</Note> : null}
    </Screen>
  );
}
