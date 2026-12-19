import { useState } from 'react';
import { Text, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { Redirect, useRouter } from 'expo-router';
import { STORE_BUILD_HIDES_UNFINISHED } from '../../src/lib/storeBuild';
import { FEE_SCHEDULE, formatFeeBps, getFeature, type FeatureId } from '@omega/domain';

const feeOf = (k: string) => FEE_SCHEDULE.find((f) => f.key === k)!.startingBps;
import { gType, radius, useTheme, space } from '../../src/theme';
import { AvailabilityTag, Badge, Btn, Card, Choice, Field, Glass, Icon, Note, Row, Screen, Section, SectionHeader, Stamp, T } from '../../src/ui';
import { FeatureTag } from '../../src/ui/review';
import { inspectReceiveCode, PRIVATE_SEND_VISIBILITY } from '../../src/lib/receiveCode';

// Shielded actions: a privacy-pool note spent straight into an action, in one transaction. Text and availability
// come from the @omega/domain registry; the line below each says what stays public.
const ACTIONS: { id: FeatureId; title: string; publicLine: string }[] = [
  { id: 'shielded-swaps', title: 'Shielded swap', publicLine: 'The swap itself, the tokens, amounts and time. A grouped version (many people, one swap) exists in tests only.' },
  { id: 'private-sends', title: 'Private send', publicLine: 'The amount and time. Pays someone using their receive code or a private address.' },
  { id: 'private-bridge-out', title: 'Private bridge out', publicLine: 'Who gets it on Ethereum, the amount and time. Collecting on Ethereum still takes about 6.4 days.' },
];

type Pool = 'omega' | 'omega-pq' | 'oxbow';
const POOLS: Record<Pool, { name: string; feature: FeatureId; line: string }> = {
  omega: { name: 'OMEGA Privacy Pool', feature: 'privacy-pools', line: 'A shared pool that makes it hard to tell which deposit is yours. Live on Robinhood Chain: use it on the website (app.omegavault.tech/privacy). This app can\'t put money in yet. (Technical: association-set pool in the 0xbow v1 style.)' },
  'omega-pq': { name: 'Quantum Privacy Pool (PQ authorization)', feature: 'quantum-privacy-pools', line: 'Same kind of pool, but taking money out also needs your phone key (ML-DSA). Only that signature is post-quantum; the privacy math itself is not quantum resistant.' },
  oxbow: { name: '0xbow Privacy Pools v2', feature: 'privacy-pools', line: 'An outside pool. Its code exists on Robinhood Chain, but 0xbow doesn\'t officially support this network yet, so we don\'t use it.' },
};

// What everyone can see vs what stays on the device or hidden.
const VISIBILITY: { field: string; deposit: 'public' | 'private' | 'hidden' | 'n/a'; withdraw: 'public' | 'private' | 'hidden' | 'n/a' }[] = [
  { field: 'The address you put money in from', deposit: 'public', withdraw: 'n/a' },
  { field: 'Asset and amount', deposit: 'public', withdraw: 'public' },
  { field: 'When it happens', deposit: 'public', withdraw: 'public' },
  { field: 'The address money goes out to', deposit: 'n/a', withdraw: 'public' },
  { field: 'Helper and fee (if used)', deposit: 'n/a', withdraw: 'public' },
  { field: 'Which deposit was yours', deposit: 'n/a', withdraw: 'hidden' },
  { field: 'Your secret note (and its spend code)', deposit: 'private', withdraw: 'private' },
  { field: 'Your internet address (IP), to the services the app talks to', deposit: 'public', withdraw: 'public' },
];

function Cell({ v }: { v: 'public' | 'private' | 'hidden' | 'n/a' }) {
  const { g } = useTheme();
  if (v === 'n/a') return <Text style={[gType('label'), { width: 84, textAlign: 'center', color: g.text3 }]}>—</Text>;
  const map = { public: { tone: 'neutral', word: 'Everyone' }, hidden: { tone: 'good', word: 'Nobody*' }, private: { tone: 'accent', word: 'Only you' } } as const;
  const m = map[v];
  return (
    <View style={{ width: 84, alignItems: 'center' }}>
      <Badge tone={m.tone} plain>{m.word}</Badge>
    </View>
  );
}

/** Top of the Privacy tab: what is live today (stealth) and what opens with the pools. */
function PrivacyHub() {
  const { g } = useTheme();
  const router = useRouter();
  return (
    <>
      <Card hero>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
          <View style={{ width: 48, height: 48, borderRadius: 16, backgroundColor: g.fill2, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="stealth" size={24} />
          </View>
          <View style={{ flex: 1, gap: 3 }}>
            <Text style={[gType('headline'), { color: g.text }]}>Stealth addresses</Text>
            <FeatureTag id="stealth-addresses" />
          </View>
        </View>
        <T role="bodySm" muted>Get paid at a fresh one-time address every time, so payments can't be linked to your account. The sender, token and amount stay public.</T>
        <View style={{ flexDirection: 'row', gap: space[2] }}>
          <Btn style={{ flex: 1 }} size="sm" label="Receive" icon="receive" onPress={() => router.push('/stealth')} />
          <Btn style={{ flex: 1 }} size="sm" kind="secondary" label="Send" icon="send" onPress={() => router.push('/move?kind=stealth')} />
        </View>
      </Card>
      <View style={{ flexDirection: 'row', gap: space[2] }}>
        {([['privacy-pools', 'Privacy pools', 'layers'], ['quantum-privacy-pools', 'Quantum pools', 'vault'], ['shielded-swaps', 'Shielded swap', 'swap']] as const).map(([id, title, icon]) => (
          <Glass key={id} level="weak" style={{ flex: 1, padding: space[3], gap: 6 }}>
            <Icon name={icon} size={20} color={g.text2} />
            <Text style={[gType('label'), { color: g.text, fontSize: 13 }]}>{title}</Text>
            <FeatureTag id={id} />
          </Glass>
        ))}
      </View>
    </>
  );
}

/**
 * The store build has no Privacy tab: privacy pools can't be used from the phone, so an old link here opens the
 * stealth addresses screen, which works (src/lib/storeBuild.ts).
 */
export default function Privacy() {
  if (STORE_BUILD_HIDES_UNFINISHED) return <Redirect href="/stealth" />;
  return <PrivacyPools />;
}

function PrivacyPools() {
  const { g } = useTheme();
  const p = useLocalSearchParams<{ step?: string }>();
  const [pool, setPool] = useState<Pool>('omega');
  type Step = 'choose' | 'visibility' | 'actions' | 'code' | 'notes';
  const [step, setStep] = useState<Step>((['visibility', 'actions', 'code', 'notes'] as const).find((k) => k === p.step) ?? 'choose');
  const router = useRouter();
  const [codeText, setCodeText] = useState('');
  const code = codeText.trim() ? inspectReceiveCode(codeText, { expectedChainId: 4663 }) : null;
  const info = POOLS[pool];

  return (
    <Screen title="Privacy" kicker="PRIVATE ADDRESSES · PRIVACY POOLS ON THE WEBSITE" back={false}>
      <PrivacyHub />
      <SectionHeader label="Privacy pools" right={<AvailabilityTag state={getFeature('privacy-pools').availability} compact />} />
      <Note tone="dotted" title="Use the website for pools">Privacy pools are live on Robinhood Chain at app.omegavault.tech/privacy. You can't put money in from this app yet, and a pool doesn't make your normal wallet private.</Note>
      <Choice label="Step" value={step} options={[{ key: 'choose', label: 'How it works' }, { key: 'visibility', label: 'Who sees what' }, { key: 'actions', label: 'Actions' }, { key: 'code', label: 'Get paid' }, { key: 'notes', label: 'My notes' }]} onChange={setStep} />

      {step === 'choose' ? (
        <Section label="HOW IT WORKS" n="01">
          <T role="bodySm">Think of a privacy pool as a big shared box. Lots of people put money in. Later you take yours out to a new address. Everyone can see money going in and coming out, but it is hard to tell which one was yours.</T>
          <T role="bodySm">1. Put money in from your normal wallet (this part is public). 2. Wait a while: the more people use the pool, the harder you are to spot. 3. Take it out to a new address.</T>
          <T role="micro" muted>
            CHOOSE A POOL
          </T>
          {(Object.keys(POOLS) as Pool[]).map((k) => (
            <View key={k} style={{ borderRadius: radius.md, backgroundColor: k === pool ? g.glassStrong : g.fill, boxShadow: k === pool ? `inset 0 0 0 1.5px ${g.text}` : undefined, padding: space[3], gap: 6 } as object}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <T role="label">{POOLS[k].name}</T>
                {k === pool ? <Badge tone="accent" icon="check" plain>Selected</Badge> : null}
              </View>
              <T role="bodySm">{POOLS[k].line}</T>
              <AvailabilityTag state={getFeature(POOLS[k].feature).availability} />
              {k !== pool ? <Btn kind="quiet" label="Select" onPress={() => setPool(k)} style={{ paddingHorizontal: 0, minHeight: 36 }} /> : null}
            </View>
          ))}
          <Row label="Coins" value="ETH first" mono={false} />
          <Row label="Network" value="Robinhood Chain, after launch" mono={false} />
          <Row label="Fee" value={`${formatFeeBps(feeOf('POOL_DEPOSIT'))} on deposits at launch (never above 1%). Nothing is charged today.`} mono={false} last />
          <Btn label="See who can see what" onPress={() => setStep('visibility')} />
        </Section>
      ) : null}

      {step === 'visibility' ? (
        <Section label={`WHO SEES WHAT · ${info.name.toUpperCase()}`} n="02">
          <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: space[2], paddingBottom: 4 }}>
            <T role="micro" muted style={{ width: 84, textAlign: 'center' }}>
              PUT IN
            </T>
            <T role="micro" muted style={{ width: 84, textAlign: 'center' }}>
              TAKE OUT
            </T>
          </View>
          {VISIBILITY.map((r) => (
            <View key={r.field} style={{ flexDirection: 'row', alignItems: 'center', gap: space[2], paddingVertical: 7, borderBottomWidth: 1, borderColor: g.hair }}>
              <T role="bodySm" style={{ flex: 1 }}>
                {r.field}
              </T>
              <Cell v={r.deposit} />
              <Cell v={r.withdraw} />
            </View>
          ))}
          <T role="bodySm" muted>
            * You only blend in with other people who put in the same coin and a similar amount. In a small pool, with an unusual amount, or if you take money out right after putting it in, people can still guess. Tip: use round amounts and wait. Privacy pools make links harder to see; they do not hide everything.
          </T>
          <Btn label="Put money in" disabled hint="Not open for real money yet (test version only)." />
        </Section>
      ) : null}

      {step === 'actions' ? (
        <Section label="PRIVATE ACTIONS" n="03">
          <T role="bodySm">Use money from the pool directly for a swap, payment or bridge, so your normal account never shows up. The pool hides which deposit paid. Everything else listed below is still public.</T>
          {ACTIONS.map((a) => (
            <View key={a.id} style={{ borderRadius: radius.md, backgroundColor: g.fill, padding: space[3], gap: 6 }}>
              <T role="label">{a.title}</T>
              <T role="bodySm">{getFeature(a.id).availabilityText}</T>
              <T role="bodySm" muted>
                Everyone can see: {a.publicLine}
              </T>
              <FeatureTag id={a.id} />
            </View>
          ))}
          <Note tone="dotted" title="Emergency exit">Money in the pool always has a way out you choose. Even if the pool never approves your deposit, you can take all of it out publicly. Using the emergency exit shows that money was yours.</Note>
          <Btn label="Start a private action" disabled hint="Privacy pools aren't live on any network yet." />
        </Section>
      ) : null}

      {step === 'code' ? (
        <Section label="GET PAID PRIVATELY" n="04" right={<FeatureTag id="private-sends" />}>
          <T role="bodySm">To get paid privately, share a receive code. It holds no secret and no address. Each code works for one payment only.</T>
          <Field label="PASTE SOMEONE'S RECEIVE CODE (omega-rc2:…)" placeholder="omega-rc2:4663:0x…" autoCapitalize="none" autoCorrect={false} value={codeText} onChangeText={setCodeText} />
          {code && !code.ok ? <Note tone="signal" title="Can't use this code">{code.reason}</Note> : null}
          {code && code.ok ? (
            <View style={{ gap: space[2] }}>
              {code.facts.map((f, i) => (
                <Row key={f.label} label={f.label} value={f.value} last={i === code.facts.length - 1} />
              ))}
              {code.warnings.map((w) => (
                <T key={w} role="bodySm" muted>
                  · {w}
                </T>
              ))}
              <Stamp tone="outline">{`CODE LOOKS GOOD · ${code.actionBytes}-BYTE PAYMENT DETAILS`}</Stamp>
            </View>
          ) : null}
          <T role="micro" muted>
            WHO SEES WHAT IN A PRIVATE PAYMENT
          </T>
          {PRIVATE_SEND_VISIBILITY.map((r) => (
            <View key={r.field} style={{ flexDirection: 'row', alignItems: 'center', gap: space[2], paddingVertical: 6, borderBottomWidth: 1, borderColor: g.hair }}>
              <T role="bodySm" style={{ flex: 1 }}>
                {r.field}
              </T>
              <Cell v={r.state} />
            </View>
          ))}
          <Btn label="Send privately" disabled hint="Privacy pools aren't live on any network yet." />
          <Btn kind="secondary" label="Create my receive code" disabled hint="Needs money in a live pool. Not available yet." />
          <Btn kind="quiet" label="Private addresses →" onPress={() => router.push('/stealth' as never)} />
        </Section>
      ) : null}

      {step === 'notes' ? (
        <Section label="YOUR SECRET NOTES ON THIS PHONE" n="05">
          <T role="bodySm">A note is like a secret receipt that lets you take your money out of the pool. Lose it and you lose the money. It never leaves this phone unless you export it yourself.</T>
          <Row label="Notes stored" value="0" />
          <Row label="Pools with notes" value="None" />
          <Row label="Last checked" value="Never (no live pool)" />
          <Row label="Backup" value="Not applicable" last />
          <Btn kind="secondary" label="Export notes" disabled hint="Off by default. We ask you to confirm separately before exporting secrets." />
        </Section>
      ) : null}
    </Screen>
  );
}
