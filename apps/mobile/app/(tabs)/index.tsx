import { useEffect, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, Text, View } from 'react-native';
import { Redirect, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { formatFixed } from '@omega/design/geometry';
import { getFeature, type FeatureId } from '@omega/domain';
import { phoneAvailability } from '../../src/lib/phoneAvailability';
import { APP_NAME } from '../../src/lib/storeBuild';
import { setDemo, setPrefs, useApp } from '../../src/state/store';
import { useCoreModel } from '../../src/core/model';
import { readPortfolio, readWatchedBalance, useChainHead, useLoad } from '../../src/chain/reads';
import { registryTokens } from '../../src/lib/anyToken';
import { demoState, type DemoScenario } from '../../src/lib/demo';
import { gType, radius, space, useTheme } from '../../src/theme';
import { AvailabilityTag, Badge, Btn, Card, DemoStamp, EmptyState, ErrorState, Glass, Icon, IconButton, ListItem, LoadingRows, Note, OmegaBlocks, PressScale, Pulse, Rise, SectionHeader, Shimmer, Stamp, T, TAB_BAR_CLEARANCE, TokenIcon, TokenLogoTag, type IconName } from '../../src/ui';
import { QuickStrip, Receipt } from '../../src/ui/print';
import { tap } from '../../src/platform/haptics';
import { claimReady, timeLeftText } from '../../src/lib/officialBridge';
import { useBridgeRecordRefresh } from '../../src/chain/officialBridgeLive';

const ROUTE: Record<string, string> = { send: '/move', receive: '/move?tab=receive', swap: '/swap', bridge: '/bridge', security: '/security' };
const fmt = (raw: bigint, dec = 18, dp = 4) => formatFixed(raw, dec, dp).text;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export default function Home() {
  const { g } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ scenario?: string; text?: string; proof?: string }>();
  const onboarded = useApp((s) => s.onboarded);
  const mode = useApp((s) => s.mode);
  const scenario = useApp((s) => s.demoScenario);
  const watched = useApp((s) => s.watch);
  const wallet = useApp((s) => s.wallet);
  const hasKey = useApp((s) => !!s.vault);
  const jobs = useApp((s) => s.jobs);
  const bridges = useApp((s) => s.bridges);
  useBridgeRecordRefresh();
  const [showProof, setShowProof] = useState(params.proof === '1');
  const [hidden, setHidden] = useState(false);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const s = params.scenario;
    if (s === 'demo' || s === 'pending' || s === 'final' || s === 'risk') setDemo(s as DemoScenario);
    if (params.text === '1') setPrefs({ textView: true });
  }, [params.scenario, params.text]);

  const watchKey = mode === 'watch' && watched ? watched.address : null;
  const [balance, reload] = useLoad(watchKey, () => readWatchedBalance(watched!.address as `0x${string}`));
  const [folio, reloadFolio] = useLoad(watchKey ? `folio-${watchKey}` : null, () => readPortfolio(watched!.address as `0x${string}`, registryTokens()));
  const head = useChainHead(true);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  const ownAcct = !!wallet && !!watched && wallet.accounts.some((a) => a.address.toLowerCase() === watched.address.toLowerCase());
  const model = useCoreModel({ mode, scenario, watched, balance, hasDeviceKey: hasKey, now, own: ownAcct });
  if (!onboarded && !params.scenario) return <Redirect href="/onboarding" />;

  const isDemo = mode === 'demo';
  const demo = isDemo ? demoState(scenario) : null;
  const ownAccount = wallet && watched ? wallet.accounts.find((a) => a.address.toLowerCase() === watched.address.toLowerCase()) : undefined;
  const go = (id: string) => {
    if (id === 'proof') return setShowProof((v) => !v);
    const r = ROUTE[id];
    if (r) router.push(r as never);
  };
  const refresh = () => {
    reload();
    reloadFolio();
  };

  // Hero numbers
  const total = isDemo && demo ? demo.vault.ethRaw + (scenario === 'demo' ? 0n : demo.wallet.ethRaw) : balance.status === 'ok' ? balance.data.raw : null;
  const heroLabel = isDemo ? 'Demo balance' : ownAccount ? 'Total balance' : mode === 'watch' ? 'Watched balance' : 'Balance';
  const heroValue = total === null ? (balance.status === 'loading' ? null : 'Unknown') : hidden ? '••••••' : fmt(total);
  const riskN = isDemo && scenario === 'risk' ? 1 : undefined;

  return (
    <View style={{ flex: 1, paddingTop: insets.top }}>
      <ScrollView refreshControl={mode === 'watch' ? <RefreshControl refreshing={balance.status === 'loading'} onRefresh={refresh} tintColor={g.text2} /> : undefined} contentContainerStyle={{ paddingBottom: TAB_BAR_CLEARANCE + insets.bottom, paddingHorizontal: space[4], gap: space[4] }}>
        {/* Top bar */}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3], paddingTop: space[2] }}>
          <OmegaBlocks size={26} assemble />
          <PressScale accessibilityRole="button" accessibilityLabel="Accounts" onPress={() => { tap(); router.push(mode === 'none' ? '/wallet/create' : '/wallet'); }} style={{ flex: 1 }} scaleTo={0.98}>
            <Glass level="strong" r={radius.pill} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 5, paddingRight: 12, paddingVertical: 5, alignSelf: 'flex-start' }}>
              <Avatar seed={watched?.address ?? (isDemo ? 'demo' : 'none')} />
              <View>
                <Text style={[gType('label'), { color: g.text, fontSize: 13 }]} numberOfLines={1}>
                  {isDemo ? 'Demo wallet' : ownAccount ? ownAccount.label : mode === 'watch' ? 'Watching' : 'No wallet yet'}
                </Text>
                <Text style={[gType('data'), { color: g.text2, fontSize: 11, lineHeight: 14 }]}>{watched ? short(watched.address) : isDemo ? 'made-up numbers' : 'tap to set up'}</Text>
              </View>
              <View style={{ transform: [{ rotate: '90deg' }] }}>
                <Icon name="chevron" size={13} color={g.text3} />
              </View>
            </Glass>
          </PressScale>
          <IconButton icon="scan" label="Scan a code" size={38} onPress={() => router.push('/pair/scan')} />
          <IconButton icon="settings" label="Settings" size={38} onPress={() => router.push('/settings')} />
        </View>

        <ChainChip head={head} />

        {/* Hero */}
        {mode === 'none' ? (
          <Rise>
            <Card hero style={{ alignItems: 'center', paddingVertical: space[8], gap: space[3] }}>
              <OmegaBlocks size={84} assemble />
              <Text style={[gType('display'), { color: g.text, textAlign: 'center', marginTop: space[2] }]}>Welcome to {APP_NAME}</Text>
              <Text style={[gType('callout'), { color: g.text2, textAlign: 'center', maxWidth: 300 }]}>A wallet that checks every transaction before you sign, on Robinhood Chain.</Text>
            </Card>
          </Rise>
        ) : (
        <Rise>
          <Card hero style={{ gap: space[4] }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
              <Text style={[gType('label'), { color: g.text2, fontSize: 13 }]}>{heroLabel}</Text>
              <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
                {isDemo ? <DemoStamp /> : null}
                <Pressable accessibilityRole="button" accessibilityLabel={hidden ? 'Show balance' : 'Hide balance'} hitSlop={10} onPress={() => { tap(); setHidden((v) => !v); }}>
                  <Icon name={hidden ? 'eyeOff' : 'eye'} size={18} color={g.text2} />
                </Pressable>
              </View>
            </View>
            <View accessible accessibilityLabel={`${heroLabel}: ${heroValue ?? 'loading'} ETH`}>
              {heroValue === null ? (
                <Shimmer width="62%" height={44} radius={12} />
              ) : (
                <Text style={[gType('hero'), { color: heroValue === 'Unknown' ? g.text3 : g.text, fontSize: 46, lineHeight: 52 }]} numberOfLines={1} adjustsFontSizeToFit>
                  {heroValue}
                  <Text style={[gType('headline'), { color: g.text2, fontSize: 20 }]}> ETH</Text>
                </Text>
              )}
              <Text style={[gType('label'), { color: g.text3, fontWeight: '500', marginTop: 4 }]}>{balance.status === 'ok' ? `Block #${balance.data.blockNumber.toLocaleString('en-US')} · ${Math.max(0, Math.round((now - balance.at) / 1000)) < 20 ? 'just now' : `${Math.round((now - balance.at) / 1000)} s ago`}` : balance.status === 'error' ? "Couldn't load. Nothing is shown as zero." : isDemo ? 'Demo data, not real money' : mode === 'watch' ? 'Reading Robinhood Chain…' : 'Connect a wallet to see balances'}</Text>
            </View>
            <View style={{ flexDirection: 'row', borderTopWidth: 1, borderColor: g.hair, paddingTop: space[3] }}>
              <Split icon="vault" title="Vault" caption={model.vaultRow.state === 'known' ? 'Protected' : phoneAvailability('pq-vault')} value={hidden && model.vaultRow.state === 'known' ? '••••' : `${model.vaultRow.value}${model.vaultRow.unit ? ` ${model.vaultRow.unit}` : ''}`} sub={model.pendingHatched ?? model.vaultRow.sub} pending={!!model.pendingHatched} onPress={() => router.push('/vault/protect')} />
              <View style={{ width: 1, backgroundColor: g.hair, marginHorizontal: space[3] }} />
              <Split icon="wallet" title="Wallet" caption="Not protected" value={hidden && model.walletRow.state === 'known' ? '••••' : `${model.walletRow.value}${model.walletRow.unit ? ` ${model.walletRow.unit}` : ''}`} sub={model.walletRow.state === 'known' ? 'Not protected' : model.walletRow.sub} onPress={() => router.push('/wallet')} />
            </View>
          </Card>
        </Rise>
        )}

        <Rise index={1}>
          <QuickStrip onAction={go} {...(riskN ? { riskId: 'security', riskNumber: riskN } : {})} />
        </Rise>

        {/* Set-up states */}
        {mode === 'none' ? (
          <Rise index={2}>
            <Card>
              <T role="heading">Set up your wallet</T>
              <T role="bodySm" muted>
                Create a new wallet on this phone, bring the one you have, or just look at an address. Your keys stay encrypted on this phone.
              </T>
              <View style={{ gap: space[2] }}>
                <Btn label="Create a new wallet" icon="plus" onPress={() => router.push('/wallet/create')} />
                <Btn kind="secondary" label="Import a recovery phrase" icon="download" onPress={() => router.push('/wallet/import')} />
                <View style={{ flexDirection: 'row', gap: space[2] }}>
                  <Btn style={{ flex: 1 }} kind="quiet" size="sm" label="Watch an address" onPress={() => router.push('/connect')} />
                  <Btn style={{ flex: 1 }} kind="quiet" size="sm" label="Try the demo" onPress={() => setDemo('demo')} />
                </View>
              </View>
            </Card>
          </Rise>
        ) : null}
        {wallet && !wallet.backedUp ? (
          <Rise index={2}>
            <Card tone="warn" onPress={() => router.push('/wallet/backup')} label="Back up your recovery phrase">
              <View style={{ flexDirection: 'row', gap: space[3], alignItems: 'center' }}>
                <Icon name="alert" size={22} color={g.warn} />
                <View style={{ flex: 1 }}>
                  <T role="label">Back up your recovery phrase</T>
                  <T role="bodySm" muted>If you lose this phone without it, the money is gone. It takes two minutes.</T>
                </View>
                <Icon name="chevron" size={16} color={g.text3} />
              </View>
            </Card>
          </Rise>
        ) : null}

        {/* Official bridge: a move to Ethereum that is ready to collect, or still in its waiting period */}
        <OfficialBridgeCard bridges={bridges} now={now} onOpen={() => router.push('/bridge')} />

        {/* Now */}
        {mode !== 'none' ? (
          <Rise index={2}>
            <Card>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2] }} accessibilityLiveRegion="polite">
                <Stamp tone={model.nowWord === '①' ? 'signal' : model.nowWord === 'CONFIRMED' ? 'good' : model.nowWord === 'OUT OF DATE' ? 'dotted' : model.nowWord === 'DEMO' ? 'inverse' : 'outline'}>{model.nowWord === '①' ? 'NEEDS A LOOK' : model.nowWord}</Stamp>
                <View style={{ flex: 1 }} />
                <Pressable accessibilityRole="button" onPress={() => setShowProof((v) => !v)} hitSlop={10}>
                  <Text style={[gType('label'), { color: g.text2 }]}>{showProof ? 'Hide details' : 'Details'}</Text>
                </Pressable>
              </View>
              <T role="bodySm">{model.nowText}</T>
              <Btn label={model.primary.label} hint={model.primary.hint} kind={model.primary.tone === 'secondary' ? 'secondary' : model.primary.tone} onPress={() => router.push(model.primary.route as never)} />
            </Card>
          </Rise>
        ) : null}
        {showProof ? <Receipt title="Details" state={model.pendingHatched ? 'pending' : scenario === 'final' && isDemo ? 'final' : 'unknown'} rows={model.proof} demo={isDemo} footer={model.freshness ?? (isDemo ? 'Demo · made-up numbers' : undefined)} /> : null}

        {/* Assets */}
        {mode !== 'none' ? (
          <Rise index={3} style={{ gap: space[2] }}>
            <SectionHeader label="Assets" {...(mode === 'watch' ? { action: 'Refresh', onAction: refresh } : {})} />
            {isDemo && demo ? (
              <Card style={{ paddingVertical: space[1] }}>
                <Asset symbol="ETH" address="native" name="Ether · demo" value={hidden ? '••••' : fmt(demo.wallet.ethRaw + demo.vault.ethRaw)} />
                <Asset symbol="USDC" name="USD Coin · demo" value={hidden ? '••••' : fmt(demo.wallet.usdcRaw + demo.vault.usdcRaw, 6, 2)} last />
              </Card>
            ) : folio.status === 'ok' ? (
              <Card style={{ paddingVertical: space[1] }}>
                {folio.data.holdings.map((h, i) => (
                  <Asset key={h.address} symbol={h.symbol} address={h.address} name={h.name} value={hidden ? '••••' : fmt(h.raw, h.decimals, h.decimals === 6 ? 2 : 4)} last={i === folio.data.holdings.length - 1} onPress={() => router.push(h.symbol === 'ETH' ? '/move' : '/swap')} />
                ))}
                <Text style={[gType('label'), { color: g.text3, fontWeight: '400', paddingBottom: space[2] }]}>Read at block #{folio.data.block.toString()} · {folio.data.provider}</Text>
              </Card>
            ) : folio.status === 'error' ? (
              <ErrorState body={folio.error} onRetry={reloadFolio} />
            ) : (
              <LoadingRows rows={3} />
            )}
          </Rise>
        ) : null}

        {/* Everything else */}
        <Rise index={4} style={{ gap: space[2] }}>
          <SectionHeader label="Explore" action="All" onAction={() => router.push('/more')} />
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space[3] }}>
            <Tile icon="privacy" title="Privacy" feature="privacy-pools" onPress={() => router.push('/privacy')} />
            <Tile icon="vault" title="Quantum vault" feature="pq-vault" onPress={() => router.push('/vault/create')} />
            <Tile icon="lock" title="HoodLock" feature="hoodlock-actions" onPress={() => router.push('/hoodlock')} />
            <Tile icon="shield" title="Security" feature="allowance-review" onPress={() => router.push('/security')} dot={!!riskN} />
          </View>
        </Rise>

        {/* Recent activity */}
        <Rise index={5} style={{ gap: space[2] }}>
          <SectionHeader label="Recent activity" action={jobs.length ? 'See all' : undefined} onAction={() => router.push('/activity')} />
          {jobs.length ? (
            <Card style={{ paddingVertical: space[1] }}>
              {jobs.slice(0, 3).map((j, i) => (
                <ListItem key={j.id} icon={j.kind.includes('swap') ? 'swap' : j.kind.includes('bridge') ? 'bridge' : j.kind.includes('hoodlock') ? 'lock' : 'send'} title={j.kind.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())} subtitle={`${j.state.replace(/_/g, ' ')} · ${new Date(j.updatedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`} last={i === Math.min(3, jobs.length) - 1} onPress={() => router.push(`/activity?job=${j.id}` as never)} />
              ))}
            </Card>
          ) : (
            <EmptyState icon="activity" title="Nothing yet" body="Sends, swaps and approvals you make on this phone show up here, with live status." />
          )}
        </Rise>
        {isDemo ? <Note tone="dotted">Demo mode uses made-up numbers and never touches real money. Leave it in Settings.</Note> : null}
      </ScrollView>
    </View>
  );
}

