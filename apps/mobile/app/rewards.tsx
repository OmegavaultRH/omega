import { useState } from 'react';
import { Linking, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import { formatFixed } from '@omega/design/geometry';
import { HOODLOCK_DEPLOYMENTS, explorerAddressUrl } from '@omega/chain';
import { getFeature, OMEGA_TOKEN_TEXT, omegaToken, ponsTokenUrl } from '@omega/domain';
import { webSwapUrl } from '../src/lib/anyToken';
import { APP_NAME, STORE_BUILD_HIDES_TOKEN_PROMOTION } from '../src/lib/storeBuild';
import { setState, useApp } from '../src/state/store';
import { readLocks, readTransparencySummary, useLoad, API_BASE } from '../src/chain/reads';
import { useTheme, space } from '../src/theme';
import { AddressBlock, AvailabilityTag, Btn, Note, Row, Screen, Section, Stamp, T } from '../src/ui';

/** The founder's fixed split of Omega product fees (HANDOFF §0). Applies only once fees are charged. */
const SPLIT_LINE = 'OMEGA FEES, ONCE CHARGED: 40% BUYS AND BURNS HOODLOCK $LOCK · 50% TO PEOPLE WHO LOCK $OMEGA ON HOODLOCK (WEEKLY) · 10% TEAM';

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export default function Rewards() {
  const { c } = useTheme();
  const router = useRouter();
  const mode = useApp((s) => s.mode);
  const watched = useApp((s) => s.watch);
  const [locks, reloadLocks] = useLoad(mode === 'watch' && watched ? `locks-${watched.address}` : null, () => readLocks(watched!.address as `0x${string}`));
  const [api, reloadApi] = useLoad(STORE_BUILD_HIDES_TOKEN_PROMOTION ? null : 'api', () => readTransparencySummary());
  const omega = omegaToken(4663);
  const [copied, setCopied] = useState(false);
  const now = BigInt(Math.floor(Date.now() / 1000));

  return (
    <Screen {...(STORE_BUILD_HIDES_TOKEN_PROMOTION ? { title: 'Your HoodLock locks', kicker: 'LOCKS HELD BY THE ADDRESS YOU LOOK AT' } : { title: 'Rewards & proof', kicker: 'LOCK $OMEGA · WEEKLY REWARDS · WHERE THE MONEY GOES' })}>
      {/* Store build: no token purchase, no earnings or fee-share text (src/lib/storeBuild.ts). */}
      {STORE_BUILD_HIDES_TOKEN_PROMOTION ? null : (
      <>
      <Section label="GET $OMEGA" n="00" right={<AvailabilityTag state={omega ? 'Live' : getFeature('omega-token').availability} />}>
        {omega ? (
          <View style={{ gap: space[3] }}>
            <AddressBlock label="OFFICIAL $OMEGA ADDRESS" address={omega.address} />
            <Note tone="signal" title="Look-alikes">{OMEGA_TOKEN_TEXT.lookalike}</Note>
            <Btn
              kind="secondary"
              label={copied ? 'Copied' : 'Copy address'}
              hint={`If you later paste a different address, ${APP_NAME} will warn you.`}
              onPress={async () => {
                await Clipboard.setStringAsync(omega.address);
                setState({ lastCopiedByApp: omega.address }, false);
                setCopied(true);
              }}
            />
            <Btn label={`${OMEGA_TOKEN_TEXT.buy} →`} hint="Opens the Omega website's swap with ETH → $OMEGA. You check and sign there." onPress={() => void Linking.openURL(webSwapUrl({ tokenIn: 'native', tokenOut: omega.address, amount: '' }))} />
            <Btn kind="quiet" label="$OMEGA on Pons →" onPress={() => void Linking.openURL(ponsTokenUrl(omega.address))} />
            <T role="bodySm" muted>{OMEGA_TOKEN_TEXT.risk}</T>
          </View>
        ) : (
          <T role="bodySm">{OMEGA_TOKEN_TEXT.pending}</T>
        )}
      </Section>

      <Section label="WHO EARNS" n="01" right={<AvailabilityTag state={getFeature('weekly-rewards').availability} />}>
        <T role="bodySm">{OMEGA_TOKEN_TEXT.earn} Paid out every week once rewards start. {getFeature('omega-token').availabilityText} {omega ? OMEGA_TOKEN_TEXT.noEarningsYet : 'So nobody can earn yet, and nothing has been paid or estimated.'}</T>
      </Section>
      </>
      )}

      <Section label="YOUR HOODLOCK LOCKS" n={STORE_BUILD_HIDES_TOKEN_PROMOTION ? '01' : '02'} right={<AvailabilityTag state={getFeature('hoodlock-read').availability} />}>
        <Row label="Locker contract" value={short(HOODLOCK_DEPLOYMENTS[4663]!.address)} sub="HoodLock's contract on Robinhood Chain" />
        {mode !== 'watch' || !watched ? (
          <Note tone="dotted">Look up an address to see its HoodLock locks.</Note>
        ) : locks.status === 'loading' || locks.status === 'idle' ? (
          <T role="bodySm" muted>
            Loading locks…
          </T>
        ) : locks.status === 'error' ? (
          <>
            <Note tone="signal" title="Couldn't load">{locks.error}</Note>
            <Btn kind="secondary" label="Retry" onPress={reloadLocks} />
          </>
        ) : (
          <View>
            <T role="micro" muted>
              {`${short(watched.address)} · BLOCK ${locks.data.blockNumber.toString()} · OWNER CHECKED PER LOCK`}
            </T>
            {locks.data.active.length === 0 ? <Row label="Active locks" value="None" last /> : null}
            {locks.data.active.map((l, i) => (
              <Row key={l.id.toString()} label={`Lock #${l.id.toString()}`} sub={`token ${short(l.token)}`} value={`${l.amount.toString()} (smallest units)`} accessory={<Stamp tone={l.unlockTime > now ? 'inverse' : 'outline'}>{l.unlockTime > now ? `UNTIL ${new Date(Number(l.unlockTime) * 1000).toISOString().slice(0, 10)}` : 'READY TO TAKE OUT'}</Stamp>} last={i === locks.data.active.length - 1} />
            ))}
            {locks.data.staleIds.length ? <T role="bodySm" muted>{`${locks.data.staleIds.length} lock(s) were moved to someone else and are not counted.`}</T> : null}
            <T role="micro" muted selectable keepCase>
              {explorerAddressUrl(4663, watched.address) ?? ''}
            </T>
          </View>
        )}
        <Btn kind="secondary" label="Lock, lock longer or take out →" hint="We prepare and check each step. Your wallet approves it." onPress={() => router.push('/hoodlock' as never)} />
      </Section>

      {STORE_BUILD_HIDES_TOKEN_PROMOTION ? null : (

      <Section label="WHERE THE MONEY GOES" n="03" right={<AvailabilityTag state={getFeature('revenue-split').availability} />}>
        {api.status === 'ok' && api.data.kind === 'empty' ? (
          <View style={{ borderRadius: 20, backgroundColor: c.paperSunk, padding: space[4], gap: space[2], alignItems: 'flex-start' }}>
            <Stamp tone="dotted">NOTHING TO SHOW YET</Stamp>
            <T role="bodySm">Omega hasn't charged any fee yet, so nothing has been earned or paid. When it does, this page shows numbers anyone can check on the blockchain.</T>
          </View>
        ) : api.status === 'ok' && api.data.kind === 'rows' ? (
          <View>
            {api.data.rows.map((r, i) => (
              <Row key={r.symbol + i} label={r.symbol} value={`${r.received} received`} sub={`${r.settled} split · ${r.pending} waiting`} last={i === (api.data.kind === 'rows' ? api.data.rows.length : 0) - 1} />
            ))}
          </View>
        ) : api.status === 'error' ? (
          <>
            <Note tone="signal" title="Couldn't load">{api.error}</Note>
            <Btn kind="secondary" label="Retry" onPress={reloadApi} />
          </>
        ) : (
          <T role="bodySm" muted>
            Loading from {API_BASE.replace(/^https:\/\//, '')}…
          </T>
        )}
        <T role="micro" muted>
          {SPLIT_LINE}
        </T>
      </Section>
      )}
    </Screen>
  );
}
