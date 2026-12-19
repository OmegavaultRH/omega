import { useState } from 'react';
import { phoneAvailability } from '../../src/lib/phoneAvailability';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { parseUnits, AmountError, getFeature } from '@omega/domain';
import { phoneVaultFactory } from '../../src/vault/phoneVault';
import { formatFixed } from '@omega/design/geometry';
import { useApp } from '../../src/state/store';
import { demoState } from '../../src/lib/demo';
import { useTheme, space } from '../../src/theme';
import { AvailabilityTag, Btn, DemoStamp, Field, Icon, Note, Screen, Section, T, TokenIcon } from '../../src/ui';
import { Receipt } from '../../src/ui/print';

export default function Protect() {
  const { c } = useTheme();
  const router = useRouter();
  const mode = useApp((s) => s.mode);
  const vault = useApp((s) => s.vault);
  const recovery = useApp((s) => s.recovery);
  const wallet = useApp((s) => s.wallet);
  const [amountText, setAmountText] = useState('');
  const [review, setReview] = useState(false);
  const demo = mode === 'demo' ? demoState('demo') : null;

  if (!demo) {
    return (
      <Screen title="Protect" kicker="MOVE MONEY INTO YOUR VAULT">
        <AvailabilityTag state={phoneAvailability('pq-vault')} />
        <Section label="WHAT YOU STILL NEED" n="01">
          <View style={{ gap: space[2] }}>
            {[
              ['A key on this phone', !!vault],
              ['Backup words set (24 words)', !!vault?.create || !!vault?.address || !!recovery?.verifiedAt],
              ['Vaults live on the network', !!phoneVaultFactory()],
              ['A wallet on this phone to send from', !!wallet],
            ].map(([label, ok]) => (
              <View key={String(label)} style={{ flexDirection: 'row', gap: space[3], alignItems: 'center' }}>
                <View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: ok ? '#12754a' : 'transparent', borderWidth: ok ? 0 : 1.5, borderColor: c.dotted, alignItems: 'center', justifyContent: 'center' }}>{ok ? <Icon name="check" size={12} color="#fff" strokeWidth={2.6} /> : null}</View>
                <T role="body" style={{ flex: 1 }}>
                  {label as string}
                </T>
                <T role="micro" muted>
                  {ok ? 'DONE' : 'NOT YET'}
                </T>
              </View>
            ))}
          </View>
        </Section>
        <Note tone="dotted">Sending money to a normal address doesn't protect it. Only a vault, controlled by your device key, does. Create one on this phone: your phone's key controls it and 24 words back it up. A phone linked to a vault approves its withdrawals, devices and recovery steps.</Note>
        {vault?.address ? <Btn label="Open your vault on this phone" onPress={() => router.push('/vault/manage')} /> : null}
        {!vault ? <Btn label="Create vault key" onPress={() => router.replace('/vault/create')} /> : null}
        {vault && !vault.address ? <Btn label="Create your vault" onPress={() => router.push('/vault/create')} /> : null}
        {!vault ? <Btn kind="secondary" label="Recover a vault" onPress={() => router.push('/vault/recover')} /> : null}
        <Btn kind="secondary" label="Try it with demo numbers" onPress={() => router.push('/?scenario=demo')} />
      </Screen>
    );
  }

  let raw: bigint | null = null;
  let err: string | null = null;
  try {
    if (amountText) raw = parseUnits(amountText, 18, { locale: 'en' });
  } catch (e) {
    err = e instanceof AmountError ? e.message : 'Invalid amount.';
  }
  if (raw !== null && raw > demo.wallet.ethRaw) err = 'More than the wallet holds.';
  if (raw === 0n) err = 'Enter an amount above zero.';

  return (
    <Screen title={review ? 'Check your deposit' : 'Protect'} kicker={review ? 'CHECK BEFORE YOU APPROVE' : 'WALLET → VAULT'} right={<DemoStamp />}>
      {!review ? (
        <>
          <View style={{ flexDirection: 'row' }}>
            <View style={{ flex: 1, borderRadius: 16, backgroundColor: c.paperSunk, padding: space[3], gap: 4 }}>
              <T role="micro" muted>
                FROM · YOUR NORMAL WALLET
              </T>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <TokenIcon symbol="ETH" address="native" chainId={4663} size={20} />
                <T role="dataLg">{formatFixed(demo.wallet.ethRaw, 18, 4).text} ETH</T>
              </View>
              <T role="bodySm" muted>
                Not protected
              </T>
            </View>
            <View style={{ flex: 1, borderRadius: 16, backgroundColor: c.lens, boxShadow: `inset 0 0 0 1px ${c.rule}`, padding: space[3], gap: 4 } as object}>
              <T role="micro" muted>
                TO · {demo.vault.label.toUpperCase()}
              </T>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <TokenIcon symbol="ETH" address="native" chainId={4663} size={20} />
                <T role="dataLg">{formatFixed(demo.vault.ethRaw, 18, 4).text} ETH</T>
              </View>
              <T role="bodySm" muted>
                Protected by your phone key
              </T>
            </View>
          </View>
          <Field label="AMOUNT TO PROTECT (ETH)" keyboardType="decimal-pad" placeholder="0.0" value={amountText} onChangeText={setAmountText} error={amountText ? err : null} hint="Leave a little ETH in your wallet to pay network fees." />
          <Btn label="Check details" disabled={raw === null || !!err} onPress={() => setReview(true)} />
        </>
      ) : raw !== null ? (
        <>
          <Receipt
            title="Deposit to vault"
            state="review"
            demo
            rows={[
              { label: 'Network', value: 'Robinhood Chain · 4663' },
              { label: 'From', value: 'Your normal wallet (it approves this)' },
              { label: 'To', value: `${demo.vault.label} · 0x0000…A11cE (demo address)` },
              { label: 'Amount', value: `${formatFixed(raw, 18, 6).text} ETH`, strong: true },
              { label: 'Wallet after', value: `${formatFixed(demo.wallet.ethRaw - raw, 18, 4).text} ETH (minus network fee)` },
              { label: 'Vault after (once confirmed)', value: `${formatFixed(demo.vault.ethRaw + raw, 18, 4).text} ETH` },
              { label: 'Network fee', value: 'Estimated by your wallet' },
              { label: 'Omega fee', value: 'None' },
              { label: 'Approved with', value: 'Your normal wallet' },
            ]}
          >
            <View style={{ borderTopWidth: 1.5, borderColor: c.ink, paddingTop: space[3], gap: space[2] }}>
              <T role="label">Who can move this money after</T>
              <T role="bodySm">Once this deposit is confirmed, only the key on your phone (or your recovery key, after its waiting time) can move this money. Your normal wallet can't. Everything else in your wallet stays as it is, unprotected.</T>
            </View>
          </Receipt>
          <Note tone="dotted">Your vault balance only changes once the deposit is confirmed. Until then it's shown striped, as waiting.</Note>
          <Note tone="dotted" title="Demo: nothing is sent">With your own vault, you put ETH in by sending it to the vault's address from your wallet. Open Your vault to see its address.</Note>
          <Btn kind="secondary" label="Change amount" onPress={() => setReview(false)} />
        </>
      ) : null}
    </Screen>
  );
}