function OfficialBridgeCard({ bridges, now, onOpen }: { bridges: ReturnType<typeof claimReady>; now: number; onOpen: () => void }) {
  const { g } = useTheme();
  const ready = claimReady(bridges);
  const waiting = bridges.filter((b) => b.direction === 'withdraw' && (b.state === 'pending' || b.state === 'challenge'));
  if (!ready.length && !waiting.length) return null;
  const next = waiting.reduce<(typeof waiting)[number] | null>((a, b) => (!a || (b.readyAt ?? Infinity) < (a.readyAt ?? Infinity) ? b : a), null);
  return (
    <Rise index={2}>
      <Card tone={ready.length ? 'good' : 'info'} onPress={onOpen} label={ready.length ? 'Claim is ready: collect on Ethereum' : 'Official bridge: waiting period'}>
        <View style={{ flexDirection: 'row', gap: space[3], alignItems: 'center' }}>
          <Icon name="bridge" size={22} color={ready.length ? g.good : g.info} />
          <View style={{ flex: 1 }}>
            <T role="label">{ready.length ? `Claim is ready: collect ${ready.length === 1 ? 'your ETH' : `${ready.length} transfers`} on Ethereum` : 'Moving to Ethereum: safety waiting period'}</T>
            <T role="bodySm" muted>{ready.length ? 'The waiting period is over. Open Bridge and approve the collection on Ethereum.' : next ? `Ready to collect: ${timeLeftText(next, now)}.` : ''}</T>
          </View>
          <Icon name="chevron" size={16} color={g.text3} />
        </View>
      </Card>
    </Rise>
  );
}

