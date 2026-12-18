/**
 * Token field: a compact row (token picture, symbol, verification badge, contract) that opens the shared
 * design-system AssetPicker in a sheet. Replaces native <select> controls (creative direction). The picker is
 * keyboard-driven (combobox + listbox, arrows/Enter), prints every contract address, refuses spam/unsupported
 * assets and asks for acknowledgement on unverified ones. Mirrors the extension's TokenField.
 */
import { useState } from 'react';
import { AssetPicker, Sheet, VerificationBadge } from '@omega/design';
import { assetId, type Asset } from '@omega/domain';
import { explorerAddressUrl, getChain } from '@omega/chain';
import { AssetIcon, AssetLogoTag } from './TokenPicture.tsx';

const like = (a: Asset) => ({ chainId: a.chainId, address: String(a.address), symbol: a.symbol, name: a.name });

export interface TokenFieldProps {
  label: string;
  tokens: readonly Asset[];
  /** Selected asset id (`chainId:address|native`). */
  value: string;
  onChange: (id: string) => void;
  chainId: number;
  /** Base-unit balance per asset; missing = unknown (never shown as 0). */
  balanceOf?: (a: Asset) => bigint | undefined;
  testId?: string;
}

export function TokenField({ label, tokens, value, onChange, chainId, balanceOf, testId }: TokenFieldProps) {
  const [open, setOpen] = useState(false);
  const t = tokens.find((x) => assetId(x) === value);
  const explorerBase = explorerAddressUrl(chainId, '0x0000000000000000000000000000000000000000')?.replace(/\/address\/.*$/, '');
  const options = tokens.map((asset) => {
    const b = balanceOf?.(asset);
    return { asset, ...(b !== undefined ? { balance: b } : {}) };
  });
  const where = t ? (t.address === 'native' ? 'native asset' : t.address) : '';
  return (
    <div className="w-tok">
      <span className="om-micro">{label}</span>
      <button
        type="button"
        className="w-tok__row"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-label={`${label}: ${t ? `${t.symbol}, ${t.verification}, ${where}` : 'choose an asset'}. Change`}
        data-testid={testId}
      >
        {t ? <AssetIcon asset={like(t)} size={32} /> : null}
        <span className="w-tok__main">
          <span className="w-tok__sym">
            {t?.symbol ?? 'Choose'} {t ? <VerificationBadge status={t.verification} /> : null}
          </span>
          <span className="w-tok__addr om-data w-hex">{!t ? '' : t.address === 'native' ? 'Native asset' : `${t.address.slice(0, 6)}…${t.address.slice(-4)}`}</span>
        </span>
        <span className="w-tok__chev" aria-hidden="true">
          ▾
        </span>
      </button>
      {t ? (
        <span className="w-tok__tag">
          <AssetLogoTag asset={like(t)} />
        </span>
      ) : null}
      {open ? (
        <Sheet open onClose={() => setOpen(false)} title={`${label} asset`} kicker={`${getChain(chainId)?.name ?? `Chain ${chainId}`} · registry tokens only`}>
          <AssetPicker
            options={options}
            {...(t ? { value: assetId(t) } : {})}
            label="Search by symbol, name or address"
            {...(explorerBase ? { explorerBase } : {})}
            renderIcon={(a) => <AssetIcon asset={like(a)} size={32} />}
            onSelect={(a) => {
              onChange(assetId(a));
              setOpen(false);
            }}
          />
        </Sheet>
      ) : null}
    </div>
  );
}
