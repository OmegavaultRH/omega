import { View } from 'react-native';
import { MISSIONS, translate } from '@omega/domain';
import { completeMissionStep, useApp } from '../src/state/store';
import { useTheme, space } from '../src/theme';
import { Btn, Icon, Note, Screen, Section, Stamp, T } from '../src/ui';

const HOW: Record<string, string> = { local_state: 'WE SAW THIS ON YOUR PHONE', onchain_read: 'WE CHECKED THIS ON THE BLOCKCHAIN', user_attested: 'MARKED DONE BY YOU' };

export default function Missions() {
  const { c } = useTheme();
  const progress = useApp((s) => s.missions);
  return (
    <Screen title="Missions" kicker="SETUP CHECKLIST">
      <Note tone="dotted">Optional. No points, tokens or rewards. Ticking a step doesn't move money and doesn't make anything “safe”.</Note>
      {MISSIONS.map((m, mi) => {
        const done = progress[m.id] ?? [];
        return (
          <Section key={m.id} label={`${done.length} / ${m.steps.length}`} n={String(mi + 1).padStart(2, '0')}>
            <T role="heading">{translate(m.titleKey)}</T>
            <T role="bodySm" muted>
              {translate(m.summaryKey)}
            </T>
            {m.steps.map((s) => {
              const rec = done.find((d) => d.stepId === s.id);
              return (
                <View key={s.id} style={{ flexDirection: 'row', gap: space[3], alignItems: 'center', paddingVertical: 6, borderBottomWidth: 1, borderColor: c.rule }}>
                  <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: rec ? '#12754a' : 'transparent', borderWidth: rec ? 0 : 1.5, borderColor: c.dotted, alignItems: 'center', justifyContent: 'center' }}>{rec ? <Icon name="check" size={13} color="#fff" strokeWidth={2.6} /> : null}</View>
                  <View style={{ flex: 1, gap: 2 }}>
                    <T role="body">{translate(s.titleKey)}</T>
                    <T role="micro" muted>
                      {rec ? HOW[rec.verification] : s.verification === 'user_attested' ? 'YOU CONFIRM THIS ONE' : 'CHECKED AUTOMATICALLY'}
                    </T>
                  </View>
                  {!rec && s.verification === 'user_attested' ? <Btn kind="quiet" label="Done" onPress={() => completeMissionStep(m.id, s.id, 'user_attested')} style={{ minHeight: 36, paddingVertical: 2 }} /> : rec ? <Stamp>DONE</Stamp> : null}
                </View>
              );
            })}
          </Section>
        );
      })}
    </Screen>
  );
}
