import { Button } from '@omega/design';
import { useMemo, useState } from 'react';
import { splitRevenue, ZERO_CARRY, HOODLOCK_BPS, LOCKERS_BPS, TEAM_BPS, type RevenueCarry } from '../lib/domain.ts';
import { useMotion } from '../lib/motion.tsx';
import { TokenGlyph } from '../components/TokenGlyph.tsx';

const DEC = 6;
const fmt = (raw: bigint) => {
  const neg = raw < 0n, a = neg ? -raw : raw, i = a / 10n ** BigInt(DEC), f = (a % 10n ** BigInt(DEC)).toString().padStart(DEC, '0');
  return `${neg ? '-' : ''}${i.toLocaleString('en-US')}.${f}`;
};
const PRESETS = ['1000003', '1', '2500000', '999999999'];

/**
 * Room 04: fee routing with the real split function from @omega/domain (same cumulative-floor rounding as
 * RevenueRouter.sol). Amounts are made up; the arithmetic is exact bigint.
 */
export function FeesRoom({ compact = false }: { compact?: boolean }) {
  const { motion } = useMotion();
  const [input, setInput] = useState('1000003');
  const [history, setHistory] = useState<{ raw: bigint; carryIn: bigint; out: ReturnType<typeof splitRevenue> }[]>([]);
  const [carry, setCarry] = useState<RevenueCarry>(ZERO_CARRY);
  const raw = useMemo(() => (/^\d{1,30}$/.test(input) ? BigInt(input) : null), [input]);
  const preview = useMemo(() => (raw === null ? null : splitRevenue(raw, carry)), [raw, carry]);
  const carryIn = carry.cumulative - carry.toHoodlock - carry.toLockers - carry.toTeam;
  const [pulse, setPulse] = useState(0);

  const route = () => {
    if (raw === null || !preview) return;
    setHistory((h) => [...h, { raw, carryIn, out: preview }].slice(-5));
    setCarry(preview.carry);
    setPulse((p) => p + 1);
  };
  const reset = () => { setHistory([]); setCarry(ZERO_CARRY); };
  const last = history[history.length - 1]?.out;
  const shown = last ?? preview;

  const lanes = [
    { k: 'hoodlock', pct: '40', bps: HOODLOCK_BPS, to: 'HoodLock', what: 'Buys $LOCK and burns it', v: shown?.hoodlock },
    { k: 'lockers', pct: '50', bps: LOCKERS_BPS, to: 'People who lock $OMEGA', what: 'Lock $OMEGA on HoodLock, paid out every week once rewards start', v: shown?.lockers },
    { k: 'team', pct: '10', bps: TEAM_BPS, to: 'Team and operations', what: 'Disclosed destination, timelocked', v: shown?.team },
  ] as const;

  return (
    <div className={`room-grid fees ${compact ? 'is-compact' : ''}`}>
      <div className="flow" key={motion ? pulse : 0} data-pulse={pulse > 0 && motion ? 'on' : 'off'}>
        <svg className="flow-svg" viewBox="0 0 600 300" aria-hidden="true" preserveAspectRatio="none">
          <defs><pattern id="fh" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="currentColor" strokeWidth="1.4" /></pattern></defs>
          {/* trunk 100 % → three channels whose widths are exactly 40 / 50 / 10 of the trunk */}
          <path className="flow-lane" d="M0 100 H170 C260 100 250 30 340 30 H600 V70 H340 C290 70 280 140 170 140 H0 Z" />
          <path className="flow-lane" d="M0 140 H170 C270 140 260 105 340 105 H600 V155 H340 C290 155 270 190 170 190 H0 Z" />
          <path className="flow-lane" d="M0 190 H170 C260 190 260 230 340 230 H600 V240 H340 C290 240 260 200 170 200 H0 Z" />
          <rect className="flow-trunk" x="0" y="100" width="170" height="100" />
          <rect className="flow-pulse" x="0" y="100" width="600" height="140" fill="url(#fh)" />
        </svg>
        <ol className="flow-lanes">
          {lanes.map((l) => (
            <li key={l.k} className={`lane lane-${l.k}`}>
              <span className="lane-pct display">{l.pct}<small>%</small></span>
              <span className="lane-to"><b>{l.to}</b><span className="muted">{l.what}</span></span>
              <span className="lane-v data">{l.v !== undefined ? fmt(l.v) : 'n/a'} <small><TokenGlyph symbol="USDG" size={14} /> USDG</small><br /><small className="muted">{l.bps.toString()} bps</small></span>
            </li>
          ))}
          <li className="lane lane-dust">
            <span className="lane-pct micro">dust</span>
            <span className="lane-to"><b>Held, not assigned</b><span className="muted">Carried into the next receipt of the same asset</span></span>
            <span className="lane-v data">{shown ? shown.dust.toString() : 'n/a'} <small>base units</small></span>
          </li>
        </ol>
      </div>
      <div className="room-side">
        <p className="room-q">Where does a fee go?</p>
        <label className="field">
          <span className="micro">Fee received, in base units (USDG, 6 decimals)</span>
          <input value={input} inputMode="numeric" onChange={(e) => setInput(e.target.value.replace(/\D/g, '').slice(0, 30))} aria-describedby="fee-hint" />
          <span id="fee-hint" className="data muted">{raw !== null ? `= ${fmt(raw)} USDG` : 'Whole numbers only'}{carryIn > 0n ? ` · plus ${carryIn} carried dust` : ''}</span>
        </label>
        <div className="presets" role="group" aria-label="Examples">
          {PRESETS.map((p) => <button key={p} type="button" className="chip" aria-pressed={input === p} onClick={() => setInput(p)}>{p}</button>)}
        </div>
        <div className="room-actions">
          <Button variant="ink" arrow onClick={route} disabled={raw === null}>Route this fee</Button>
          <button type="button" className="chip" onClick={reset}>Reset</button>
        </div>
        {!compact && history.length > 0 && (
          <table className="ledger data">
            <caption className="micro">Receipts routed (simulation)</caption>
            <thead><tr><th>raw</th><th>40</th><th>50</th><th>10</th><th>dust</th></tr></thead>
            <tbody>{history.map((h, i) => <tr key={i}><td>{h.raw.toString()}</td><td>{h.out.hoodlock.toString()}</td><td>{h.out.lockers.toString()}</td><td>{h.out.team.toString()}</td><td>{h.out.dust.toString()}</td></tr>)}</tbody>
          </table>
        )}
        <p className="room-fine muted">Uses <code>splitRevenue</code> from @omega/domain: floor(total × bps / 10000) per bucket, cumulative per asset, identical to RevenueRouter.sol. Lifetime totals never drift by more than 2 base units. Amounts here are made up; no Omega earnings exist.</p>
      </div>
    </div>
  );
}
