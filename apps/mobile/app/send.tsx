import { useEffect, useMemo, useState } from 'react';
import { phoneAvailability } from '../src/lib/phoneAvailability';
import { View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { parseUnits, AmountError, getFeature } from '@omega/domain';
import { buildVaultAction, vaultAuthDigest, ZERO32, type VaultAction } from '@omega/crypto';
import { formatFixed } from '@omega/design/geometry';
import { useApp } from '../src/state/store';
import { DEMO_ADDR } from '../src/lib/demoAddresses';
import { liveOmegaFeeText } from '../src/lib/omegaFee';
import { useOmegaFee } from '../src/chain/omegaFeeLive';
import { assessRecipient, displayedMatchesPayload } from '../src/lib/clipboard';
import { ADDRESS_ERRORS } from '../src/lib/address';
import { demoState } from '../src/lib/demo';
import { useTheme, space } from '../src/theme';
import { AddressBlock, AvailabilityTag, Btn, DemoStamp, Field, Marker, Note, Screen, Stamp, T } from '../src/ui';
import { Receipt } from '../src/ui/print';
import type { AddressBookEntry } from '@omega/security';

// DEMO-only fixtures (synthetic). The demo vault address is the key-lifecycle §6.5 test-vector vault.
const DEMO_VAULT = DEMO_ADDR.vault;
const DEMO_BOOK: AddressBookEntry[] = [
  { address: DEMO_ADDR.savings, label: 'Savings (demo address)', source: 'user' },
  { address: DEMO_ADDR.exchange, label: 'Exchange deposit (demo address)', source: 'history' },
];
const DEMO_POISON = DEMO_ADDR.poison;
const DEMO_DEVICE = `0x${'5e'.repeat(32)}` as const;

type Step = 'recipient' | 'amount' | 'review';

export default function Send() {
  const { c } = useTheme();
  const router = useRouter();
  const p = useLocalSearchParams<{ demo?: string; step?: Step; poison?: string }>();
  const mode = useApp((s) => s.mode);
  const vault = useApp((s) => s.vault);
  // VAULT_WITHDRAW: live rate once Omega's fee address is deployed (no read before; a failed read is shown, never guessed).
  const withdrawFee = useOmegaFee('VAULT_WITHDRAW');
  const book = useApp((s) => s.addressBook);
  const lastCopied = useApp((s) => s.lastCopiedByApp);
  const isDemo = mode === 'demo' || p.demo === '1';
  const demo = isDemo ? demoState('demo') : null;
  const addressBook = isDemo ? DEMO_BOOK : book;

  const [step, setStep] = useState<Step>(p.step ?? 'recipient');
  const [raw, setRaw] = useState(p.poison === '1' ? DEMO_POISON.toLowerCase() : p.step === 'review' ? DEMO_BOOK[0]!.address : '');
  const [pasted, setPasted] = useState(p.poison === '1');
  const [ack, setAck] = useState(false);
  const [amountText, setAmountText] = useState(p.step === 'review' ? '0.25' : '');
  const [now, setNow] = useState(Date.now());
  const [expiry] = useState(() => BigInt(Math.floor(Date.now() / 1000) + 900));
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const assessment = assessRecipient(raw, { addressBook, lastCopiedByApp: p.poison === '1' ? DEMO_BOOK[0]!.address : lastCopied, pasted });
  let amountRaw: bigint | null = null;
  let amountErr: string | null = null;
  try {
    if (amountText) amountRaw = parseUnits(amountText, 18, { locale: 'en' });
  } catch (e) {
    amountErr = e instanceof AmountError ? e.message : 'Invalid amount.';
  }
  const available = demo ? demo.vault.ethRaw : 0n;
  if (amountRaw !== null && amountRaw > available) amountErr = 'More than the vault holds.';
  if (amountRaw === 0n) amountErr = 'Enter an amount above zero.';

  const action: VaultAction | null = useMemo(() => {
    if (!assessment.input.ok || amountRaw === null || amountErr) return null;
    try {
      return buildVaultAction('TRANSFER', { deviceKeyHash: (vault?.deviceKeyHash as `0x${string}`) ?? DEMO_DEVICE, asset: '0x0000000000000000000000000000000000000000', amount: amountRaw, recipient: assessment.input.address, nonce: 7n, expiry });
    } catch {
      return null;
    }
  }, [assessment.input, amountRaw, amountErr, vault, expiry]);
  const digest = action ? vaultAuthDigest({ chainId: 4663, vault: DEMO_VAULT }, action) : null;
  const secondsLeft = Math.max(0, Number(expiry) - Math.floor(now / 1000));
  const matches = action && assessment.input.ok ? displayedMatchesPayload(assessment.input.address, action.recipient) : false;

  if (!isDemo) {
    return (
      <Screen title="Send" kicker="FROM YOUR VAULT">
        <AvailabilityTag state={phoneAvailability('pq-vault')} />
        <Note tone="dotted" title="Withdraw from Your vault">To take money out of your vault, open Your vault: this phone's key approves the withdrawal there. To send from your normal wallet, use the Send tab.</Note>
        <Btn label="Open your vault" onPress={() => router.replace('/vault/manage')} />
        <T role="bodySm">You can try the address checks and the review screen in the demo.</T>
        <Btn kind="secondary" label="Try in demo" onPress={() => router.replace('/send?demo=1')} />
      </Screen>
    );
  }

  return (
    <Screen title={step === 'review' ? 'Review' : 'Send'} kicker={step === 'review' ? 'CHECK BEFORE YOU APPROVE' : `STEP ${step === 'recipient' ? 1 : 2} OF 3 · ${step === 'recipient' ? 'WHO' : 'HOW MUCH'}`} right={<DemoStamp />}>
      {step === 'recipient' ? (
        <>
          <Field
            label="SEND TO (ROBINHOOD CHAIN ADDRESS)"
            placeholder="0x…"
            value={raw}
            onChangeText={(t) => {
              setRaw(t);
              setPasted(false);
              setAck(false);
            }}
            error={raw && !assessment.input.ok ? ADDRESS_ERRORS[assessment.input.reason] : null}
          />
          <Btn
            kind="quiet"
            label="Paste"
            style={{ alignSelf: 'flex-start', paddingHorizontal: 0 }}
            onPress={async () => {
              const t = await Clipboard.getStringAsync();
              setRaw(t.trim());
              setPasted(true);
              setAck(false);
            }}
          />
          {assessment.input.ok ? (
            <View style={{ gap: space[2] }}>
              <AddressBlock label={assessment.known ? `SAVED CONTACT · ${assessment.known.label.toUpperCase()}` : 'NEW ADDRESS · NOT IN YOUR CONTACTS'} address={assessment.input.address} />
              <T role="micro" muted>
                CHECK EVERY GROUP OF CHARACTERS, NOT JUST THE START AND END
              </T>
            </View>
          ) : null}
          {assessment.messages.map((m, i) => (
            <View key={i} style={{ backgroundColor: assessment.level === 'block' || assessment.level === 'warn' ? c.signal : c.paperSunk, borderRadius: 16, padding: space[3], gap: space[2] }}>
              <View style={{ flexDirection: 'row', gap: space[2], alignItems: 'center' }}>
                {assessment.level !== 'notice' ? <Marker n={i + 1} onSignal /> : null}
                <Stamp tone={assessment.level === 'notice' ? 'dotted' : 'inverse'}>{assessment.level === 'block' ? 'STOP' : assessment.level === 'warn' ? 'LOOKS LIKE A CONTACT' : 'NOTE'}</Stamp>
              </View>
              <T role="bodySm" color={assessment.level === 'notice' ? c.ink : c.onSignal}>
                {m}
              </T>
              {assessment.lookalikes[0] && i === assessment.messages.length - 1 ? (
                <View style={{ gap: 2 }}>
                  <T role="micro" color={c.onSignal}>
                    YOUR SAVED “{assessment.lookalikes[0].similarTo.label.toUpperCase()}”
                  </T>
                  <T role="data" color={c.onSignal}>
                    {assessment.lookalikes[0].similarTo.address}
                  </T>
                  <T role="micro" color={c.onSignal}>
                    WHAT YOU PASTED
                  </T>
                  <T role="data" color={c.onSignal}>
                    {assessment.lookalikes[0].candidate}
                  </T>
                </View>
              ) : null}
            </View>
          ))}
          {assessment.level === 'warn' ? <Btn kind="secondary" label={ack ? 'Got it' : 'I checked: this is the right address'} onPress={() => setAck(true)} /> : null}
          <Btn label="Continue" disabled={!assessment.input.ok || assessment.level === 'block' || (assessment.level === 'warn' && !ack)} onPress={() => setStep('amount')} />
          {assessment.level === 'block' && assessment.input.ok ? <T role="bodySm" muted>We stopped this. Clear the box and copy the address again from somewhere you trust.</T> : null}
        </>
      ) : null}

      {step === 'amount' ? (
        <>
          <Field label="AMOUNT (ETH)" placeholder="0.0" keyboardType="decimal-pad" value={amountText} onChangeText={setAmountText} error={amountText ? amountErr : null} hint={`Your vault has ${formatFixed(available, 18, 4).text} ETH (demo).`} />
          <Btn label="Check details" disabled={!action} onPress={() => setStep('review')} />
          <Btn kind="quiet" label="← Change address" onPress={() => setStep('recipient')} />
        </>
      ) : null}

      {step === 'review' && action && assessment.input.ok ? (
        <>
          <Receipt
            title="Send from vault"
            state="review"
            demo
            rows={[
              { label: 'Network', value: 'Robinhood Chain · 4663' },
              { label: 'From vault', value: `Vault Ω-01 · ${DEMO_VAULT.slice(0, 6)}…${DEMO_VAULT.slice(-5)} (demo address)` },
              { label: 'Action', value: 'Send (vault action 1)', strong: true },
              { label: 'Asset', value: 'ETH · native (0x0…0)' },
              { label: 'Amount', value: `${formatFixed(action.amount, 18, 6).text} ETH`, strong: true },
              { label: 'Base units', value: action.amount.toString() },
              { label: 'Balance change', value: `Vault −${formatFixed(action.amount, 18, 4).text} ETH` },
              { label: 'Helper fee', value: '0 ETH · you pay the network fee' },
              { label: 'Omega fee', value: liveOmegaFeeText(withdrawFee, 'VAULT_WITHDRAW', action.amount, (v) => `${formatFixed(v, 18, 6).text} ETH`) },
              { label: 'Network fee', value: 'Shown when you approve' },
              { label: 'Nonce', value: `${action.nonce.toString()} (demo; checked when you approve)` },
              { label: 'Expires', value: `in ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}` },
              { label: 'Approved with', value: 'Your key on this phone (ML-DSA-65)' },
              { label: 'Signer', value: vault ? `${vault.deviceLabel} · ${vault.deviceKeyHash.slice(0, 10)}…` : 'Demo device key' },
            ]}
          >
            <View style={{ borderTopWidth: 1.5, borderColor: c.ink, paddingTop: space[3], gap: space[2] }}>
              <AddressBlock label={assessment.known ? `SENDING TO · ${assessment.known.label.toUpperCase()}` : 'SENDING TO · NEW ADDRESS'} address={assessment.input.address} />
              <Stamp tone={matches ? 'inverse' : 'dotted'}>{matches ? 'ADDRESS MATCHES WHAT YOU APPROVE' : 'ADDRESS DOESN’T MATCH — DON’T APPROVE'}</Stamp>
              <T role="micro" muted>
                TECHNICAL: WHAT YOUR KEY SIGNS (DIGEST)
              </T>
              <T role="data" muted selectable style={{ fontSize: 12, lineHeight: 16 }}>
                {digest}
              </T>
              <T role="micro" muted>
                EXTRA {action.extra === ZERO32 ? '0' : action.extra} · TARGET 0x0 · DATA 0
              </T>
            </View>
          </Receipt>
          <Note tone="dotted">If the address, amount or network changes, you'll see this check again. Nothing is done until it shows as Confirmed.</Note>
          <Note tone="dotted" title="Demo: nothing is sent">With your own vault, you approve this with your key in Your vault → Withdraw.</Note>
          {vault ? <Btn label="Open your vault" onPress={() => router.push('/vault/manage')} /> : null}
          <Btn kind="secondary" label="Cancel" onPress={() => router.back()} />
        </>
      ) : null}
    </Screen>
  );
}
