import { useMemo, useState } from 'react';
import { View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { buildRevokeTx } from '@omega/security';
import { HandOff, stepFrom } from '../src/ui/review';
import { explorerAddressUrl } from '@omega/chain';
import { useApp } from '../src/state/store';
import { getLastScan } from '../src/chain/allowanceCache';
import { useTheme, space } from '../src/theme';
import { AddressBlock, AvailabilityTag, Btn, DemoStamp, Marker, Note, Row, Screen, Section, T } from '../src/ui';
import { Receipt } from '../src/ui/print';
import { DEMO_ADDR } from '../src/lib/demoAddresses';

// Synthetic addresses for the DEMO risk scenario only.
const DEMO_TOKEN = DEMO_ADDR.token;
const DEMO_SPENDER = DEMO_ADDR.spender;

export default function RiskReview() {
  const { c } = useTheme();
  const router = useRouter();
  const p = useLocalSearchParams<{ id?: string; token?: string; spender?: string }>();
  const mode = useApp((s) => s.mode);
  const watched = useApp((s) => s.watch);
  const owner = mode === 'watch' && watched ? (watched.address as `0x${string}`) : null;
  const [built, setBuilt] = useState(false);
  const isDemo = p.id === 'f1' && mode === 'demo';

  const entry = useMemo(() => {
    if (isDemo) return { token: DEMO_TOKEN as `0x${string}`, spender: DEMO_SPENDER as `0x${string}`, kind: 'erc20' as const, unlimited: true, current: (1n << 256n) - 1n, lastBlock: 'demo' };
    const e = getLastScan()?.entries.find((x) => x.token.toLowerCase() === p.token?.toLowerCase() && x.spender.toLowerCase() === p.spender?.toLowerCase());
    return e ? { token: e.token, spender: e.spender, kind: e.kind, unlimited: e.unlimited, current: e.current, lastBlock: e.lastApproval.block.toString() } : null;
  }, [isDemo, p.token, p.spender]);

  const revoke = entry ? buildRevokeTx(4663, entry) : null;

  if (!entry) {
    return (
      <Screen title="Problem" kicker="SECURITY">
        <Note tone="dotted" title="We lost track of this">Please run the permission check again from Security.</Note>
        <Btn label="Back to Security" onPress={() => router.replace('/security')} />
      </Screen>
    );
  }

  return (
    <Screen title="Problem ①" kicker="PERMISSION TO SPEND" right={isDemo ? <DemoStamp /> : undefined}>
      <View style={{ backgroundColor: c.signal, borderRadius: 20, padding: space[4], gap: space[2] }}>
        <View style={{ flexDirection: 'row', gap: space[3], alignItems: 'center' }}>
          <View style={{ width: 28, height: 28, borderRadius: 14, borderWidth: 2, borderColor: c.onSignal, alignItems: 'center', justifyContent: 'center' }}>
            <T role="label" color={c.onSignal}>
              1
            </T>
          </View>
          <T role="heading" color={c.onSignal} style={{ flex: 1 }}>
            {entry.unlimited ? 'This app can spend all of this token' : 'This app can spend some of this token'}
          </T>
        </View>
        <T role="body" color={c.onSignal}>
          {entry.unlimited ? 'It can take every bit of this token from the wallet, now or later, without asking again. That\'s risky if you don\'t use this app any more.' : 'It can take up to the amount you allowed from the wallet, without asking again.'}
        </T>
      </View>

      <Section label="WHAT WE FOUND" n="01">
        <Row label="How we know" value={isDemo ? 'Demo (made up)' : 'We checked this on the blockchain'} />
        <Row label="Network" value="Robinhood Chain · 4663" />
        <Row label="Amount it can spend" sub="Technical name: allowance" value={entry.unlimited ? 'All of it (2²⁵⁶−1)' : entry.current.toString()} />
        <Row label="Permission given at block" value={entry.lastBlock} last />
        <AddressBlock label={isDemo ? 'TOKEN · DEMO ADDRESS' : 'TOKEN'} address={entry.token} />
        <AddressBlock label={isDemo ? 'APP THAT CAN SPEND · DEMO ADDRESS' : 'APP THAT CAN SPEND'} address={entry.spender} />
        {!isDemo ? (
          <T role="micro" muted selectable keepCase>
            {explorerAddressUrl(4663, entry.spender) ?? ''}
          </T>
        ) : null}
      </Section>

      <Section label="WHAT YOU CAN DO" n="02">
        <T role="bodySm">If you don't use this app any more, take its permission away. Your wallet signs a normal transaction to do it.</T>
        {!built ? (
          <Btn kind="signal" label="Take permission away" hint="Prepares the transaction for you. Nothing is signed or sent yet." onPress={() => setBuilt(true)} />
        ) : revoke ? (
          <Receipt
            title="Take permission away"
            state="draft"
            demo={isDemo}
            rows={[
              { label: 'Call', value: entry.kind === 'operator' ? 'setApprovalForAll(operator, false)' : 'approve(spender, 0)', strong: true },
              { label: 'To (token)', value: `${revoke.to.slice(0, 8)}…${revoke.to.slice(-6)}` },
              { label: 'Value', value: '0 ETH' },
              { label: 'Chain', value: 'Robinhood Chain · 4663' },
              { label: 'Data (calldata)', value: `${revoke.data.slice(0, 10)} … ${revoke.data.length / 2 - 1} bytes` },
            ]}
            footer={entry.kind === 'operator' ? 'REMOVES THIS APP’S PERMISSION' : 'SETS WHAT THIS APP CAN SPEND TO 0'}
          >
            <T role="data" muted selectable>
              {revoke.data}
            </T>
          </Receipt>
        ) : null}
        {built ? (
          <View style={{ gap: space[2] }}>
            {isDemo ? <Note tone="dotted">Demo: nothing can be sent. With your wallet on this phone, this step signs the same transaction.</Note> : null}
            <HandOff
              ready={!isDemo}
              why={isDemo ? 'DEMO · NOTHING CAN BE SENT' : undefined}
              signLabel="Remove permission"
              steps={!isDemo && owner && revoke ? [stepFrom('Remove permission', 'revoke', owner, { chainId: 4663, to: revoke.to, data: revoke.data as `0x${string}`, value: 0n }, { chainId: 4663, assetId: `4663:${entry.token.toLowerCase()}`, amountRaw: '0', recipient: entry.spender.toLowerCase() })] : undefined}
              omegaFee="None (security actions have no Omega fee)"
            />
          </View>
        ) : null}
      </Section>

      <Section label="GOOD TO KNOW" n="03">
        <View style={{ flexDirection: 'row', gap: space[2] }}>
          <T role="bodySm" style={{ flex: 1 }}>
            Taking permission away only stops this app from now on. It can't undo anything it already took, and other risks may still exist.
          </T>
        </View>
        <View style={{ flexDirection: 'row', gap: space[2], alignItems: 'center' }}>
          <Marker n={1} size={18} />
          <T role="micro" muted>
            YOU'LL SEE THIS NUMBER ON THE HOME SCREEN AND IN SECURITY
          </T>
        </View>
      </Section>
    </Screen>
  );
}
