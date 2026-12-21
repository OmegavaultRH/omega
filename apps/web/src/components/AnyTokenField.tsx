/**
 * Token field for the swap page: any token, by pasted address or from tokens that recently got a pool on chain.
 * Keeps the TokenField contract (button row + sheet with a "Search by symbol, name or address" combobox, arrows/Enter).
 * The contract address is always printed (short, full on hover, with a copy button): names and symbols can be fake.
 * Token pictures (components/TokenPicture.tsx): verified logos ship with the app and load from this site only. A
 * creator's picture comes only through the Omega server, re-encoded there, and is marked "from the creator · not
 * verified". A token whose name looks like a known token gets a warning sign instead of a picture. Anything else gets
 * a pattern made from its address. The address is always shown next to the picture.
 */
import { useState } from 'react';
import { VerificationBadge } from '@omega/design';
import { assetId, type Asset } from '@omega/domain';
import { getReadableChain, shortAddress } from '@omega/chain';
import { readClient } from '../data/clients.ts';
import { useView } from '../app/hooks.ts';
import { ALL_TOKENS } from '../flows/tokens.ts';
import { TokenPickerDialog, type BridgeTok } from './TokenPicker.tsx';
import { fetchPastedToken, fullAddress, isRegistryToken } from '../flows/anyToken.ts';
import { AssetIcon, AssetLogoTag } from './TokenPicture.tsx';

export interface AnyTokenFieldProps {
  label: string;
  /** Tokens already known to the page (registry + ones picked before). */
  tokens: readonly Asset[];
  value: string;
  onChange: (asset: Asset) => void;
  chainId: number;
  balanceOf?: (a: Asset) => bigint | undefined;
  /** Hide plain ETH (output side). */
  noNative?: boolean;
  testId?: string;
}

/** Token picture: registry tokens (ETH, WETH, USDG, official $OMEGA) are trusted; see components/TokenPicture.tsx. */
export function TokenMark({ asset, size = 32 }: { asset: Pick<Asset, 'address' | 'symbol' | 'chainId'> & { name?: string }; size?: number }) {
  return <AssetIcon asset={{ chainId: asset.chainId, address: String(asset.address), symbol: asset.symbol, name: asset.name ?? null }} size={size} trusted={isRegistryToken(asset)} />;
}

function TokenMarkTag({ asset }: { asset: Asset }) {
  return <AssetLogoTag asset={{ chainId: asset.chainId, address: String(asset.address), symbol: asset.symbol, name: asset.name }} trusted={isRegistryToken(asset)} />;
}

export function CopyAddress({ address, testId }: { address: string; testId?: string }) {
  const [done, setDone] = useState(false);
  if (address === 'native') return null;
  return (
    <button
      type="button"
      className="om-btn om-btn--quiet om-btn--sm w-copy"
      aria-label={`Copy full address ${fullAddress(address)}`}
      title={fullAddress(address)}
      data-testid={testId}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(fullAddress(address)).then(() => setDone(true), () => setDone(false));
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? 'Copied' : 'Copy'}
    </button>
  );
}



export function AnyTokenField({ label, tokens, value, onChange, chainId, noNative, testId }: AnyTokenFieldProps) {
  const [open, setOpen] = useState(false);
  const [pickErr, setPickErr] = useState<string | null>(null);
  const v = useView();
  // The one token picker (same as the bridge). A checked registry token is used as is; any other token is read from
  // its contract first (symbol and decimals from the chain, never from a list) and still gets the risk check.
  const pick = async (p: BridgeTok) => {
    setOpen(false);
    setPickErr(null);
    const known = [...tokens, ...ALL_TOKENS].find((a) => a.chainId === chainId && String(a.address).toLowerCase() === p.address);
    if (known && isRegistryToken(known)) return onChange(known);
    try {
      const r = await fetchPastedToken(readClient(chainId), p.address);
      onChange(r.data.asset);
    } catch (e) {
      setPickErr((e as Error).message.slice(0, 200));
    }
  };
  const t = tokens.find((x) => assetId(x) === value);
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
        {t ? <TokenMark asset={t} /> : null}
        <span className="w-tok__main">
          <span className="w-tok__sym">
            {t?.symbol ?? 'Choose'} {t ? <VerificationBadge status={t.verification} /> : null}
          </span>
          <span className="w-tok__addr om-data w-hex" title={t ? fullAddress(String(t.address)) : undefined}>
            {!t ? '' : t.verification === 'verified' || t.address === 'native' ? (t.name !== t.symbol ? t.name : '') : shortAddress(String(t.address))}
          </span>
        </span>
        <span className="w-tok__chev" aria-hidden="true">
          ▾
        </span>
      </button>
      {t ? (
        <span className="w-tok__tag" {...(testId ? { 'data-testid': `${testId}-tag` } : {})}>
          <TokenMarkTag asset={t} />
        </span>
      ) : null}
      {/* The full address matters when the token is not one of the checked registry tokens (names can be copied,
          addresses cannot). For ETH, WETH and USDG it is noise; it stays in the picker and the token's tooltip. */}
      {t && t.address !== 'native' && t.verification !== 'verified' ? (
        <span className="w-tok__full om-data w-hex" data-testid={testId ? `${testId}-address` : undefined}>
          {fullAddress(String(t.address))} <CopyAddress address={String(t.address)} />
        </span>
      ) : null}
      {pickErr ? (
        <p className="om-field__error" role="alert">
          {pickErr}
        </p>
      ) : null}
      {open ? (
        <TokenPickerDialog
          open
        chainId={chainId}
        chainName={getReadableChain(chainId)?.name ?? `Chain ${chainId}`}
        account={v.account}
        {...(noNative ? { noNative } : {})}
        onClose={() => setOpen(false)}
          onPick={(p) => void pick(p)}
        />
      ) : null}
    </div>
  );
}
