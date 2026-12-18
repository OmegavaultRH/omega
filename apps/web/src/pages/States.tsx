/** Printed reference of every edge state, rendered with the real components (no live data). */
import { BalanceRows, EmptyState, ErrorState, Skeleton, Stamp } from '@omega/design';
import { ERROR_CODES } from '@omega/domain';
import { PageHeader, Section, SlowNotice, Note } from '../app/ui.tsx';
import { useSettings } from '../app/hooks.ts';

const noop = () => undefined;

export default function States() {
  const s = useSettings();
  return (
    <div className="w-page">
      <PageHeader kicker="System · Reference" title="States" lede="What screens look like when something is missing, slow, out of date, refused or stopped halfway. Nothing here is real data." />
      <Section n="01" title="Empty, loading, slow, partly loaded">
        <div className="w-cols3">
          <EmptyState title="Empty" body="Nothing here yet. We never fill it with made-up numbers." />
          <div>
            <p className="om-micro">Loading</p>
            <Skeleton rows={3} label="balances" />
          </div>
          <div className="w-stack">
            <p className="om-micro">Slow network</p>
            <SlowNotice onRetry={noop} />
            <p className="om-micro">Partly loaded</p>
            <BalanceRows vault={{ balance: { unknown: true, symbol: 'ETH' } }} wallet={{ balance: { raw: 1_250_000_000_000_000_000n, decimals: 18, symbol: 'ETH' }, ageSeconds: 4 }} layout="stacked" />
          </div>
        </div>
      </Section>
      <Section n="02" title="Errors">
        <div className="w-cols3 w-cols3--rows">
          {ERROR_CODES.map((c) => (
            <div key={c} data-testid={`state-${c}`}>
              <ErrorState code={c} onAction={noop} />
            </div>
          ))}
        </div>
      </Section>
      <Section n="03" title="Status labels and motion">
        <div className="w-stack">
          <p className="w-row">
            <Stamp kind="final" detail="block 1,284,331" /> <Stamp kind="pending" detail="submitted" /> <Stamp kind="unknown" /> <Stamp kind="stale" detail="4 min" /> <Stamp kind="launching-soon" /> <Stamp kind="coming-soon" /> <Stamp kind="blocked" detail="needs contracts" /> <Stamp kind="demo" />
          </p>
          <Note k="Reduced motion">
            {s.motion === 'reduced' ? 'On in this app.' : 'Follows your system setting.'} With reduced motion, striped marks stop moving, the dial doesn’t spin or pulse, and new activity appears without animation. Nothing important ever depends on motion.
          </Note>
        </div>
      </Section>
    </div>
  );
}
