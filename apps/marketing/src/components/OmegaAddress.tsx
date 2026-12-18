import { Address } from '@omega/design';
import { APP_URL } from '../config.ts';
import { OMEGA_TOKEN_TEXT, omegaSwapPath, omegaToken, ponsTokenUrl } from '../lib/domain.ts';

const EXPLORER = 'https://robinhoodchain.blockscout.com';

/**
 * The official $OMEGA address (packages/domain/src/omegaToken.ts). Before the Pons launch it says only where the
 * address will appear. After: the full address with copy, a look-alike warning, Omega's swap and the Pons page.
 */
export function OmegaAddress() {
  const t = omegaToken();
  if (!t) {
    return (
      <div className="omega-addr" data-testid="omega-address" data-state="pending">
        <p><b>{OMEGA_TOKEN_TEXT.pending}</b></p>
        <p className="muted">Any token called OMEGA that you see before the address appears here is not ours.</p>
      </div>
    );
  }
  const swap = new URL(omegaSwapPath()!, APP_URL).toString();
  return (
    <div className="omega-addr" data-testid="omega-address" data-state="live">
      <p className="micro muted">{OMEGA_TOKEN_TEXT.officialLabel} · Robinhood Chain 4663</p>
      <Address address={t.address} label={OMEGA_TOKEN_TEXT.officialLabel} full copy explorerHref={`${EXPLORER}/token/${t.address}`} />
      <p className="omega-warn"><b>Look-alikes.</b> {OMEGA_TOKEN_TEXT.lookalike}</p>
      <p>
        <a className="om-btn om-btn--ink" href={swap} rel="noopener">{OMEGA_TOKEN_TEXT.buy} in the Omega app <span className="om-btn__arrow" aria-hidden="true">→</span></a>{' '}
        <a className="textlink" href={ponsTokenUrl(t.address)} target="_blank" rel="noopener noreferrer">$OMEGA on Pons</a>
      </p>
    </div>
  );
}
