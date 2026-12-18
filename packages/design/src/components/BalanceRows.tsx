import type { ReactNode } from 'react';
import { formatFixed, isKnown, symbolOf, describeAge, type BalanceInput } from '../core/geometry.ts';
import { Stamp } from './Stamp.tsx';
import { cx } from './util.ts';

export interface BalanceLine {
  balance: BalanceInput;
  /** Secondary assets / fiat, already formatted by the caller ("1,200.00 USDC"). */
  secondary?: string[];
  /** Age of the reading in seconds; undefined = unknown freshness. */
  ageSeconds?: number;
  /** Mark as stale (prints STALE · age). */
  stale?: boolean;
  /** Wallet only: not connected. */
  disconnected?: boolean;
  /** Vault only: no vault exists. */
  none?: boolean;
  /**
   * Picture of the balance's token, drawn before the amount (e.g. the shared TokenIcon from @omega/tokens/react, which
   * only shows verified logos, creator pictures through the Omega server or an address pattern). Decorative: the unit is
   * always printed as text next to it.
   */
  icon?: ReactNode;
}

export interface BalanceRowsProps {
  vault: BalanceLine;
  /** Leave out to show the vault alone (the vault page). */
  wallet?: BalanceLine;
  demo?: boolean;
  decimals?: number;
  layout?: 'columns' | 'stacked';
  className?: string;
}

function Amount({ line, dp }: { line: BalanceLine; dp: number }) {
  if (line.none) return <span className="om-bal__value om-bal__value--word">No vault yet</span>;
  if (line.disconnected) return <span className="om-bal__value om-bal__value--word">Not connected</span>;
  if (!isKnown(line.balance)) {
    const sym = symbolOf(line.balance);
    return (
      <span className="om-bal__value om-bal__value--word">
        {line.icon ? (
          <span className="om-bal__icon" aria-hidden="true">
            {line.icon}
          </span>
        ) : null}
        Unknown{sym ? <span className="om-bal__unit"> {sym}</span> : null}
      </span>
    );
  }
  const f = formatFixed(line.balance.raw, line.balance.decimals, dp);
  return (
    <span className="om-bal__value">
      {line.icon ? (
        <span className="om-bal__icon" aria-hidden="true">
          {line.icon}
        </span>
      ) : null}
      <span className="om-bal__num" title={f.truncated ? 'Truncated for display' : undefined}>
        {f.text}
      </span>
      <span className="om-bal__unit">{line.balance.symbol}</span>
    </span>
  );
}

function Fresh({ line }: { line: BalanceLine }) {
  if (line.none || line.disconnected) return null;
  if (line.stale) return <Stamp kind="stale" size="sm" detail={describeAge(line.ageSeconds)} />;
  if (!isKnown(line.balance)) return <Stamp kind="unknown" size="sm" />;
  return <span className="om-bal__fresh">{line.ageSeconds === undefined ? 'Updated: unknown' : `Updated ${describeAge(line.ageSeconds)} ago`}</span>;
}

/**
 * Two printed balance rows that are never merged: the vault (walled: double rule) and the ordinary wallet
 * (open: single outline). Units always printed. DEMO stamp when the figures are synthetic.
 */
export function BalanceRows({ vault, wallet, demo, decimals = 4, layout = 'columns', className }: BalanceRowsProps) {
  return (
    <section className={cx('om-bal', `om-bal--${layout}`, className)} aria-label="Balances">
      <div className={cx('om-bal__cell om-bal__cell--vault', (vault.none || !isKnown(vault.balance) || vault.stale) && 'is-dotted')}>
        <h3 className="om-bal__k">
          <span className="om-glyph om-glyph--walls" aria-hidden="true" />
          Vault · protected
        </h3>
        <Amount line={vault} dp={decimals} />
        {vault.secondary?.map((s) => (
          <span key={s} className="om-bal__sec om-data">
            {s}
          </span>
        ))}
        <Fresh line={vault} />
      </div>
      {wallet ? (
      <div className={cx('om-bal__cell om-bal__cell--wallet', (wallet.disconnected || !isKnown(wallet.balance) || wallet.stale) && 'is-dotted')}>
        <h3 className="om-bal__k">
          <span className="om-glyph om-glyph--open" aria-hidden="true" />
          Everyday wallet
        </h3>
        <Amount line={wallet} dp={decimals} />
        {wallet.secondary?.map((s) => (
          <span key={s} className="om-bal__sec om-data">
            {s}
          </span>
        ))}
        <Fresh line={wallet} />
        <span className="om-bal__note">Not protected by Omega</span>
      </div>
      ) : null}
      {demo ? <Stamp kind="demo" className="om-bal__demo" /> : null}
    </section>
  );
}
