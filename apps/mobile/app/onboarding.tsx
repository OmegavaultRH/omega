import { useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { setDemo, setState } from '../src/state/store';
import { gType, space, useTheme } from '../src/theme';
import { Badge, Btn, Card, Icon, OmegaBlocks, Rise, type IconName } from '../src/ui';
import { LegalFooter } from '../src/ui/legal';
import { APP_NAME } from '../src/lib/storeBuild';

const CAN: { icon: IconName; text: string }[] = [
  { icon: 'wallet', text: 'Keep your wallet on this phone. Keys are encrypted here and never leave it.' },
  { icon: 'shield', text: 'Test every transaction before you sign and show you exactly what changes, with the fee.' },
  { icon: 'alert', text: 'Warn you before you send to a fake address that looks like one of your contacts.' },
  { icon: 'stealth', text: 'Pay and get paid through fresh one-time addresses, so payments are harder to link to you.' },
  { icon: 'vault', text: 'Create a quantum vault on this phone, backed up by 24 words, or link this phone to the vault you have.' },
];
const CANNOT: { icon: IconName; text: string }[] = [
  { icon: 'key', text: 'Get your keys back for you. Without your recovery phrase, nobody can help, not even Omega.' },
  { icon: 'layers', text: 'Make the blockchain, bridges or tokens safe from future quantum computers. That is outside our control.' },
];

/** Three short steps: the promise, the honest limits, how to start. The Ω assembles block by block. */
export default function Onboarding() {
  const { g } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [step, setStep] = useState<0 | 1 | 2>(0);

  const finish = (route: string, demo = false) => {
    setState({ onboarded: true });
    if (demo) setDemo('demo');
    router.replace(route as never);
  };

  return (
    <View style={{ flex: 1, paddingTop: insets.top, paddingBottom: insets.bottom }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: space[5], paddingVertical: space[3] }}>
        <View style={{ flexDirection: 'row', gap: 6 }} accessibilityLabel={`Step ${step + 1} of 3`}>
          {[0, 1, 2].map((i) => (
            <View key={i} style={{ width: i === step ? 22 : 7, height: 7, borderRadius: 4, backgroundColor: i <= step ? g.text : g.fill2 }} />
          ))}
        </View>
        {step < 2 ? (
          <Pressable accessibilityRole="button" onPress={() => setStep(2)} hitSlop={12}>
            <Text style={[gType('label'), { color: g.text2, fontSize: 14 }]}>Skip</Text>
          </Pressable>
        ) : null}
      </View>
      <ScrollView contentContainerStyle={{ paddingHorizontal: space[5], gap: space[4], paddingBottom: space[6], flexGrow: 1 }}>
        {step === 0 ? (
          <View style={{ flex: 1, gap: space[5], justifyContent: 'center' }}>
            <View style={{ alignItems: 'center', marginTop: space[6], marginBottom: space[2] }}>
              <OmegaBlocks size={132} assemble />
            </View>
            <Rise delay={500}>
              <Text style={[gType('hero'), { color: g.text, textAlign: 'center' }]} accessibilityRole="header">
                Your money,{'\n'}checked first.
              </Text>
            </Rise>
            <Rise delay={650}>
              <Text style={[gType('body'), { color: g.text2, textAlign: 'center', fontSize: 16.5, lineHeight: 24 }]}>{APP_NAME} tests every transaction before you sign, and only calls something done once the chain confirms it.</Text>
            </Rise>
            <Rise delay={800} style={{ flexDirection: 'row', gap: space[2], flexWrap: 'wrap', justifyContent: 'center' }}>
              <Badge tone="good" plain>Confirmed</Badge>
              <Badge tone="info" plain pulse>Waiting</Badge>
              <Badge tone="unknown" plain>Unknown</Badge>
              <Badge tone="warn" plain>Needs a look</Badge>
            </Rise>
            <Text style={[gType('label'), { color: g.text3, textAlign: 'center', fontWeight: '500' }]}>Start with small amounts while you get to know the app.</Text>
            <Btn label="Continue" size="lg" onPress={() => setStep(1)} />
          </View>
        ) : null}

        {step === 1 ? (
          <View style={{ gap: space[4] }}>
            <Text style={[gType('title'), { color: g.text }]} accessibilityRole="header">
              What {APP_NAME} can and can't do
            </Text>
            <Card>
              <Text style={[gType('headline'), { color: g.good }]}>It can</Text>
              {CAN.map((s, i) => (
                <Rise key={i} index={i} style={{ flexDirection: 'row', gap: space[3], alignItems: 'flex-start' }}>
                  <View style={{ width: 32, height: 32, borderRadius: 10, backgroundColor: g.goodBg, alignItems: 'center', justifyContent: 'center' }}>
                    <Icon name={s.icon} size={17} color={g.good} />
                  </View>
                  <Text style={[gType('callout'), { color: g.text, flex: 1 }]}>{s.text}</Text>
                </Rise>
              ))}
            </Card>
            <Card>
              <Text style={[gType('headline'), { color: g.text2 }]}>It can't</Text>
              {CANNOT.map((s, i) => (
                <Rise key={i} index={i + 4} style={{ flexDirection: 'row', gap: space[3], alignItems: 'flex-start' }}>
                  <View style={{ width: 32, height: 32, borderRadius: 10, backgroundColor: g.fill2, alignItems: 'center', justifyContent: 'center' }}>
                    <Icon name={s.icon} size={17} color={g.text2} />
                  </View>
                  <Text style={[gType('callout'), { color: g.text2, flex: 1 }]}>{s.text}</Text>
                </Rise>
              ))}
            </Card>
            <Btn label="Continue" size="lg" onPress={() => setStep(2)} />
          </View>
        ) : null}

        {step === 2 ? (
          <View style={{ gap: space[3] }}>
            <Text style={[gType('title'), { color: g.text }]} accessibilityRole="header">
              How do you want to start?
            </Text>
            <Text style={[gType('callout'), { color: g.text2 }]}>Nothing happens until you pick one. Your recovery phrase is only ever typed into this phone, never sent anywhere.</Text>
            <Btn label="Create a new wallet" hint="A fresh wallet on this phone with a 24-word backup." icon="plus" onPress={() => finish('/wallet/create')} />
            <Btn kind="secondary" label="Import a wallet" hint="Use your existing recovery phrase or private key." onPress={() => finish('/wallet/import')} />
            <Btn kind="secondary" label="Watch an address" hint="See any address's balance and permissions. View only." onPress={() => finish('/connect')} />
            <Btn kind="secondary" label="Explore the demo" hint="Made-up numbers, marked DEMO everywhere." onPress={() => finish('/', true)} />
            <Btn kind="quiet" label="Link my other device" onPress={() => finish('/pair')} />
          </View>
        ) : null}
        <LegalFooter />
      </ScrollView>
    </View>
  );
}
