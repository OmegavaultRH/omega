/**
 * Token check summary, shown before review for every token that is not ETH, WETH or USDG: one plain headline, the
 * findings, and what the check cannot see. 'blocked' stops the swap; 'high' needs the checkbox.
 */
import { shortAddress } from '@omega/chain';
import type { TokenRiskReport } from '@omega/security';
import { fullAddress, RISK_LEVEL_WORD, type RiskSideState } from '../flows/anyToken.ts';
import { AssetIcon, AssetLogoTag } from './TokenPicture.tsx';
import { CopyAddress } from './AnyTokenField.tsx';

/**
 * The reason a check could not finish, in plain words. Raw RPC errors (URLs, request bodies, HTTP codes) are not shown:
 * a network failure reads "the network did not answer."; other short messages are kept.
 */
export function checkErrorText(error: string): string {
  if (/https?:\/\/|request body|http error|\b429\b|timed? ?out|fetch failed|failed to fetch|rate.?limit|internal error|network/i.test(error) || error.length > 160) return 'the network did not answer.';
  return error;
}

const SEV_WORD: Record<TokenRiskReport['findings'][number]['severity'], string> = { info: 'Note', caution: 'Careful', high: 'Warning', blocked: 'Stop' };

export function TokenRiskSummary({ side, acknowledged, onAcknowledge, onRetry }: { side: RiskSideState; acknowledged: boolean; onAcknowledge: (v: boolean) => void; onRetry?: () => void }) {
  const a = side.asset;
  const addr = String(a.address);
  const r = side.report;
  const tok = { chainId: a.chainId, address: addr, symbol: a.symbol, name: a.name };
  return (
    <section className={`w-risk w-risk--${r?.level ?? 'loading'}`} aria-label={`Token check: ${a.symbol}`} data-testid={`risk-${addr}`} data-level={r?.level ?? 'loading'}>
      <header className="w-risk__head">
        <AssetIcon asset={tok} size={32} />
        <div>
          <p className="w-risk__t">
            Token check: {a.symbol} <span className="om-data w-hex" title={fullAddress(addr)}>({shortAddress(addr)})</span> <AssetLogoTag asset={tok} />
          </p>
          <p className="om-data w-hex w-risk__addr">
            {fullAddress(addr)} <CopyAddress address={addr} />
          </p>
        </div>
        {r ? <span className={`w-risk__level w-risk__level--${r.level}`}>{RISK_LEVEL_WORD[r.level]}</span> : null}
      </header>
      {!r ? (
        side.error ? (
          <p className="w-fresh">
            We could not finish the check: {checkErrorText(side.error)}{' '}
            {onRetry ? (
              <button type="button" className="om-btn om-btn--quiet om-btn--sm" onClick={onRetry}>
                Try again
              </button>
            ) : null}
          </p>
        ) : (
          <p className="w-fresh" aria-live="polite">
            Checking this token… We read its code and pools and try a test buy and sell. Nothing is sent.
          </p>
        )
      ) : (
        <>
          <p className="w-risk__headline" data-testid="risk-headline">
            {r.headline}
          </p>
          {r.findings.length ? (
            <ul className="w-risk__list" aria-label="What we found">
              {r.findings.map((f) => (
                <li key={f.id} className={`w-risk__f w-risk__f--${f.severity}`}>
                  <span className="om-micro">{SEV_WORD[f.severity]}</span> <strong>{f.title}</strong> {f.detail}
                </li>
              ))}
            </ul>
          ) : null}
          {r.level === 'blocked' ? <p className="w-note w-note--warn">You can’t swap this token here.</p> : null}
          {r.level === 'high' ? (
            <label className="w-risk__ack">
              <input type="checkbox" checked={acknowledged} onChange={(e) => onAcknowledge(e.target.checked)} data-testid="risk-ack" /> I read the warnings. I understand I could lose all of what I pay.
            </label>
          ) : null}
          <details>
            <summary className="om-micro">What this check cannot see ({r.limitations.length})</summary>
            <ul className="w-doc">
              {r.limitations.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
            <p className="w-fresh">Checked at block {r.blockNumber.toLocaleString('en-US')}.</p>
          </details>
        </>
      )}
    </section>
  );
}
