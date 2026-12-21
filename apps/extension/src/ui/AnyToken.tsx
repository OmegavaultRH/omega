/**
 * Any-token picker and token check summary for the extension swap screen. Paste any token address or pick one that
 * recently got a pool. Addresses are always printed (short + full, with copy). Pictures come from the shared TokenIcon:
 * verified logos ship inside the extension; another token may show its creator's picture, fetched only through the
 * Omega server (re-encoded) and marked "from the creator · not verified"; a token whose name copies a verified one
 * gets a warning sign; otherwise an identicon generated from the address.
 */
import { useMemo, useState, type KeyboardEvent } from 'react';
import { Sheet, VerificationBadge } from '@omega/design';
import { getReadableChain, TOKEN_META_ISSUE_TEXT } from '@omega/chain';
import type { TokenRiskReport } from '@omega/security';
import { useLive } from './lib/state.tsx';
import { TokenMark, TokenTag } from './tokens.tsx';
import { omegaCopyWarning } from './lib/omega.ts';
import { discoveredTokens, filterTokens, fullAddress, mergeTokens, parsePastedAddress, pastedToken, listedTokens, registryTokens, shortAddr, type AnyTokenDef } from './lib/anyToken.ts';

/** Token picture for the picker: registry tokens (ETH, WETH, USDG, $OMEGA) are trusted by address. */
const Mark = ({ t, size = 32 }: { t: AnyTokenDef; size?: number }) => <TokenMark chainId={Number(t.id.split(':')[0])} address={t.address} symbol={t.symbol} name={t.name} trusted={t.checked} size={size} />;
const Tag = ({ t }: { t: AnyTokenDef }) => <TokenTag chainId={Number(t.id.split(':')[0])} address={t.address} symbol={t.symbol} name={t.name} trusted={t.checked} />;
/** The shared $OMEGA scam warning (packages/domain omegaScamWarning) for a token that copies $OMEGA's name or symbol. */
const omegaWarn = (t: AnyTokenDef) => omegaCopyWarning(Number(t.id.split(':')[0]), t.address, t.name, t.symbol);
function OmegaCopyNote({ t }: { t: AnyTokenDef }) {
  const w = omegaWarn(t);
  return w ? <p className="x-note x-note--signal" role="alert" data-testid={`x-omega-copy-${t.address}`}>{w}</p> : null;
}

function Copy({ address }: { address: string }) {
  const [done, setDone] = useState(false);
  if (address === 'native') return null;
  return (
    <button
      type="button"
      className="om-btn om-btn--quiet om-btn--sm x-copy"
      aria-label={`Copy full address ${fullAddress(address)}`}
      title={fullAddress(address)}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(fullAddress(address)).then(() => setDone(true), () => undefined);
        window.setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? 'Copied' : 'Copy'}
    </button>
  );
}

export function AnyTokenField({ label, tokens, value, onChange, chainId, noNative, testId }: { label: string; tokens: readonly AnyTokenDef[]; value: string; onChange: (t: AnyTokenDef) => void; chainId: number; noNative?: boolean; testId?: string }) {
  const [open, setOpen] = useState(false);
  const t = tokens.find((x) => x.id === value);
  return (
    <div className="x-tok">
      <span className="x-micro">{label}</span>
      <button type="button" className="x-tok__row" onClick={() => setOpen(true)} aria-haspopup="dialog" data-testid={testId} aria-label={`${label}: ${t ? `${t.symbol}, ${t.address === 'native' ? 'native asset' : t.address}` : 'choose'}. Change`}>
        {t ? <Mark t={t} /> : null}
        <span className="x-tok__main">
          <span className="x-tok__sym">
            {t?.symbol ?? 'Choose'} {t ? <VerificationBadge status={t.checked ? 'verified' : 'unverified'} /> : null} {t ? <Tag t={t} /> : null}
          </span>
          <span className="x-tok__addr om-data" title={t ? fullAddress(t.address) : undefined}>
            {t ? shortAddr(t.address) : ''}
          </span>
        </span>
        <span className="x-tok__chev" aria-hidden="true">▾</span>
      </button>
      {t && t.address !== 'native' ? (
        <span className="x-tok__full om-data">
          {fullAddress(t.address)} <Copy address={t.address} />
        </span>
      ) : null}
      {t ? <OmegaCopyNote t={t} /> : null}
      {open ? (
        <Sheet open onClose={() => setOpen(false)} title={`${label} asset`} kicker={`${getReadableChain(chainId)?.name ?? ''} · any token, checked before you swap`}>
          <Picker
            chainId={chainId}
            known={tokens}
            {...(noNative ? { noNative } : {})}
            value={value}
            onSelect={(x) => {
              onChange(x);
              setOpen(false);
            }}
          />
        </Sheet>
      ) : null}
    </div>
  );
}

