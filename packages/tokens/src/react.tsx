/**
 * TokenIcon: the one token picture for the web app and the extension (React DOM, Omega Glass). React Native has its
 * own equivalent in apps/mobile/src/ui/TokenIcon.tsx built on the same plan (policy.ts) and client (client.ts).
 *
 *  verified  → the shipped logo from this app's own origin (/token-logos/…), no third-party request.
 *  creator   → the creator's image re-encoded by the Omega API, shown from a data: URL, with an amber corner mark
 *              and the words "from the creator · not verified" (title, aria-label, and <TokenLogoTag/> in lists).
 *  lookalike → a warning glyph; the creator image is never shown.
 *  identicon → generated from the address.
 * The address is never hidden by this component; callers keep showing it next to the symbol.
 */
import { createContext, useContext, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { CreatorLogoClient, CREATOR_LOGO_CHAINS, type CreatorLogo } from './client.ts';
import { identicon } from './identicon.ts';
import { TOKEN_LOGO_BASE, verifiedLogoUrl, type VerifiedToken } from './list.ts';
import { CREATOR_MARK_TEXT, planTokenLogo, type TokenRef } from './policy.ts';

interface Ctx {
  client: CreatorLogoClient | null;
  logoBase: string;
}
const TokenLogoContext = createContext<Ctx>({ client: null, logoBase: TOKEN_LOGO_BASE });

/**
 * `apiBase`: the Omega API (creator logos). null/undefined = creator logos off (identicons only).
 * `logoBase`: where this app serves packages/tokens/logos (default /token-logos/).
 */
export function TokenLogoProvider({ apiBase, logoBase = TOKEN_LOGO_BASE, client, children }: { apiBase?: string | null; logoBase?: string; client?: CreatorLogoClient | null; children: ReactNode }) {
  const value = useMemo<Ctx>(() => ({ client: client !== undefined ? client : apiBase ? new CreatorLogoClient({ apiBase }) : null, logoBase }), [apiBase, logoBase, client]);
  return <TokenLogoContext.Provider value={value}>{children}</TokenLogoContext.Provider>;
}

export type ResolvedTokenLogo =
  | { kind: 'verified'; src: string; token: VerifiedToken }
  | { kind: 'creator'; src: string }
  | { kind: 'lookalike'; resembles: string }
  | { kind: 'identicon'; pending: boolean };

export interface TokenIconRef extends TokenRef {
  /** The app's own registry vouches for this exact address (never treated as a lookalike). */
  trusted?: boolean;
}

/** Resolve which picture to show. Fetches a creator logo through the API only when the plan allows it. */
export function useTokenLogo(ref: TokenIconRef): ResolvedTokenLogo {
  const { client, logoBase } = useContext(TokenLogoContext);
  const plan = planTokenLogo(ref, { trusted: !!ref.trusted });
  const address = ref.address.toLowerCase();
  const wantsCreator = plan.kind === 'unverified' && !!client && address !== 'native' && CREATOR_LOGO_CHAINS.includes(ref.chainId);
  const [creator, setCreator] = useState<CreatorLogo | undefined>(() => (wantsCreator ? client!.peek(ref.chainId, address) : undefined));
  useEffect(() => {
    if (!wantsCreator) return setCreator(undefined);
    let live = true;
    const hit = client!.peek(ref.chainId, address);
    if (hit) setCreator(hit);
    else {
      setCreator(undefined);
      void client!.get(ref.chainId, address).then((r) => live && setCreator(r));
    }
    return () => {
      live = false;
    };
  }, [wantsCreator, client, ref.chainId, address]);
  if (plan.kind === 'verified') return { kind: 'verified', src: verifiedLogoUrl(plan.token, logoBase), token: plan.token };
  if (plan.kind === 'lookalike') return { kind: 'lookalike', resembles: plan.resembles };
  if (creator?.status === 'image') return { kind: 'creator', src: creator.dataUrl };
  // A token the app's own registry vouches for (e.g. the official $OMEGA) is never shown as a look-alike, even if an
  // older API answer says so.
  if (creator?.status === 'lookalike' && !ref.trusted) return { kind: 'lookalike', resembles: creator.resembles ?? 'a verified token' };
  return { kind: 'identicon', pending: wantsCreator && !creator };
}

export function tokenLogoLabel(r: ResolvedTokenLogo, symbol?: string | null): string {
  const s = symbol ? `${symbol} ` : '';
  switch (r.kind) {
    case 'verified':
      return `${s}logo (verified)`;
    case 'creator':
      return `${s}picture ${CREATOR_MARK_TEXT}`;
    case 'lookalike':
      return `Warning: ${s}looks like ${r.resembles} but is a different contract. Check the address.`;
    case 'identicon':
      return `${s}generated picture from the contract address`;
  }
}

const plate = (size: number): CSSProperties => ({
  position: 'relative',
  display: 'inline-grid',
  placeItems: 'center',
  flex: 'none',
  width: size,
  height: size,
  borderRadius: '50%',
  background: 'var(--g-fill, rgba(127,127,127,.10))',
  boxShadow: 'inset 0 0 0 1px var(--g-hair, rgba(127,127,127,.22)), 0 1px 2px rgba(0,0,0,.06)',
  overflow: 'visible',
  verticalAlign: 'middle',
});
const fill: CSSProperties = { width: '100%', height: '100%', borderRadius: '50%', objectFit: 'cover', display: 'block' };

export function TokenIcon({ size = 32, className, ...ref }: TokenIconRef & { size?: number; className?: string }) {
  const r = useTokenLogo(ref);
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [r.kind === 'verified' || r.kind === 'creator' ? r.src : null]);
  const label = tokenLogoLabel(r, ref.symbol);
  const kind = broken ? 'identicon' : r.kind;
  return (
    <span className={['tk-icon', className].filter(Boolean).join(' ')} style={plate(size)} role="img" aria-label={label} title={label} data-token-icon={kind} data-token-address={ref.address.toLowerCase()}>
      {kind === 'verified' || kind === 'creator' ? (
        <img src={(r as { src: string }).src} alt="" width={size} height={size} style={{ ...fill, objectFit: 'contain' }} draggable={false} decoding="async" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
      ) : kind === 'lookalike' ? (
        <WarningGlyph size={size} />
      ) : (
        <IdenticonGlyph address={ref.address} size={size} />
      )}
      {kind === 'creator' ? <CreatorBadge size={size} /> : null}
    </span>
  );
}

