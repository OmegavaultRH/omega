/** Composite Glass components: the mark, balance tiles, quick actions, receipts. (File name kept for imports.) */
import type { ReactNode } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { gType, radius, space, useTheme } from '../theme';
import { tap } from '../platform/haptics';
import { Glass } from './glass';
import { Icon, type IconName } from './icons';
import { OmegaBlocks, PressScale } from './motion';
import { Badge, DemoStamp, Hatch, Stamp } from './index';
import { TokenIcon } from './TokenIcon';

/** The official block Ω (packages/design/src/glass/mark.ts). */
export function OmegaMark({ size = 28, assemble, color }: { size?: number; assemble?: boolean; color?: string }) {
  return <OmegaBlocks size={size} {...(assemble ? { assemble } : {})} {...(color ? { color } : {})} />;
}

type Bal = { value: string; unit: string; sub?: string; state: string };

/** Vault (protected) and wallet (ordinary) side by side. Unknown values print the word, never a zero. */
export function BalanceRows({ vault, wallet, demo, pendingHatched }: { vault: Bal; wallet: Bal; demo: boolean; pendingHatched?: string }) {
  return (
    <View style={{ flexDirection: 'row', gap: space[3] }}>
      <Tile title="Vault" caption="Protected" icon="vault" b={vault} demo={demo} {...(pendingHatched ? { pending: pendingHatched } : {})} />
      <Tile title="Wallet" caption="Not protected" icon="wallet" b={wallet} demo={demo} />
    </View>
  );
}

function Tile({ title, caption, icon, b, demo, pending }: { title: string; caption: string; icon: IconName; b: Bal; demo: boolean; pending?: string }) {
  const { g } = useTheme();
  const unknown = b.state === 'unknown' || b.state === 'none' || b.state === 'disconnected';
  return (
    <Glass style={{ flex: 1, padding: space[4], gap: 6 }} level={unknown ? 'weak' : 'base'}>
      <View accessible accessibilityLabel={`${title}, ${caption.toLowerCase()}: ${b.value} ${b.unit}. ${b.sub ?? ''}${demo ? ' Demo data.' : ''}`} style={{ gap: 6 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Icon name={icon} size={15} color={g.text2} />
          <Text style={[gType('label'), { color: g.text2 }]}>{title}</Text>
          <Text style={[gType('label'), { color: g.text3, fontWeight: '500', marginLeft: 'auto' }]}>{caption}</Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          {b.unit === 'ETH' ? <TokenIcon symbol="ETH" address="native" chainId={4663} size={22} /> : null}
          <Text style={[gType('hero'), { flexShrink: 1, color: unknown ? g.text3 : g.text, fontSize: b.value.length > 9 ? 20 : 26, lineHeight: 32 }]} numberOfLines={1} adjustsFontSizeToFit>
            {b.value}
            <Text style={[gType('callout'), { color: g.text2, fontWeight: '600' }]}> {b.unit}</Text>
          </Text>
        </View>
        {b.sub ? <Text style={[gType('label'), { color: g.text3, fontWeight: '400' }]} numberOfLines={2}>{b.sub}</Text> : null}
        {pending ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Hatch width={28} height={10} spacing={4} />
            <Text style={[gType('label'), { color: g.info, fontSize: 11 }]}>{pending}</Text>
          </View>
        ) : null}
      </View>
    </Glass>
  );
}

export interface QuickItem {
  id: string;
  label: string;
  key: string;
  icon: IconName;
}
export const QUICK: QuickItem[] = [
  { id: 'send', label: 'Send', key: 'S', icon: 'send' },
  { id: 'receive', label: 'Receive', key: 'R', icon: 'receive' },
  { id: 'swap', label: 'Swap', key: 'W', icon: 'swap' },
  { id: 'bridge', label: 'Bridge', key: 'B', icon: 'bridge' },
];

/** Round glass action buttons under the balance. A risk finding puts an amber dot on Security. */
export function QuickStrip({ onAction, riskId, riskNumber, items = QUICK }: { onAction: (id: string) => void; riskId?: string; riskNumber?: number; items?: QuickItem[] }) {
  const { g } = useTheme();
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: space[1] }} accessibilityRole="toolbar" accessibilityLabel="Quick actions">
      {items.map((q) => {
        const risk = q.id === riskId;
        return (
          <PressScale key={q.id} accessibilityRole="button" accessibilityLabel={`${q.label}${risk ? `, finding ${riskNumber}` : ''}`} onPress={() => { tap(); onAction(q.id); }} style={{ alignItems: 'center', gap: 7, width: 72 }} scaleTo={0.92}>
            <Glass r={22} level="strong" style={{ width: 56, height: 56, alignItems: 'center', justifyContent: 'center' }}>
              <Icon name={q.icon} size={24} />
              {risk ? <View style={{ position: 'absolute', top: 4, right: 4, width: 10, height: 10, borderRadius: 5, backgroundColor: g.signal }} /> : null}
            </Glass>
            <Text style={[gType('label'), { color: g.text }]}>{q.label}</Text>
          </PressScale>
        );
      })}
    </View>
  );
}

