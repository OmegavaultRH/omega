/**
 * "Buy $OMEGA" entry point. Before launch it says only that $OMEGA launches on Pons and where the address will
 * appear. After launch (packages/domain/src/omegaToken.ts) it shows the FULL official address with copy, a
 * look-alike warning, a deep link into Omega's own swap (ETH → $OMEGA) and the token's Pons page.
 */
import { Address, Button } from '@omega/design';
import { explorerAddressUrl } from '@omega/chain';
import { OMEGA_TOKEN_TEXT, omegaSwapPath, omegaToken, ponsTokenUrl } from '@omega/domain';
import { navigate } from '../lib/router.ts';
import { ExtLink, Note } from '../app/ui.tsx';
import { TokenChip } from './TokenPicture.tsx';

const CHAIN = 4663;

export function OmegaTokenCard({ compact = false }: { compact?: boolean }) {
  const t = omegaToken(CHAIN);
  if (!t) {
    return (
      <div className="w-stack" data-testid="omega-token-card" data-state="pending">
        <p>{OMEGA_TOKEN_TEXT.pending}</p>
        {compact ? null : <p className="w-fresh">{OMEGA_TOKEN_TEXT.earn} Until then nobody can earn, and nothing is estimated.</p>}
        <Note k="Look-alikes">Any token called OMEGA you see before the address appears here is not ours.</Note>
      </div>
    );
  }
  const swap = omegaSwapPath(CHAIN)!;
  return (
    <div className="w-stack" data-testid="omega-token-card" data-state="live">
      <div>
        <p className="om-micro">{OMEGA_TOKEN_TEXT.officialLabel}</p>
        <TokenChip asset={{ chainId: CHAIN, address: t.address, symbol: t.symbol, name: t.name }} size={28} trusted />
        <Address address={t.address} label={OMEGA_TOKEN_TEXT.officialLabel} full copy {...(explorerAddressUrl(CHAIN, t.address) ? { explorerHref: explorerAddressUrl(CHAIN, t.address)! } : {})} />
      </div>
      <Note k="Look-alikes" tone="warn">
        {OMEGA_TOKEN_TEXT.lookalike}
      </Note>
      <div className="w-row">
        <Button variant="ink" onClick={() => navigate(swap)} arrow>
          {OMEGA_TOKEN_TEXT.buy}
        </Button>
        <ExtLink href={ponsTokenUrl(t.address)}>$OMEGA on Pons</ExtLink>
      </div>
      {compact ? null : <p className="w-fresh">{OMEGA_TOKEN_TEXT.earn} {OMEGA_TOKEN_TEXT.risk}</p>}
    </div>
  );
}