function ChainChip({ head }: { head: { block: bigint | null; at: number | null; error: string | null } }) {
  const { g } = useTheme();
  const bad = !!head.error && !head.block;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: -space[1] }} accessibilityLabel={bad ? 'Network unreachable' : `Robinhood Chain, block ${head.block?.toString() ?? 'loading'}`}>
      <Pulse color={bad ? g.bad : head.block ? g.good : g.text3} size={6} active={!!head.block && !head.error} />
      <Text style={[gType('label'), { color: g.text2, fontWeight: '500' }]}>Robinhood Chain</Text>
      <Text style={[gType('data'), { color: g.text3, fontSize: 11.5 }]}>{bad ? 'unreachable' : head.block ? `#${head.block.toLocaleString('en-US')}` : 'connecting…'}</Text>
      {head.block && !head.error ? <Text style={[gType('label'), { color: g.good, fontSize: 11 }]}>LIVE</Text> : null}
    </View>
  );
}

function Avatar({ seed }: { seed: string }) {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return <View style={{ width: 30, height: 30, borderRadius: 15, backgroundColor: `hsl(${h}, 55%, 62%)`, boxShadow: `inset 0 0 0 2px rgba(255,255,255,0.6), inset -6px -8px 12px hsla(${(h + 60) % 360}, 70%, 45%, 0.55)` } as object} />;
}