/** Receipt: header + state word, ruled rows, optional extra content and footer. */
export function Receipt({ title, state, rows, footer, demo, children }: { title: string; state: 'pending' | 'final' | 'draft' | 'unknown' | 'review'; rows: { label: string; value: string; strong?: boolean }[]; footer?: string; demo?: boolean; children?: ReactNode }) {
  const { g } = useTheme();
  const word = { pending: 'WAITING TO CONFIRM', final: 'CONFIRMED', draft: 'NOT SENT YET', unknown: 'UNKNOWN', review: 'CHECK BEFORE YOU APPROVE' }[state];
  return (
    <Glass level="strong" r={radius.lg} style={{ padding: space[4], gap: space[2], boxShadow: state === 'pending' ? `inset 3px 0 0 0 ${g.info}` : undefined } as object}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: space[2], paddingBottom: space[2], borderBottomWidth: StyleSheet.hairlineWidth * 2, borderColor: g.hair }}>
        <Text style={[gType('headline'), { color: g.text, flexShrink: 1 }]}>{title}</Text>
        <View style={{ flexDirection: 'row', gap: 6 }}>
          {demo ? <DemoStamp /> : null}
          {state === 'review' ? <Badge tone="neutral" icon="eye">Review</Badge> : <Stamp tone={state === 'final' ? 'good' : state === 'pending' ? 'info' : state === 'unknown' ? 'dotted' : 'outline'}>{word}</Stamp>}
        </View>
      </View>
      <View>
        {rows.map((r, i) => (
          <View key={`${r.label}-${i}`} style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space[3], paddingVertical: 9, borderBottomWidth: i === rows.length - 1 ? 0 : StyleSheet.hairlineWidth * 2, borderColor: g.hair }}>
            <Text style={[gType('callout'), { color: g.text2, flexShrink: 0, maxWidth: '42%', fontSize: 13.5 }]}>{r.label}</Text>
            <Text selectable style={[r.value.startsWith('0x') ? gType('data') : gType('callout'), r.value.startsWith('0x') && Platform.OS === 'web' ? ({ wordBreak: 'break-all' } as object) : null, { color: g.text, textAlign: 'right', flexShrink: 1, minWidth: 0, fontWeight: r.strong ? '700' : '500', fontSize: r.strong ? 16 : r.value.startsWith('0x') ? 12.5 : 14 }]}>
              {r.value}
            </Text>
          </View>
        ))}
      </View>
      {children}
      {footer ? <Text style={[gType('label'), { color: g.text3, fontWeight: '500', paddingTop: space[1] }]}>{footer}</Text> : null}
    </Glass>
  );
}