function Picker({ chainId, known, value, onSelect, noNative }: { chainId: number; known: readonly AnyTokenDef[]; value: string; onSelect: (t: AnyTokenDef) => void; noNative?: boolean }) {
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const pasted = parsePastedAddress(q);
  const [disc] = useLive(`disc:${chainId}`, () => discoveredTokens(chainId));
  const [paste] = useLive(pasted ? `paste:${chainId}:${pasted}` : null, () => pastedToken(chainId, pasted!));
  const all = useMemo(
    () => mergeTokens(paste.status === 'ok' ? [paste.data] : [], registryTokens(chainId), known, listedTokens(chainId), disc.status === 'ok' ? disc.data : []).filter((t) => !(noNative && t.address === 'native')),
    [paste, disc, known, chainId, noNative],
  );
  const list = pasted ? all.filter((t) => t.address === pasted) : filterTokens(all, q);
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') (e.preventDefault(), setActive((a) => Math.min(list.length - 1, a + 1)));
    else if (e.key === 'ArrowUp') (e.preventDefault(), setActive((a) => Math.max(0, a - 1)));
    else if (e.key === 'Enter' && list[active]) (e.preventDefault(), onSelect(list[active]!));
  };
  return (
    <div className="om-ap x-anytok">
      <label className="om-field__label" htmlFor="x-anytok-q">
        Search
      </label>
      <input id="x-anytok-q" className="om-input" role="combobox" aria-expanded="true" aria-controls="x-anytok-list" aria-autocomplete="list" placeholder="Search, or paste a token address (0x…)" value={q} autoComplete="off" spellCheck={false} data-testid="x-token-search" onChange={(e) => (setQ(e.target.value), setActive(0))} onKeyDown={onKey} />
      <p className="x-fine" aria-live="polite">
        {pasted
          ? paste.status === 'error'
            ? paste.error
            : paste.status === 'ok'
              ? 'Found it. Check the address. Names can be copied; the address cannot.'
              : 'Reading this token from the chain…'
          : disc.status === 'error'
            ? 'Could not load new tokens right now. You can still paste an address.'
            : disc.status === 'ok'
              ? 'Every token that is not ETH, WETH or USDG gets checked before you can swap it.'
              : 'Looking for tokens with new pools…'}
      </p>
      <ul className="om-ap__list" role="listbox" id="x-anytok-list" aria-label="Tokens">
        {list.map((t, i) => (
          <li key={t.id} role="option" aria-selected={t.id === value} className={`om-ap__opt${i === active ? ' is-active' : ''}`} onClick={() => onSelect(t)} onMouseMove={() => setActive(i)} data-testid={`x-token-option-${t.address}`}>
            <Mark t={t} />
            <span className="om-ap__main">
              <span className="om-ap__sym">
                {t.symbol} <VerificationBadge status={t.checked ? 'verified' : 'unverified'} /> <Tag t={t} />
              </span>
              <span className="om-ap__name">{t.name}</span>
              <span className="om-ap__addr om-data" title={fullAddress(t.address)}>
                {fullAddress(t.address)}
              </span>
              {!t.checked ? <span className="om-ap__why">{t.origin === 'pasted' ? 'Pasted address, not checked yet' : t.origin === 'listed' ? 'Listed token, checked before you swap' : 'New pool, not checked yet'}</span> : null}
              {omegaWarn(t) ? (
                <span className="om-ap__why" role="alert" data-testid={`x-omega-copy-opt-${t.address}`}>
                  {omegaWarn(t)}
                </span>
              ) : null}
              {t.issues.filter((x) => x !== 'no_code').map((x) => (
                <span key={x} className="om-ap__why">
                  {TOKEN_META_ISSUE_TEXT[x]}
                </span>
              ))}
            </span>
            <Copy address={t.address} />
          </li>
        ))}
      </ul>
    </div>
  );
}

const LEVEL: Record<TokenRiskReport['level'], string> = { known: 'Known token', low: 'No problems found', caution: 'Be careful', high: 'High risk', blocked: 'Blocked' };

export function RiskBox({ token, report, error, acked, onAck }: { token: AnyTokenDef; report?: TokenRiskReport; error?: string; acked: boolean; onAck: (v: boolean) => void }) {
  return (
    <section className={`x-risk x-risk--${report?.level ?? 'loading'}`} aria-label={`Token check: ${token.symbol}`} data-testid={`x-risk-${token.address}`} data-level={report?.level ?? 'loading'}>
      <header className="x-risk__head">
        <Mark t={token} size={28} />
        <span>
          <strong>Token check: {token.symbol}</strong>
          <span className="om-data x-risk__addr">{fullAddress(token.address)}</span>
        </span>
        {report ? <span className="x-risk__level">{LEVEL[report.level]}</span> : null}
      </header>
      {!report ? (
        <p className="x-fine" aria-live="polite">{error ? `We could not finish the check: ${error}` : 'Checking this token… We read its code and pools and try a test buy and sell. Nothing is sent.'}</p>
      ) : (
        <>
          <p className="x-risk__headline">{report.headline}</p>
          <OmegaCopyNote t={token} />
          <ul className="x-risk__list">
            {report.findings.map((f) => (
              <li key={f.id}>
                <strong>{f.title}</strong> {f.detail}
              </li>
            ))}
          </ul>
          {report.level === 'blocked' ? <p className="x-note x-note--signal">You can’t swap this token here.</p> : null}
          {report.level === 'high' ? (
            <label className="x-risk__ack">
              <input type="checkbox" checked={acked} onChange={(e) => onAck(e.target.checked)} data-testid="x-risk-ack" /> I read the warnings. I understand I could lose all of what I pay.
            </label>
          ) : null}
        </>
      )}
    </section>
  );
}
