/**
 * Review for vault steps approved on the phone: what the vault does, the decode-back checks of every built call, then the
 * shared signing block (HandOff → sign sheet: simulate, local screening, hold to sign with the built-in wallet). Any
 * failed check blocks signing. Multi-step reviews (withdraw + Omega fee) send each step after the one before confirms.
 */
import { View } from 'react-native';
import type { BuiltTx, VaultCheck } from '../lib/vaultPhone';
import { allChecksPass } from '../lib/vaultPhone';
import { space } from '../theme';
import { Checks, HandOff, stepFrom } from './review';
import { Note, T } from './index';

export interface PhoneVaultStep {
  title: string;
  tx: BuiltTx;
  checks: VaultCheck[];
}

export function VaultStepsReview({ from, steps, summary, omegaFee, signLabel = 'Review and sign' }: { from: `0x${string}` | null; steps: PhoneVaultStep[]; summary: { label: string; value: string }[]; omegaFee: string; signLabel?: string }) {
  const ready = steps.length > 0 && steps.every((s) => allChecksPass(s.checks));
  return (
    <View style={{ gap: space[2] }}>
      {steps.map((s, i) => (
        <View key={i} style={{ gap: space[1] }}>
          <T role="micro" muted>
            {steps.length > 1 ? `STEP ${i + 1} · ` : ''}
            {s.title.toUpperCase()} · CHECKED ON THIS PHONE
          </T>
          <Checks checks={s.checks} />
        </View>
      ))}
      {!from ? <Note tone="dotted" title="A wallet sends it">The phone’s built-in wallet sends this and pays only the network fee. It gets no control over the vault.</Note> : null}
      <HandOff
        ready={ready}
        signLabel={signLabel}
        why="A CHECK FAILED · NOTHING CAN BE SENT"
        {...(from ? { steps: steps.map((s) => stepFrom(s.title, 'vault_action', from, s.tx, { chainId: s.tx.chainId, assetId: `${s.tx.chainId}:native`, amountRaw: '0' })) } : { tx: null })}
        summary={summary}
        omegaFee={omegaFee}
      />
    </View>
  );
}
