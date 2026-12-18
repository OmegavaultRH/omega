/**
 * Shared review pieces for write flows (bridge routes, HoodLock, canonical claims, revokes): availability read from
 * the @omega/domain registry, a list of independent checks, and the signing block.
 *
 * Signing: with the built-in wallet on this phone, the reviewed transaction opens the sign sheet (simulate → hold to
 * sign → broadcast → live status). Without it, the reviewed, unsigned job can be saved to Activity and signed later.
 */
import { useState } from 'react';
import { Text, View } from 'react-native';
import { getFeature, type FeatureId, type Job } from '@omega/domain';
import { phoneAvailability } from '../lib/phoneAvailability';
import { saveJob, useApp } from '../state/store';
import { gType, space, useTheme } from '../theme';
import type { TxIntent } from '../wallet/tx';
import { keccak256 } from 'viem';
import { AvailabilityTag, Badge, Btn, Card, Icon } from './index';
import { NeedWallet, SignSheet } from './sign';

/** Availability for a registry feature (never hard-coded on a screen). */
export function FeatureTag({ id, compact }: { id: FeatureId; compact?: boolean }) {
  const f = getFeature(id);
  return <AvailabilityTag state={phoneAvailability(id)} blockers={f.blockers} compact={compact ?? true} />;
}

export function Checks({ checks }: { checks: readonly { label: string; ok: boolean; detail: string }[] }) {
  const { g } = useTheme();
  return (
    <Card style={{ gap: 0, paddingVertical: space[2] }}>
      {checks.map((k, i) => (
        <View key={`${k.label}-${i}`} style={{ flexDirection: 'row', gap: space[3], paddingVertical: 9, borderTopWidth: i ? 1 : 0, borderColor: g.hair, alignItems: 'flex-start' }} accessibilityLabel={`${k.ok ? 'Passed' : 'Failed'}: ${k.label}. ${k.detail}`}>
          <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: k.ok ? g.goodBg : g.warnBg, alignItems: 'center', justifyContent: 'center', marginTop: 1 }}>
            <Icon name={k.ok ? 'check' : 'alert'} size={13} color={k.ok ? g.good : g.warn} strokeWidth={2.4} />
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={[gType('callout'), { color: g.text, fontWeight: '600' }]}>{k.label}</Text>
            <Text selectable style={[gType('label'), { color: g.text2, fontWeight: '400' }]}>{k.detail}</Text>
          </View>
        </View>
      ))}
    </Card>
  );
}

export interface SignStep {
  title: string;
  intent: TxIntent;
}

/** Build a sign step from a raw transaction and the reviewed material (fingerprint and value filled in). */
export function stepFrom(title: string, kind: TxIntent['kind'], from: `0x${string}`, tx: { chainId: number; to: `0x${string}`; data: `0x${string}`; value: bigint }, base: Omit<TxIntent['material'], 'to' | 'valueRaw' | 'calldataHash' | 'from'>): SignStep {
  return { title, intent: { chainId: tx.chainId, from, to: tx.to, data: tx.data, value: tx.value, title, kind, material: { ...base, from: from.toLowerCase(), to: tx.to.toLowerCase(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data) } } };
}

/**
 * Signing block. `ready` = every check passed. `steps` = the exact transactions to sign, in order (an exact-amount
 * approval first when needed), built by the same builders the web app uses. `buildJob` = an unsigned, reviewed job
 * for Activity.
 */
export function HandOff({ ready, buildJob, signLabel = 'Review and sign', why, tx, steps: stepsIn, summary, omegaFee }: { ready: boolean; buildJob?: () => { ok: true; job: Job } | { ok: false; message: string }; signLabel?: string; why?: string; tx?: TxIntent | null; steps?: SignStep[]; summary?: { label: string; value: string }[]; omegaFee?: string }) {
  const [saved, setSaved] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const wallet = useApp((s) => s.wallet);
  const steps: SignStep[] | undefined = stepsIn ?? (tx ? [{ title: tx.title, intent: tx }] : tx === null ? [] : undefined);
  const first = steps?.[0]?.intent;
  const canSign = !!first && !!wallet && wallet.accounts.some((a) => a.address.toLowerCase() === first.from.toLowerCase());
  const current = steps?.[at];
  return (
    <View style={{ gap: space[2] }}>
      {!ready ? <Badge tone="warn">{why ?? 'A SAFETY CHECK FAILED · YOU CAN’T SEND THIS'}</Badge> : null}
      {ready && canSign && steps && steps.length > 1 ? (
        <Card style={{ gap: 6 }}>
          {steps.map((st, i) => (
            <View key={i} style={{ flexDirection: 'row', gap: space[2], alignItems: 'center' }}>
              <Badge tone={i < at ? 'good' : i === at ? 'info' : 'neutral'} plain>{i < at ? 'Done' : `Step ${i + 1}`}</Badge>
              <Text style={[gType('callout'), { flex: 1 }]}>{st.title}</Text>
            </View>
          ))}
        </Card>
      ) : null}
      {ready && canSign && current ? <Btn label={steps!.length > 1 ? `${signLabel} · step ${at + 1} of ${steps!.length}` : signLabel} icon="key" onPress={() => setOpen(true)} /> : null}
      {ready && canSign && steps && at >= steps.length && steps.length ? <Badge tone="good" plain>All steps confirmed</Badge> : null}
      {ready && !canSign && steps !== undefined ? <NeedWallet /> : null}
      {ready && buildJob ? (
        <Btn
          kind={canSign ? 'quiet' : 'secondary'}
          label={saved ? 'Saved to Activity' : 'Save for later (not sent)'}
          disabled={!!saved}
          onPress={async () => {
            const r = buildJob();
            if (!r.ok) return setErr(r.message);
            try {
              await saveJob(r.job);
              setSaved(r.job.id);
            } catch (e) {
              setErr(String(e));
            }
          }}
        />
      ) : null}
      {err ? <Text style={[gType('label'), { fontWeight: '400' }]}>{err}</Text> : null}
      {steps === undefined ? <AvailabilityTag state={getFeature('mobile').availability} /> : null}
      <SignSheet visible={open} onClose={() => setOpen(false)} intent={current?.intent ?? null} {...(summary ? { summary } : {})} {...(omegaFee ? { omegaFee } : {})} onDone={(r) => { if (r.stage === 'confirmed') setAt((n) => n + 1); }} />
    </View>
  );
}