function Split({ icon, title, caption, value, sub, pending, onPress }: { icon: IconName; title: string; caption: string; value: string; sub?: string; pending?: boolean; onPress: () => void }) {
  const { g } = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${title}, ${caption}: ${value}`} onPress={() => { tap(); onPress(); }} style={({ pressed }) => ({ flex: 1, gap: 3, opacity: pressed ? 0.6 : 1 })}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
        <Icon name={icon} size={14} color={g.text2} />
        <Text style={[gType('label'), { color: g.text2 }]}>{title}</Text>
      </View>
      <Text style={[gType('headline'), { color: g.text, fontSize: 17 }]} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
      <Text style={[gType('label'), { color: pending ? g.info : g.text3, fontWeight: '500', fontSize: 11.5 }]} numberOfLines={1}>
        {sub ?? caption}
      </Text>
    </Pressable>
  );
}

/** Balance row. `address` picks the logo (by address only); demo rows without a real token get a letter. */
function Asset({ symbol, address, name, value, last, onPress }: { symbol: string; address?: string; name: string; value: string; last?: boolean; onPress?: () => void }) {
  const { g } = useTheme();
  return (
    <Pressable disabled={!onPress} onPress={onPress} accessibilityRole={onPress ? 'button' : undefined} accessibilityLabel={`${name}: ${value} ${symbol}`} style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: space[3], paddingVertical: 11, borderBottomWidth: last ? 0 : 1, borderColor: g.hair, opacity: pressed ? 0.6 : 1 })}>
      <TokenIcon symbol={symbol} name={name} address={address ?? null} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[gType('headline'), { color: g.text, fontSize: 15.5 }]}>{symbol}</Text>
        <Text style={[gType('label'), { color: g.text2, fontWeight: '400' }]}>{name}</Text>
        {address ? <TokenLogoTag symbol={symbol} name={name} address={address} /> : null}
      </View>
      <Text style={[gType('headline'), { color: g.text, fontSize: 15.5 }]}>{value}</Text>
    </Pressable>
  );
}

function Tile({ icon, title, feature, onPress, dot }: { icon: IconName; title: string; feature: FeatureId; onPress: () => void; dot?: boolean }) {
  const { g } = useTheme();
  const avail = phoneAvailability(feature);
  return (
    <PressScale accessibilityRole="button" accessibilityLabel={`${title}. ${avail}`} onPress={() => { tap(); onPress(); }} style={{ width: '47.8%' }}>
      <Glass style={{ padding: space[4], gap: space[3], minHeight: 112 }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
          <View style={{ width: 38, height: 38, borderRadius: 12, backgroundColor: g.fill2, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name={icon} size={20} />
          </View>
          {dot ? <Badge tone="warn">1</Badge> : null}
        </View>
        <View style={{ gap: 5 }}>
          <Text style={[gType('headline'), { color: g.text, fontSize: 15 }]}>{title}</Text>
          <AvailabilityTag state={avail} compact />
        </View>
      </Glass>
    </PressScale>
  );
}
