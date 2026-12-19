import { useState } from 'react';
import { getFeature } from '@omega/domain';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useApp, completeMissionStep } from '../src/state/store';
import { readAllowances, ALLOWANCE_WINDOW_BLOCKS } from '../src/chain/reads';
import { setLastScan, getLastScan } from '../src/chain/allowanceCache';
import { demoState } from '../src/lib/demo';
import { useTheme, space } from '../src/theme';
import { AvailabilityTag, Btn, DemoStamp, Marker, Note, Row, Screen, Section, T } from '../src/ui';
import type { AllowanceScan } from '@omega/security';

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export default function Security() {
  const { c } = useTheme();
  const router = useRouter();
  const mode = useApp((s) => s.mode);
  const scenario = useApp((s) => s.demoScenario);
  const watched = useApp((s) => s.watch);
  const vault = useApp((s) => s.vault);
  const devices = useApp((s) => s.devices);
  const recovery = useApp((s) => s.recovery);
  const [scan, setScan] = useState<AllowanceScan | null>(getLastScan());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const demo = mode === 'demo' ? demoState(scenario) : null;
  const unlimited = scan?.entries.filter((e) => e.unlimited) ?? [];

  return (
    <Screen title="Security" kicker="PROBLEMS · PERMISSIONS · DEVICES · BACKUP">
      <Section label="PROBLEMS WE FOUND" n="01" right={demo ? <DemoStamp /> : undefined}>
        {demo?.risk ? (
          <Pressable accessibilityRole="button" onPress={() => router.push('/risk?id=f1')} style={{ flexDirection: 'row', gap: space[3], paddingVertical: space[2], alignItems: 'flex-start' }}>
            <Marker n={1} />
            <View style={{ flex: 1, gap: 4 }}>
              <T role="label">{demo.risk.title}</T>
              <T role="bodySm">{demo.risk.detail}</T>
              <T role="micro" muted>
                {demo.risk.basis === 'evidence' ? 'WE CHECKED THIS' : 'OUR BEST GUESS'} · TAP TO SEE MORE
              </T>
            </View>
          </Pressable>
        ) : unlimited.length ? (
          unlimited.map((e, i) => (
            <Pressable key={`${e.token}-${e.spender}`} accessibilityRole="button" onPress={() => router.push(`/risk?token=${e.token}&spender=${e.spender}` as never)} style={{ flexDirection: 'row', gap: space[3], paddingVertical: space[2] }}>
              <Marker n={i + 1} />
              <View style={{ flex: 1, gap: 2 }}>
                <T role="label">Can spend all of this token</T>
                <T role="data">
                  token {short(e.token)} · app {short(e.spender)}
                </T>
                <T role="micro" muted>
                  WE CHECKED THIS · TAP TO SEE MORE
                </T>
              </View>
            </Pressable>
          ))
        ) : (
          <Note tone="dotted">
            {scan ? 'We found no app that can spend all of a token. That doesn\'t prove you\'re safe: we only check recent history and known kinds of risk.' : 'Nothing found yet. Look up an address and scan it, or try the demo.'}
          </Note>
        )}
      </Section>

      <Section label="PERMISSION TO SPEND" n="02" right={<AvailabilityTag state={getFeature('allowance-review').availability} />}>
        {mode !== 'watch' || !watched ? (
          <Note tone="dotted">Look up an address to see which apps can spend its tokens. With your wallet on this phone you can take permissions away right here.</Note>
        ) : (
          <View style={{ gap: space[2] }}>
            <Btn
              kind="secondary"
              label={busy ? 'Checking…' : scan ? 'Check again' : 'Check permissions'}
              hint={`Looks at the last ${ALLOWANCE_WINDOW_BLOCKS.toLocaleString('en-US')} blocks for ${short(watched.address)} and finds which apps can spend its tokens.`}
              disabled={busy}
              onPress={async () => {
                setBusy(true);
                setErr(null);
                try {
                  const s = await readAllowances(watched.address as `0x${string}`);
                  setScan(s);
                  setLastScan(s);
                  completeMissionStep('review-approvals', 'scan', 'onchain_read');
                } catch (e) {
                  setErr(e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : String(e));
                } finally {
                  setBusy(false);
                }
              }}
            />
            {busy ? <ActivityIndicator color={c.ink} /> : null}
            {err ? <Note tone="signal" title="Check failed">{`${err}. We show nothing rather than a half answer.`}</Note> : null}
            {scan ? (
              <View>
                <T role="micro" muted>
                  BLOCKS {scan.scannedFrom.toString()}–{scan.scannedTo.toString()} · STATE @ {scan.stateBlock.toString()} · {scan.provider} · {scan.complete ? 'FULL CHECK' : 'PARTIAL CHECK'}
                </T>
                {scan.entries.length === 0 ? <Row label="Apps that can spend your tokens" value="None found" last /> : null}
                {scan.entries.map((e, i) => (
                  <Row key={`${e.token}-${e.spender}`} label={`Token ${short(e.token)}`} sub={`App ${short(e.spender)}`} value={e.unlimited ? 'ALL OF IT' : e.current.toString()} last={i === scan.entries.length - 1} accessory={<Btn kind="quiet" label="Review" onPress={() => router.push(`/risk?token=${e.token}&spender=${e.spender}` as never)} style={{ minHeight: 36, paddingVertical: 4, paddingHorizontal: 0 }} />} />
                ))}
                {scan.errors.length ? <Note tone="dotted">{`Partial result: ${scan.errors.length} part(s) couldn\'t load. Older permissions aren\'t included.`}</Note> : <T role="bodySm" muted>Permissions given before block {scan.scannedFrom.toString()} aren't included.</T>}
              </View>
            ) : null}
          </View>
        )}
      </Section>

      <Section label="DEVICES" n="03">
        <Row label="Keys on this phone" value={vault ? `${devices.length || 1} device key(s)` : 'No device key'} sub={vault ? 'Saved on this phone · no live vault to compare with yet' : undefined} />
        <Btn kind="secondary" label="Manage devices" onPress={() => router.push('/devices')} />
      </Section>

      <Section label="BACKUP" n="04">
        <Row label="Vault backup" value={vault?.backup === 'wallet' ? 'Your wallet’s 24 words' : vault?.backup === 'words' ? '24 backup words' : vault?.backup === 'kit' || recovery ? 'Recovery kit file' : 'Not set up'} mono={false} last />
        {vault?.address ? <Btn kind="secondary" label="Make new backup words" onPress={() => router.push('/vault/words')} /> : <Btn label="Set up your vault" onPress={() => router.push('/vault/create')} />}
        {recovery ? <Btn kind="quiet" label="Check an older recovery kit" onPress={() => router.push('/vault/recovery')} /> : null}
      </Section>

      <Section label="GOOD TO KNOW" n="05">
        <View style={{ flexDirection: 'row', gap: space[2], alignItems: 'flex-start' }}>
          <T role="bodySm" style={{ flex: 1 }}>
            Omega Wallet can't see inside other wallet apps or stop them. Each problem says “We checked this” or “Our best guess”. Finding nothing does not mean you are safe.
          </T>
        </View>
      </Section>
    </Screen>
  );
}
