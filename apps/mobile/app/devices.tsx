import { useState } from 'react';
import { phoneAvailability } from '../src/lib/phoneAvailability';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { isHex } from 'viem';
import { buildPhoneRevokeAction, buildPhoneRevokeTx, checkPhoneRevokeTx, fpKey, PHONE_NO_FEE, revokeBlocker } from '../src/lib/vaultPhone';
import { phoneSigner, readVaultNow, useLinkedVault } from '../src/vault/phoneVault';
import { readIsDeviceActive } from '../src/chain/reads';
import { recordError, setState, useApp } from '../src/state/store';
import { useTheme, space } from '../src/theme';
import { AvailabilityTag, Btn, Field, Note, Screen, Section, Stamp, T } from '../src/ui';
import { VaultStepsReview, type PhoneVaultStep } from '../src/ui/vaultReview';

export default function Devices() {
  const { c } = useTheme();
  const router = useRouter();
  const devices = useApp((s) => s.devices);
  const linked = useLinkedVault();
  const from = useApp((s) => (s.wallet?.selected ?? null) as `0x${string}` | null);
  const [target, setTarget] = useState<{ keyHash: `0x${string}`; label: string } | null>(null);
  const [typedKey, setTypedKey] = useState('');
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [review, setReview] = useState<PhoneVaultStep[] | null>(null);

  const prepare = async (t: { keyHash: `0x${string}`; label: string }) => {
    if (!linked) return;
    setErr(null);
    setReview(null);
    const pw = pass;
    setPass('');
    setBusy(true);
    try {
      const st = await readVaultNow(linked.address, linked.keyHash);
      if (!st.phoneActive) throw new Error('This phone’s key is not active on the vault, so it can’t approve this.');
      const blocker = revokeBlocker(st, (await readIsDeviceActive(linked.chainId, linked.address, t.keyHash)).active);
      if (blocker) throw new Error(blocker);
      const a = buildPhoneRevokeAction({ deviceKeyHash: linked.keyHash, revokeKeyHash: t.keyHash, nonce: st.nonce, expiry: st.chainNow + 900n });
      const tx = buildPhoneRevokeTx(linked.chainId, linked.address, a, await phoneSigner({ chainId: linked.chainId, vault: linked.address }, pw)(a));
      setState((s) => ({ devices: s.devices.map((x) => (x.keyHash === t.keyHash ? { ...x, status: 'revoke-prepared' } : x)) }));
      setReview([{ title: `Remove device “${t.label}”`, tx, checks: checkPhoneRevokeTx(tx, linked.address, { revokeKeyHash: t.keyHash, nonce: st.nonce, signerKeyHash: linked.keyHash, activeDeviceCount: st.activeDeviceCount }) }]);
    } catch (e) {
      recordError(e);
      setErr(e instanceof Error ? (/passphrase|decrypt|auth|tag/i.test(e.message) ? 'Wrong passphrase.' : e.message) : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title="Devices" kicker="KEYS THAT CAN APPROVE FOR YOUR VAULT" right={<AvailabilityTag state={phoneAvailability('device-authorization')} />}>
      <Note tone="dotted">This list is saved on this phone. Your vault on the blockchain keeps the official list. {linked ? 'This phone’s key can approve adding and removing devices; every change goes through a review first.' : 'Link this phone to your vault to approve devices from here.'}</Note>
      {devices.length === 0 ? <Note tone="dotted" title="No devices">Create a key or link this phone to another device first.</Note> : null}
      {devices.map((d) => (
        <View key={d.keyHash} style={{ borderRadius: 16, backgroundColor: c.lens, boxShadow: d.thisDevice ? `inset 0 0 0 1.5px ${c.ink}` : `inset 0 0 0 1px ${c.rule}`, padding: space[3], gap: 4 } as object}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <T role="label">{d.label}</T>
            <Stamp tone={d.status === 'active-local' ? 'inverse' : 'outline'}>{d.thisDevice ? 'THIS PHONE' : d.status === 'enroll-prepared' ? 'BEING ADDED' : d.status === 'revoke-prepared' ? 'BEING REMOVED' : 'ACTIVE'}</Stamp>
          </View>
          <T role="data">{fpKey(d.keyHash)}</T>
          <T role="micro" muted>
            ADDED {new Date(d.addedAt).toISOString().slice(0, 10)} · {d.status === 'enroll-prepared' ? 'WAITING FOR THE VAULT' : d.status === 'revoke-prepared' ? 'REMOVAL SIGNED, CHECK ACTIVITY' : 'KEY ON THIS PHONE'}
          </T>
          {!d.thisDevice && linked ? <Btn kind="secondary" label="Remove this device" onPress={() => setTarget({ keyHash: d.keyHash as `0x${string}`, label: d.label })} /> : null}
        </View>
      ))}
      {linked ? (
        <Section label="REMOVE A DEVICE" n="01">
          {!target ? (
            <>
              <T role="bodySm">Remove a device that isn’t listed here by its full key hash (the website shows it under the device).</T>
              <Field label="DEVICE KEY HASH (0x + 64)" value={typedKey} onChangeText={setTypedKey} autoCapitalize="none" autoCorrect={false} />
              <Btn kind="secondary" label="Choose this key" disabled={!(isHex(typedKey.trim()) && typedKey.trim().length === 66)} onPress={() => setTarget({ keyHash: typedKey.trim().toLowerCase() as `0x${string}`, label: `key ${fpKey(typedKey.trim())}` })} />
            </>
          ) : (
            <>
              <T role="bodySm">Removing “{target.label}” ({fpKey(target.keyHash)}) stops it for good. Anything it approved but didn’t send stops working. The vault’s last device can’t be removed.</T>
              <Field label="DEVICE PASSPHRASE (THIS PHONE)" value={pass} onChangeText={setPass} secureTextEntry autoComplete="off" importantForAutofill="no" />
              <Btn label="Sign on this phone and review" busy={busy} disabled={busy || pass.length === 0} onPress={() => void prepare(target)} />
              <Btn kind="quiet" label="Choose another device" onPress={() => (setTarget(null), setReview(null))} />
            </>
          )}
          {err ? <Note tone="signal" title="Stopped">{err}</Note> : null}
          {review ? <VaultStepsReview from={from} steps={review} summary={[{ label: 'Removes', value: `${target?.label ?? ''} (${fpKey(target?.keyHash ?? '')})` }, { label: 'Money', value: 'none moves' }]} omegaFee={PHONE_NO_FEE.revoke} /> : null}
        </Section>
      ) : null}
      <Btn kind="secondary" label={linked ? 'Approve a new device' : 'Link this phone'} onPress={() => router.push(linked ? '/pair/show' : '/pair')} />
      <Note title="Lost a device?">Remove it from another device you still have. If you have none, recover the vault with your 24 backup words. Recovery has a waiting time, so your devices can cancel a recovery you didn't start.</Note>
    </Screen>
  );
}
