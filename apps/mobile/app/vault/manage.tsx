/**
 * The vault on this phone: the phone's device key approves vault actions itself (docs/key-lifecycle.md §6).
 *  - Activate: a vault set up on this phone (both proofs kept) is created with one tap; the built-in wallet sends it.
 *  - Withdraw: device-signed TRANSFER. The amount typed is what leaves the vault; the live VAULT_WITHDRAW fee comes out
 *    of it as a second signed TRANSFER (same plan as the website and the extension). Max works.
 *  - Cancel a recovery someone started (CANCEL_RECOVERY), or finish one after the wait (anyone can).
 *  - Approve a new device (pair/show) and remove a device (devices) live on their own screens.
 * The phone's built-in wallet sends each step after the review; it only pays the network fee.
 */
import { useState } from 'react';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { formatEther, isAddress, parseEther } from 'viem';
import { formatRecoveryCountdown, recoveryPhase } from '@omega/crypto';
import { delayText } from '@omega/security';
import { activationReview } from '../../src/lib/vaultCreate';
import { readClient } from '../../src/chain/reads';
import { phoneAvailability } from '../../src/lib/phoneAvailability';
import { buildPhoneCancelRecoveryAction, buildPhoneCancelRecoveryTx, buildPhoneFinalizeRecoveryTx, buildPhoneTransferTx, checkPhoneCancelRecoveryTx, checkPhoneFinalizeRecoveryTx, checkPhoneTransferTx, fpKey, PHONE_NO_FEE, planPhoneWithdraw, planTotal } from '../../src/lib/vaultPhone';
import { phoneSigner, readVaultNow, readVaultWithdrawFee, useLinkedVault, usePhoneVaultState } from '../../src/vault/phoneVault';
import { recordError, useApp } from '../../src/state/store';
import { space } from '../../src/theme';
import { AddressBlock, AvailabilityTag, Btn, Field, Note, Row, Screen, Section, T, TokenIcon } from '../../src/ui';
import { VaultStepsReview, type PhoneVaultStep } from '../../src/ui/vaultReview';

type Review = { kind: 'withdraw' | 'cancel' | 'finish' | 'activate'; steps: PhoneVaultStep[]; summary: { label: string; value: string }[]; omegaFee: string };