function IdenticonGlyph({ address, size }: { address: string; size: number }) {
  const { hue, hue2, cells } = identicon(address);
  return (
    <svg width={size} height={size} viewBox="0 0 30 30" aria-hidden="true" focusable="false" style={fill} data-identicon={address.toLowerCase()}>
      <circle cx="15" cy="15" r="15" fill={`hsl(${hue2} 35% 90%)`} />
      {cells.map((on, i) => (on ? <rect key={i} x={4.4 + (i % 5) * 4.24} y={4.4 + Math.floor(i / 5) * 4.24} width="4.3" height="4.3" fill={`hsl(${hue} 55% 38%)`} /> : null))}
    </svg>
  );
}

function WarningGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false" style={fill}>
      <circle cx="16" cy="16" r="16" fill="var(--g-warn-bg, rgba(245,158,11,.16))" />
      <path d="M16 7.5 26 24.5H6Z" fill="none" stroke="var(--g-warn, #b45309)" strokeWidth="2.2" strokeLinejoin="round" />
      <path d="M16 13.5v5" stroke="var(--g-warn, #b45309)" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="16" cy="21.6" r="1.3" fill="var(--g-warn, #b45309)" />
    </svg>
  );
}

/** Amber corner dot on a creator picture: "not verified". The words are in the title/aria-label and TokenLogoTag. */
function CreatorBadge({ size }: { size: number }) {
  const d = Math.max(9, Math.round(size * 0.36));
  return (
    <span aria-hidden="true" style={{ position: 'absolute', right: -2, bottom: -2, width: d, height: d, borderRadius: '50%', background: 'var(--g-signal, #f59e0b)', boxShadow: '0 0 0 2px var(--g-bg, #fff)', display: 'grid', placeItems: 'center' }}>
      <svg width={d * 0.62} height={d * 0.62} viewBox="0 0 10 10" aria-hidden="true">
        <path d="M5 2.2v3.4" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="5" cy="7.7" r=".9" fill="#fff" />
      </svg>
    </span>
  );
}

/**
 * Small text tag next to a token in lists and reviews: "from the creator · not verified" for creator pictures,
 * "looks like X · picture hidden" for lookalikes. Renders nothing for verified logos and identicons.
 */
export function TokenLogoTag(ref: TokenIconRef & { className?: string }) {
  const r = useTokenLogo(ref);
  if (r.kind !== 'creator' && r.kind !== 'lookalike') return null;
  const warn = r.kind === 'lookalike';
  return (
    <span
      className={['tk-logo-tag', ref.className].filter(Boolean).join(' ')}
      data-token-logo-tag={r.kind}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 7px', borderRadius: 999, font: '600 11px/1.5 var(--g-font, system-ui)', color: warn ? 'var(--g-warn, #b45309)' : 'var(--g-text-2, #555)', background: warn ? 'var(--g-warn-bg, rgba(245,158,11,.14))' : 'var(--g-fill, rgba(127,127,127,.1))', boxShadow: 'inset 0 0 0 1px var(--g-hair, rgba(127,127,127,.2))', whiteSpace: 'nowrap' }}
    >
      {warn ? `looks like ${r.resembles} · picture hidden` : CREATOR_MARK_TEXT}
    </span>
  );
}
