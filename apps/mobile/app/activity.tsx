import { useState } from 'react';
import { View } from 'react-native';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback } from 'react';
import { formatFixed } from '@omega/design/geometry';
import { explorerTxUrl } from '@omega/chain';
import { useApp } from '../src/state/store';
import { viewJob } from '../src/lib/redaction';
import { demoState } from '../src/lib/demo';
import { useTheme, space } from '../src/theme';
import { Card, DemoStamp, EmptyState, Icon, Pulse, Screen, Stamp, T, Toggle, TokenIcon } from '../src/ui';

/** The token of a job's asset id ("4663:native" or "4663:0x…") for its picture; the symbol is known only for ETH here. */
function assetIcon(assetId: string): { address: string; chainId: number; symbol: string } | null {
  const [chain, a] = assetId.split(':');
  const chainId = Number(chain);
  if (!Number.isInteger(chainId) || !a) return null;
  if (a === 'native') return { address: 'native', chainId, symbol: 'ETH' };
  return /^0x[0-9a-fA-F]{40}$/.test(a) ? { address: a.toLowerCase(), chainId, symbol: 'Token' } : null;
}

const STATE_MARK: Record<string, 'ink' | 'hatch' | 'dotted' | 'outline'> = { finalized: 'ink', destination_finalized: 'ink', submitted: 'hatch', confirming: 'hatch', source_submitted: 'hatch', relaying: 'hatch', failed: 'dotted', dropped: 'dotted', rejected: 'dotted', replaced: 'dotted' };

/** Everyday words for each job state (the state keys stay the same). */
const STATE_WORD: Record<string, string> = {
  draft: 'Not sent yet', validating: 'Checking', quoted: 'Price ready', simulated: 'Tested', review: 'Ready to check', authorizing: 'Waiting for your OK',
  submitted: 'Sent · waiting', confirming: 'Waiting to confirm', finalized: 'Confirmed', failed: 'Failed', replaced: 'Replaced', dropped: 'Dropped', rejected: 'Cancelled',
  source_submitted: 'Sent · waiting', source_finalized: 'Left this network', relaying: 'On its way', destination_submitted: 'Arriving', destination_finalized: 'Arrived',
  refunded: 'Refunded', claim_required: 'Needs you to claim', unknown: 'Unknown',
};

function Mark({ kind }: { kind: 'ink' | 'hatch' | 'dotted' | 'outline' }) {
  const { g } = useTheme();
  const map = { ink: { bg: g.goodBg, icon: 'check', c: g.good }, hatch: { bg: g.infoBg, icon: 'clock', c: g.info }, dotted: { bg: g.badBg, icon: 'alert', c: g.bad }, outline: { bg: g.fill2, icon: 'doc', c: g.text2 } } as const;
  const m = map[kind];
  return (
    <View style={{ width: 36, height: 36, borderRadius: 12, backgroundColor: m.bg, alignItems: 'center', justifyContent: 'center' }}>
      {kind === 'hatch' ? <Pulse color={g.info} size={7} /> : <Icon name={m.icon} size={18} color={m.c} strokeWidth={2} />}
    </View>
  );
}

export default function Activity() {
  const { g } = useTheme();
  const p = useLocalSearchParams<{ job?: string }>();
  const jobs = useApp((s) => s.jobs);
  const mode = useApp((s) => s.mode);
  const scenario = useApp((s) => s.demoScenario);
  const [reveal, setReveal] = useState(false);
  // Details are revealed for this visit only.
  useFocusEffect(useCallback(() => () => setReveal(false), []));
  const demo = mode === 'demo' ? demoState(scenario) : null;
  const fmt = (raw: bigint, assetId: string) => `${formatFixed(raw, assetId.endsWith(':native') ? 18 : 6, 4).text} ${assetId.endsWith(':native') ? 'ETH' : ''}`.trim();

  return (
    <Screen title="Activity" kicker="AMOUNTS HIDDEN UNTIL YOU TAP SHOW">
      <Card>
        <Toggle label="Show amounts and addresses" hint="Only on this screen, until you leave. Never in notifications." value={reveal} onChange={setReveal} />
      </Card>

      {demo && (demo.pending || demo.final) ? (
        <View style={{ gap: space[2] }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <T role="micro" muted>
              DEMO · NOT SAVED
            </T>
            <DemoStamp />
          </View>
          <Card style={{ flexDirection: 'row', gap: space[3] }}>
            <Mark kind={demo.pending ? 'hatch' : 'ink'} />
            <View style={{ flex: 1, gap: 2 }}>
              <T role="label">Vault deposit</T>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <TokenIcon symbol="ETH" address="native" chainId={4663} size={18} />
                <T role="data" style={{ flexShrink: 1 }}>{reveal ? `${formatFixed((demo.pending ?? demo.final)!.amountRaw, 18, 4).text} ETH` : '•••• ETH'} · {(demo.pending ?? demo.final)!.tx}</T>
              </View>
              <T role="micro" muted>
                {demo.pending ? `SENT ${demo.pending.submittedAt} · WAITING TO CONFIRM` : `CONFIRMED · BLOCK ${demo.final!.block.toString()}`}
              </T>
            </View>
          </Card>
        </View>
      ) : null}

      <View style={{ gap: space[1] }}>
        <T role="micro" muted>
          WHAT YOU DID ON THIS PHONE
        </T>
        {jobs.length === 0 ? (
          <EmptyState icon="activity" title="Nothing here yet" body="When you send, swap, deposit or change a permission, it shows up here with live status." />
        ) : (
          <Card style={{ paddingVertical: space[1], gap: 0 }}>
          {jobs.map((j, ji) => {
            const v = viewJob(j, { reveal, formatAmount: fmt });
            const mark = STATE_MARK[j.state] ?? 'outline';
            const icon = assetIcon(j.material.assetId);
            const url = j.txHash ? explorerTxUrl(j.material.chainId, j.txHash) : undefined;
            return (
              <View key={j.id} style={{ flexDirection: 'row', gap: space[3], paddingVertical: space[3], borderBottomWidth: ji === jobs.length - 1 ? 0 : 1, borderColor: g.hair, backgroundColor: p.job === j.id ? g.fill : 'transparent', borderRadius: 12 }}>
                <Mark kind={mark} />
                <View style={{ flex: 1, gap: 2 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    <T role="label">{j.kind.replace(/_/g, ' ').replace(/^./, (x) => x.toUpperCase())}</T>
                    <Stamp tone={mark === 'ink' ? 'inverse' : mark === 'dotted' ? 'dotted' : 'outline'}>{(STATE_WORD[j.state] ?? j.state.replace(/_/g, ' ')).toUpperCase()}</Stamp>
                  </View>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    {icon ? <TokenIcon symbol={icon.symbol} address={icon.address} chainId={icon.chainId} size={18} /> : null}
                    <T role="data" style={{ flexShrink: 1 }}>
                      {v.amount} → {v.counterparty}
                    </T>
                  </View>
                  <T role="micro" muted>
                    CHAIN {v.chainId} · UPDATED {new Date(v.updatedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC{v.txHash ? '' : ' · NOT SENT'}
                  </T>
                  {v.txHash ? (
                    <T role="micro" muted selectable keepCase>
                      tx {v.txHash}
                    </T>
                  ) : null}
                  {reveal && url ? (
                    <T role="micro" muted selectable keepCase>
                      {url}
                    </T>
                  ) : null}
                </View>
              </View>
            );
          })}
          </Card>
        )}
      </View>
    </Screen>
  );
}