export default function VaultManage() {
  const router = useRouter();
  const linked = useLinkedVault();
  const setup = useApp((s) => s.vault);
  const from = useApp((s) => (s.wallet?.selected ?? null) as `0x${string}` | null);
  const [tick, setTick] = useState(0);
  const [st] = usePhoneVaultState(linked?.address ?? null, linked?.keyHash, tick);
  const [amount, setAmount] = useState('');
  const [to, setTo] = useState('');
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);

  if (!linked) {
    return (
      <Screen title="Your vault" kicker="APPROVE FROM THIS PHONE" right={<AvailabilityTag state={phoneAvailability('pq-vault')} />}>
        <Note tone="dotted" title="No vault on this phone yet">Link this phone to your vault first (Devices → Link this phone), create a vault here, or start a recovery with your 24 backup words.</Note>
        <Btn label="Link this phone" onPress={() => router.push('/pair/scan')} />
        <Btn kind="secondary" label="Create a vault on this phone" onPress={() => router.push('/vault/create')} />
        <Btn kind="secondary" label="Recover a vault" onPress={() => router.push('/vault/recover')} />
      </Screen>
    );
  }
  const data = st.status === 'ok' ? st.data : null;
  const domain = { chainId: linked.chainId, vault: linked.address };
  const phase = data ? recoveryPhase(data.pending, data.chainNow) : null;
  const mineRecovery = !!phase && phase.kind !== 'none' && phase.newDeviceKeyHash === linked.keyHash;

  const run = async (what: string, fn: () => Promise<Review>) => {
    setErr(null);
    setReview(null);
    setPass('');
    setBusy(what);
    try {
      setReview(await fn());
    } catch (e) {
      recordError(e);
      setErr(e instanceof Error ? (/passphrase|decrypt|auth|tag/i.test(e.message) ? 'Wrong passphrase.' : e.message) : String(e));
    } finally {
      setBusy(null);
    }
  };

  const withdraw = () =>
    run('Signing on this phone…', async () => {
      if (!isAddress(to.trim())) throw new Error('Type the address to send to (0x followed by 40 letters and numbers).');
      let wei: bigint;
      try {
        wei = parseEther(amount.trim());
      } catch {
        throw new Error('Type an amount in ETH, for example 0.1.');
      }
      const pw = pass;
      const s = await readVaultNow(linked.address, linked.keyHash);
      if (!s.phoneActive) throw new Error('This phone’s key is not active on the vault.');
      const fee = await readVaultWithdrawFee();
      // The amount typed is what leaves the vault; the Omega fee comes out of it (Max works).
      const plan = planPhoneWithdraw({ chainId: linked.chainId, vault: linked.address, deviceKeyHash: linked.keyHash, asset: null, amount: wei, recipient: to.trim().toLowerCase() as `0x${string}`, nonce: s.nonce, expiry: s.chainNow + 900n }, fee, (v) => `${formatEther(v)} ETH`);
      const total = planTotal(plan);
      if (total > s.balance) throw new Error(`The vault holds ${formatEther(s.balance)} ETH; this takes out ${formatEther(total)} ETH.`);
      const sign = phoneSigner(domain, pw);
      const steps: PhoneVaultStep[] = [];
      for (const [i, a] of plan.actions.entries()) {
        const tx = buildPhoneTransferTx(linked.chainId, linked.address, a, await sign(a));
        steps.push({ title: i === 0 ? `Withdraw ${formatEther(a.amount)} ETH` : 'Pay the Omega fee', tx, checks: checkPhoneTransferTx(tx, linked.address, { amount: a.amount, recipient: a.recipient, asset: null, nonce: a.nonce, signerKeyHash: linked.keyHash }) });
      }
      const net = plan.actions[0]!.amount;
      return { kind: 'withdraw', steps, omegaFee: plan.omegaFee.text, summary: [{ label: 'Leaves the vault', value: `${formatEther(total)} ETH` }, { label: 'Arrives', value: `${formatEther(net)} ETH at ${to.trim()}` }, ...plan.lines.slice(1)] };
    });

  const cancel = () =>
    run('Signing the cancel on this phone…', async () => {
      const pw = pass;
      const s = await readVaultNow(linked.address, linked.keyHash);
      if (s.pending.executeAfter === 0n) throw new Error('No recovery is waiting any more.');
      const a = buildPhoneCancelRecoveryAction({ deviceKeyHash: linked.keyHash, pendingNewDeviceKeyHash: s.pending.newDeviceKeyHash, nonce: s.nonce, expiry: s.chainNow + 900n });
      const tx = buildPhoneCancelRecoveryTx(linked.chainId, linked.address, a, await phoneSigner(domain, pw)(a));
      return { kind: 'cancel', steps: [{ title: 'Cancel the waiting recovery', tx, checks: checkPhoneCancelRecoveryTx(tx, linked.address, { pendingKeyHash: s.pending.newDeviceKeyHash, nonce: s.nonce, signerKeyHash: linked.keyHash }) }], omegaFee: PHONE_NO_FEE.recovery, summary: [{ label: 'Stops', value: `the recovery to key ${fpKey(s.pending.newDeviceKeyHash)}` }, { label: 'Your devices', value: 'keep working as before' }] };
    });

  const finish = () =>
    run('Reading the vault…', async () => {
      const s = await readVaultNow(linked.address, linked.keyHash);
      const tx = buildPhoneFinalizeRecoveryTx(linked.chainId, linked.address);
      return { kind: 'finish', steps: [{ title: 'Finish recovery', tx, checks: checkPhoneFinalizeRecoveryTx(tx, linked.address, s) }], omegaFee: PHONE_NO_FEE.recovery, summary: [{ label: 'Becomes the only device', value: `key ${fpKey(s.pending.newDeviceKeyHash)}` }, { label: 'Every other device', value: 'stops working' }] };
    });

  const activate = () =>
    run('Test-running the creation…', async () => {
      if (!setup?.create || !linked) throw new Error('This vault was set up without its signed proofs. Create a new vault instead.');
      const r = await activationReview(readClient(), { chainId: linked.chainId, sender: (from ?? linked.address) as `0x${string}`, predicted: linked.address, deviceKeyHash: linked.keyHash, create: setup.create as Parameters<typeof activationReview>[1]['create'], backup: setup.backup }, { simulate: !!from });
      return { kind: 'activate', steps: [{ title: 'Create your vault', tx: r.tx, checks: r.checks }], omegaFee: 'None for creating a vault', summary: r.summary };
    });

  // Set up on this phone but not on the network yet: "Activate vault" sends the kept creation (both proofs signed).
  if (st.status === 'ok' && st.data === null) {
    return (
      <Screen title="Your vault" kicker="NOT ON THE NETWORK YET" right={<AvailabilityTag state={phoneAvailability('pq-vault')} />} onRefresh={() => setTick((n) => n + 1)} refreshing={false}>
        <AddressBlock label="VAULT · ROBINHOOD CHAIN" address={linked.address} />
        <Note tone="dotted">
          {setup?.create ? 'Your vault is set up on this phone and signed. Activate it when your Omega wallet has ETH for the network fee. Creating a vault has no Omega fee.' : 'This address has no vault yet, or the network has not caught up. Pull to refresh.'}
        </Note>
        {setup?.create && !review ? <Btn label="Activate vault" busy={!!busy} disabled={!!busy} onPress={activate} /> : null}
        {busy ? <Note tone="dotted">{busy}</Note> : null}
        {err ? <Note tone="signal" title="Stopped">{err}</Note> : null}
        {review ? (
          <Section label="REVIEW" n="01">
            <VaultStepsReview from={from} steps={review.steps} summary={review.summary} omegaFee={review.omegaFee} signLabel="Activate vault" />
            <Btn kind="quiet" label="Close and refresh" onPress={() => (setReview(null), setTick((n) => n + 1))} />
          </Section>
        ) : null}
      </Screen>
    );
  }

  return (
    <Screen title="Your vault" kicker="APPROVE FROM THIS PHONE" right={<AvailabilityTag state={phoneAvailability('pq-vault')} />} onRefresh={() => setTick((n) => n + 1)} refreshing={st.status === 'loading'}>
      <AddressBlock label="VAULT · ROBINHOOD CHAIN" address={linked.address} />
      <Section label="ON THE NETWORK" n="01">
        {st.status === 'error' ? <Note tone="signal" title="Couldn't read the vault">{st.error}</Note> : null}
        <Row label="Balance" value={data ? `${formatEther(data.balance)} ETH` : 'Reading…'} accessory={<TokenIcon symbol="ETH" address="native" chainId={4663} size={22} />} />
        <Row label="This phone’s key" value={fpKey(linked.keyHash)} sub={data ? (data.phoneActive ? 'Active on the vault: it can approve moves' : 'Not active on the vault') : undefined} />
        <Row label="Active devices" value={data ? String(data.activeDeviceCount) : '…'} />
        <Row label="Recovery wait" value={data ? delayText(data.recoveryDelay) : '…'} mono={false} />
        <Row label="Backup" value={setup?.backup === 'wallet' ? 'Your wallet’s 24 words' : setup?.backup === 'words' ? '24 backup words' : setup?.backup === 'kit' ? 'Recovery kit file' : 'Recovery kit or 24 words'} mono={false} />
        <Row label="Recovery" value={!phase ? '…' : phase.kind === 'none' ? 'Nothing waiting' : phase.kind === 'waiting' ? `Waiting · ${formatRecoveryCountdown(phase.secondsLeft)} left` : 'Wait over: it can be finished'} last />
      </Section>

      {phase && phase.kind !== 'none' ? (
        <Section label="RECOVERY" n="02">
          <Note tone="signal" title={mineRecovery ? 'Your recovery is waiting' : 'Someone started a recovery'}>
            {mineRecovery ? 'This phone started a recovery of this vault. When the waiting time is over, finish it here; then this phone’s key is the vault’s only device.' : 'Someone used your backup words (or recovery kit) to start a recovery of this vault. If it wasn’t you, cancel it now from this phone. If you do nothing, the new key takes over when the time is up.'}
          </Note>
          {!mineRecovery && data?.phoneActive ? (
            <>
              <Field label="DEVICE PASSPHRASE (THIS PHONE)" value={pass} onChangeText={setPass} secureTextEntry autoComplete="off" importantForAutofill="no" />
              <Btn label="Cancel this recovery" kind="signal" busy={!!busy} disabled={!!busy || pass.length === 0} onPress={cancel} />
            </>
          ) : null}
          {phase.kind === 'ready' ? <Btn label="Finish recovery" kind={mineRecovery ? 'primary' : 'secondary'} busy={!!busy} disabled={!!busy} onPress={finish} /> : null}
        </Section>
      ) : null}

      {data?.phoneActive ? (
        <Section label="WITHDRAW" n="03">
          <Field label="AMOUNT (ETH)" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" hint="What leaves the vault. The Omega fee comes out of it." />
          <Btn kind="quiet" size="sm" label="Max" disabled={!data || data.balance === 0n} onPress={() => data && setAmount(formatEther(data.balance))} />
          <Field label="SEND TO" value={to} onChangeText={setTo} autoCapitalize="none" autoCorrect={false} placeholder="0x…" />
          <Field label="DEVICE PASSPHRASE (THIS PHONE)" value={pass} onChangeText={setPass} secureTextEntry autoComplete="off" importantForAutofill="no" hint="Signs with this phone’s vault key. Never sent anywhere." />
          <Btn label="Sign on this phone and review" busy={!!busy} disabled={!!busy || !amount || !to || pass.length === 0} onPress={withdraw} />
          <T role="micro" muted>
            OMEGA FEE · THE LIVE VAULT WITHDRAWAL RATE, TAKEN FROM THE AMOUNT AND SHOWN IN THE REVIEW BEFORE YOU SEND
          </T>
        </Section>
      ) : null}

      {busy ? <Note tone="dotted">{busy}</Note> : null}
      {err ? <Note tone="signal" title="Stopped">{err}</Note> : null}
      {review ? (
        <Section label="REVIEW" n="04">
          <VaultStepsReview from={from} steps={review.steps} summary={review.summary} omegaFee={review.omegaFee} />
          <Btn kind="quiet" label="Close and refresh" onPress={() => (setReview(null), setTick((n) => n + 1))} />
        </Section>
      ) : null}

      <View style={{ gap: space[2] }}>
        {data?.phoneActive ? <Btn kind="secondary" label="Approve a new device" onPress={() => router.push('/pair/show')} /> : null}
        {data?.phoneActive ? <Btn kind="secondary" label="Remove a device" onPress={() => router.push('/devices')} /> : null}
        {data?.phoneActive ? <Btn kind="secondary" label="Make new backup words" hint="24 new words; the old backup stops working" onPress={() => router.push('/vault/words')} /> : null}
      </View>
    </Screen>
  );
}
