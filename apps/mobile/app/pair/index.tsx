import { useRouter } from 'expo-router';
import { getFeature } from '@omega/domain';
import { AvailabilityTag, Btn, Note, Screen, Section, T } from '../../src/ui';

export default function PairIndex() {
  const router = useRouter();
  return (
    <Screen title="Link a device" kicker="SCAN A CODE · MATCH 6 DIGITS" right={<AvailabilityTag state={getFeature('device-authorization').availability} />}>
      <T role="body">Each device makes its own key. Linking lets a device you already use approve the new one. No key or secret is ever inside the code.</T>
      <Section label="THIS IS MY NEW DEVICE" n="01">
        <Btn label="Scan code from my other device" hint="Show the code on the Omega website or your other device. It approves this phone; this phone sends nothing." onPress={() => router.push('/pair/scan')} />
      </Section>
      <Section label="THIS DEVICE IS ALREADY SET UP" n="02">
        <Btn kind="secondary" label="Show a linking code" hint="For a phone linked to your vault: the new device scans it and this phone approves it. Otherwise try the demo." onPress={() => router.push('/pair/show')} />
      </Section>
      <Note tone="dotted">If anyone asks you to scan or show a code for them, stop. Only link devices you are holding yourself, right now.</Note>
    </Screen>
  );
}
