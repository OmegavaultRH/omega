/**
 * A token's verified logo next to its symbol in marketing exhibits. The logo ships with this site (served from our own
 * origin under /token-logos/, from packages/tokens) and is looked up by contract address; no third-party image and no
 * creator picture is ever loaded here. The symbol is always written out next to it. Imports only the verified list
 * (not the creator-logo client or the lookalike policy) to keep the page small.
 */
import { verifiedLogoUrl, verifiedToken } from '@omega/tokens/list';

const KNOWN: Record<string, { chainId: number; address: string }> = {
  USDG: { chainId: 4663, address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168' },
  ETH: { chainId: 4663, address: 'native' },
  WETH: { chainId: 4663, address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73' },
};

export function TokenGlyph({ symbol, size = 16 }: { symbol: string; size?: number }) {
  const k = KNOWN[symbol];
  const t = k ? verifiedToken(k.chainId, k.address) : null;
  if (!t) return null;
  return (
    <img
      className="token-glyph"
      src={verifiedLogoUrl(t)}
      alt=""
      width={size}
      height={size}
      decoding="async"
      data-token-icon="verified"
      style={{ display: 'inline-block', verticalAlign: '-0.2em', borderRadius: '50%', boxShadow: 'inset 0 0 0 1px var(--g-hair, rgba(127,127,127,.22))' }}
    />
  );
}
