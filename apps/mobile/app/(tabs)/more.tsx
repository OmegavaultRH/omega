import { Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { type FeatureId } from '@omega/domain';
import { phoneAvailability } from '../../src/lib/phoneAvailability';
import { useApp } from '../../src/state/store';
import { MORE_GROUPS } from '../../src/lib/nav';
import { gType, space, useTheme } from '../../src/theme';
import { AvailabilityTag, Card, Glass, Icon, ListItem, OmegaBlocks, PressScale, Rise, Screen, SectionHeader, type IconName } from '../../src/ui';
import { tap } from '../../src/platform/haptics';

/** Everything the app does, one tap away. Availability always comes from @omega/domain. */
export default function More() {
  const { g } = useTheme();
  const router = useRouter();
  const wallet = useApp((s) => s.wallet);
  const watched = useApp((s) => s.watch);
  const mode = useApp((s) => s.mode);
  const own = wallet && watched ? wallet.accounts.find((a) => a.address === watched.address) : undefined;
  const big: { icon: IconName; title: string; route: string }[] = [
    { icon: 'bridge', title: 'Bridge', route: '/bridge' },
    { icon: 'lock', title: 'HoodLock', route: '/hoodlock' },
    { icon: 'shield', title: 'Security', route: '/security' },
    { icon: 'activity', title: 'Activity', route: '/activity' },
  ];
  return (
    <Screen title="More" kicker="EVERYTHING YOU CAN DO" back={false}>
      <Rise>
        <Card hero onPress={() => router.push(wallet ? '/wallet' : '/wallet/create')} label="Wallet">
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
            <View style={{ width: 52, height: 52, borderRadius: 18, backgroundColor: g.fill2, alignItems: 'center', justifyContent: 'center' }}>
              <OmegaBlocks size={24} />
            </View>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={[gType('headline'), { color: g.text }]}>{own ? own.label : wallet ? 'Your wallet' : mode === 'demo' ? 'Demo wallet' : 'Set up a wallet'}</Text>
              <Text style={[watched ? gType('data') : gType('callout'), { color: g.text2, fontSize: watched ? 12 : 13 }]}>{watched ? `${watched.address.slice(0, 10)}…${watched.address.slice(-6)}` : 'Create or import. Keys stay on this phone.'}</Text>
            </View>
            <Icon name="chevron" size={16} color={g.text3} />
          </View>
        </Card>
      </Rise>
      <Rise index={1}>
        <View style={{ flexDirection: 'row', gap: space[2] }}>
          {big.map((b) => (
            <PressScale key={b.route} accessibilityRole="button" accessibilityLabel={b.title} onPress={() => { tap(); router.push(b.route as never); }} style={{ flex: 1 }}>
              <Glass level="strong" style={{ alignItems: 'center', paddingVertical: space[3], gap: 6 }}>
                <Icon name={b.icon} size={22} />
                <Text style={[gType('label'), { color: g.text, fontSize: 12 }]}>{b.title}</Text>
              </Glass>
            </PressScale>
          ))}
        </View>
      </Rise>
      {MORE_GROUPS.map((grp, gi) => (
        <Rise key={grp.label} index={gi + 2} style={{ gap: space[2] }}>
          <SectionHeader label={grp.label} />
          <Card style={{ paddingVertical: space[1] }}>
            {grp.items.map((e, i) => {
              const f = e.feature ? { availability: phoneAvailability(e.feature as FeatureId) } : undefined;
              return <ListItem key={e.route} icon={e.icon as IconName} title={e.title} subtitle={e.line} below={f ? <AvailabilityTag state={f.availability} compact /> : undefined} onPress={() => router.push(e.route as never)} last={i === grp.items.length - 1} />;
            })}
          </Card>
        </Rise>
      ))}
    </Screen>
  );
}
