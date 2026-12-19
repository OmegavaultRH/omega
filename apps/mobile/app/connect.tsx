import { useState } from 'react';
import { View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { setState, completeMissionStep, useApp } from '../src/state/store';
import { checkAddressInput, ADDRESS_ERRORS } from '../src/lib/address';
import { watchAdapter } from '../src/wallet/adapters';
import { space } from '../src/theme';
import { AddressBlock, Btn, Field, Note, Screen, Section, T } from '../src/ui';
import { FeatureTag } from '../src/ui/review';
import { APP_NAME, STORE_BUILD_HIDES_UNFINISHED } from '../src/lib/storeBuild';

export default function Connect() {
  const router = useRouter();
  const p = useLocalSearchParams<{ address?: string; chain?: string }>();
  const fromLink = !!p.address;
  const [raw, setRaw] = useState(p.address ?? '');
  const [submitted, setSubmitted] = useState(false);
  const watching = useApp((s) => s.watch);
  const check = checkAddressInput(raw);
  const chainOk = !p.chain || p.chain === '4663';

  return (
    <Screen title="Connect" kicker="WALLET · VIEW ONLY">
      {fromLink ? <Note tone="signal" title="Opened from a link">A link asked {APP_NAME} to show this address. Nothing happens until you confirm below. Make sure you recognise it.</Note> : null}

      <Section label="LOOK UP AN ADDRESS" n="01">
        <T role="bodySm">See the balance, HoodLock locks and spending permissions of any address on Robinhood Chain. You can look but not send. The address stays on this phone.</T>
        <Field
          label="ADDRESS ON ROBINHOOD CHAIN (4663)"
          placeholder="0x…"
          value={raw}
          onChangeText={(t) => {
            setRaw(t);
            setSubmitted(false);
          }}
          error={submitted && !check.ok ? ADDRESS_ERRORS[check.reason] : !chainOk ? 'Only Robinhood Chain (4663) works here.' : null}
          hint={check.ok && check.checksum === 'absent' ? 'This address is all one case, so we can\'t catch typos. Compare every group below.' : 'Paste the full address that starts with 0x.'}
        />
        <Btn kind="quiet" label="Paste" onPress={async () => setRaw((await Clipboard.getStringAsync()).trim())} style={{ alignSelf: 'flex-start', paddingHorizontal: 0 }} />
        {check.ok ? <AddressBlock label="YOU WILL SEE" address={check.address} /> : null}
        <Btn
          label={watching ? 'Show this address instead' : 'Show this address'}
          disabled={!chainOk}
          onPress={async () => {
            setSubmitted(true);
            if (!check.ok) return;
            const acct = await watchAdapter.connect({ address: check.address, chainId: 4663 });
            setState({ mode: 'watch', watch: { address: acct.address, chainId: acct.chainId }, onboarded: true });
            completeMissionStep('review-approvals', 'connect', 'local_state');
            router.replace('/');
          }}
        />
      </Section>

      <Section label="A WALLET ON THIS PHONE" n="02" right={<FeatureTag id="local-key-storage" />}>
        <T role="bodySm">To send, swap or approve from the phone, create a wallet here or import yours. Keys are encrypted on this phone and every transaction is reviewed and signed here.</T>
        <View style={{ flexDirection: 'row', gap: space[2] }}>
          <Btn style={{ flex: 1 }} size="sm" label="Create" onPress={() => router.push('/wallet/create')} />
          <Btn style={{ flex: 1 }} size="sm" kind="secondary" label="Import" onPress={() => router.push('/wallet/import')} />
        </View>
      </Section>

      {/* WalletConnect isn't in the phone app: the store build leaves the section out (src/lib/storeBuild.ts). */}
      {STORE_BUILD_HIDES_UNFINISHED ? null : (
      <Section label="CONNECT ANOTHER WALLET APP" n="03" right={<FeatureTag id="mobile" />}>
        <T role="bodySm" muted>
          Signing with a separate wallet app (WalletConnect) is coming soon. Until then, create or import a wallet on this phone. Omega Wallet never asks for another app's recovery phrase.
        </T>
        <Btn kind="secondary" label="Connect with WalletConnect" disabled hint="Coming soon. Use a wallet on this phone for now." />
      </Section>
      )}

      <Section label="OR" n="04">
        <View style={{ gap: space[2] }}>
          <Btn kind="secondary" label="Explore the demo" onPress={() => { setState({ mode: 'demo', demoScenario: 'demo', watch: null, onboarded: true }); router.replace('/'); }} />
          <Btn kind="secondary" label="Link my other device" onPress={() => router.push('/pair')} />
        </View>
      </Section>
    </Screen>
  );
}
