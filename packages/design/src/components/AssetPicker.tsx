import { useMemo, useState, type KeyboardEvent } from 'react';
import { assetId, assetUsability, NATIVE, type Asset, type VerificationStatus } from '@omega/domain/asset';
import { formatFixed } from '../core/geometry.ts';
import { Button } from './Button.tsx';
import { cx, useStableId } from './util.ts';

/**
 * Generated monogram: never a remote icon. Two letters of the symbol plus an 8-cell fingerprint derived from the
 * contract address, so two tokens with the same symbol still look different.
 */
export function Monogram({ symbol, address, size = 32 }: { symbol: string; address: string; size?: number }) {
  const letters = symbol.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
  const hex = address === NATIVE ? 'ffff' : address.slice(2, 6).padEnd(4, '0');
  const bits = parseInt(hex, 16);
  return (
    <svg className="om-monogram" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect x="0.75" y="0.75" width="30.5" height="30.5" className="om-monogram__frame" />
      <text x="5" y="17" className="om-monogram__t">
        {letters}
      </text>
      {Array.from({ length: 8 }, (_, i) => (
        <rect key={i} x={5 + (i % 4) * 5.6} y={21 + Math.floor(i / 4) * 4.6} width="4" height="3.4" className={(bits >> i) & 1 ? 'om-monogram__on' : 'om-monogram__off'} />
      ))}
    </svg>
  );
}

const BADGE: Record<VerificationStatus, string> = { verified: 'Verified', unverified: 'Unverified', spam: 'Spam', unsupported: 'Unsupported' };

export function VerificationBadge({ status }: { status: VerificationStatus }) {
  return <span className={cx('om-badge', `om-badge--${status}`)}>{BADGE[status]}</span>;
}

export interface AssetOption {
  asset: Asset;
  /** Base units; undefined = unknown. */
  balance?: bigint;
}

export interface AssetPickerProps {
  options: readonly AssetOption[];
  value?: string;
  onSelect: (asset: Asset) => void;
  label?: string;
  /** Explorer base for contract links. */
  explorerBase?: string;
  className?: string;
  /**
   * Token picture for a row. Apps pass the shared TokenIcon (@omega/tokens/react: verified logo, creator picture via
   * the Omega API, warning glyph or identicon). Default: the generated monogram.
   */
  renderIcon?: (asset: Asset) => import('react').ReactNode;
}

const shortAddr = (a: string) => (a === NATIVE ? 'Native asset' : `${a.slice(0, 6)}…${a.slice(-4)}`);

/** Searchable asset list. Contract address always printed; spam/unsupported not selectable; unverified needs acknowledgement. */
export function AssetPicker({ options, value, onSelect, label = 'Choose asset', explorerBase, className, renderIcon }: AssetPickerProps) {
  const id = useStableId('om-ap');
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [confirming, setConfirming] = useState<string | null>(null);
  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    return options.filter((o) => !s || o.asset.symbol.toLowerCase().includes(s) || o.asset.name.toLowerCase().includes(s) || String(o.asset.address).toLowerCase().includes(s));
  }, [q, options]);
  const choose = (o: AssetOption) => {
    const u = assetUsability(o.asset);
    if (!u.usable) return;
    if (o.asset.verification === 'unverified' && confirming !== assetId(o.asset)) {
      setConfirming(assetId(o.asset));
      return;
    }
    setConfirming(null);
    onSelect(o.asset);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => Math.min(list.length - 1, a + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === 'Enter') {
      const o = list[active];
      if (o) {
        e.preventDefault();
        choose(o);
      }
    }
  };
  return (
    <div className={cx('om-ap', className)}>
      <label className="om-field__label" htmlFor={`${id}-q`}>
        {label}
      </label>
      <input
        id={`${id}-q`}
        className="om-input"
        role="combobox"
        aria-expanded="true"
        aria-controls={`${id}-list`}
        aria-activedescendant={list[active] ? `${id}-o-${active}` : undefined}
        aria-autocomplete="list"
        placeholder="Search symbol, name or address"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKey}
      />
      <ul className="om-ap__list" role="listbox" id={`${id}-list`} aria-label={label}>
        {list.length === 0 ? <li className="om-ap__empty">No asset matches “{q}”.</li> : null}
        {list.map((o, i) => {
          const a = o.asset;
          const u = assetUsability(a);
          const key = assetId(a);
          const selected = key === value;
          return (
            <li
              key={key}
              id={`${id}-o-${i}`}
              role="option"
              aria-selected={selected}
              aria-disabled={!u.usable || undefined}
              className={cx('om-ap__opt', i === active && 'is-active', !u.usable && 'is-disabled', selected && 'is-selected')}
              onClick={() => choose(o)}
              onMouseMove={() => setActive(i)}
            >
              {renderIcon ? renderIcon(a) : <Monogram symbol={a.symbol} address={String(a.address)} />}
              <span className="om-ap__main">
                <span className="om-ap__sym">
                  {a.symbol} <VerificationBadge status={a.verification} />
                </span>
                <span className="om-ap__name">{a.name}</span>
                <span className="om-ap__addr om-data">
                  {explorerBase && a.address !== NATIVE ? (
                    <a href={`${explorerBase}/address/${a.address}`} target="_blank" rel="noreferrer noopener" className="om-link" onClick={(e) => e.stopPropagation()}>
                      {shortAddr(String(a.address))}
                    </a>
                  ) : (
                    shortAddr(String(a.address))
                  )}{' '}
                  · {a.decimals} decimals
                </span>
                {!u.usable ? <span className="om-ap__why">{u.reason === 'spam' ? 'Flagged as spam. Not selectable.' : 'Not supported on this network.'}</span> : null}
                {u.usable && u.warnings.length ? <span className="om-ap__why">{u.warnings.map((w) => (w === 'unverified' ? 'Unverified: check the contract address.' : w === 'fee_on_transfer' ? 'Charges a fee on transfer.' : 'Balance can change by itself (rebasing).')).join(' ')}</span> : null}
                {confirming === key ? (
                  <span className="om-ap__confirm" onClick={(e) => e.stopPropagation()}>
                    <span>This token is not verified. Anyone can create a token with this name.</span>
                    <Button size="sm" variant="outline" onClick={() => choose(o)}>
                      Use unverified token
                    </Button>
                  </span>
                ) : null}
              </span>
              <span className="om-ap__bal om-data">{o.balance === undefined ? 'Unknown' : formatFixed(o.balance, a.decimals, Math.min(4, a.decimals)).text}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
