/**
 * TokenIcon: the one token picture in the phone app (Omega Glass). React Native twin of the web/extension component in
 * packages/tokens/src/react.tsx, on the same rules (src/lib/tokenLogo.ts → @omega/tokens policy):
 *
 *  verified  → a logo bundled inside the app (src/ui/tokenLogos.generated.ts). Nothing is downloaded to show it.
 *  creator   → the creator's picture, fetched only from the Omega server (re-encoded there) as a data: URL, with an
 *              amber corner mark; the label and <TokenLogoTag/> say "from the creator · not verified".
 *  lookalike → a warning sign; the creator's picture is never shown.
 *  identicon → a pattern generated from the address.
 * Without an address (demo rows) it draws a plain letter: a logo is never picked by symbol.
 * The address is never hidden by this component; screens keep showing it next to the symbol.
 */
import { useEffect, useState } from 'react';
import { Image, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import type { CreatorLogo } from '@omega/tokens/client';
import { identicon } from '@omega/tokens/identicon';
import { gType, useTheme } from '../theme';
import { creatorLogos, resolveTokenVisual, tokenLogoLabel, tokenLogoTagText, wantsCreatorLogo, type TokenLogoRef, type TokenVisual } from '../lib/tokenLogo';
import { TOKEN_LOGOS } from './tokenLogos.generated';

export interface TokenIconProps {
  symbol: string;
  name?: string | null;
  /** 0x address or 'native'. Leave out only for demo rows without a real token. */
  address?: string | null;
  chainId?: number;
  trusted?: boolean;
  size?: number;
  style?: StyleProp<ViewStyle>;
}

const refOf = (p: TokenIconProps): TokenLogoRef | null =>
  p.address ? { chainId: p.chainId ?? 4663, address: p.address === 'native' ? 'native' : p.address.toLowerCase(), symbol: p.symbol, name: p.name ?? null, ...(p.trusted !== undefined ? { trusted: p.trusted } : {}) } : null;

/** Resolve the picture; asks the shared CreatorLogoClient only when the rules allow a creator picture. */
export function useTokenVisual(p: TokenIconProps): TokenVisual | null {
  const ref = refOf(p);
  const want = !!ref && wantsCreatorLogo(ref);
  const chainId = ref?.chainId ?? 0;
  const address = ref?.address ?? '';
  const [creator, setCreator] = useState<CreatorLogo | undefined>(() => (want ? creatorLogos().peek(chainId, address) : undefined));
  useEffect(() => {
    if (!want) return setCreator(undefined);
    let live = true;
    const client = creatorLogos();
    const hit = client.peek(chainId, address);
    if (hit) setCreator(hit);
    else {
      setCreator(undefined);
      void client.get(chainId, address).then((r) => {
        if (live) setCreator(r);
      });
    }
    return () => {
      live = false;
    };
  }, [want, chainId, address]);
  return ref ? resolveTokenVisual(ref, creator) : null;
}

export function TokenIcon(p: TokenIconProps) {
  const { g } = useTheme();
  const size = p.size ?? 36;
  const v = useTokenVisual(p);
  const src = v?.kind === 'verified' ? TOKEN_LOGOS[v.file] : v?.kind === 'creator' ? { uri: v.uri } : undefined;
  const [broken, setBroken] = useState(false);
  const srcKey = v?.kind === 'verified' ? v.file : v?.kind === 'creator' ? v.uri : null;
  useEffect(() => setBroken(false), [srcKey]);
  const kind = !v ? 'letter' : (v.kind === 'verified' || v.kind === 'creator') && (broken || !src) ? 'identicon' : v.kind;
  const label = v ? tokenLogoLabel(broken ? { kind: 'identicon', pending: false } : v, p.symbol) : `${p.symbol} (demo)`;
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
      testID={`token-icon-${kind}`}
      style={[{ width: size, height: size, borderRadius: size / 2, backgroundColor: g.glassStrong, boxShadow: `inset 0 0 0 1px ${g.hairStrong}, 0 1px 2px rgba(0,0,0,0.06)`, alignItems: 'center', justifyContent: 'center' } as ViewStyle, p.style]}
    >
      {kind === 'verified' || kind === 'creator' ? (
        <Image source={src!} onError={() => setBroken(true)} accessibilityIgnoresInvertColors style={{ width: size, height: size, borderRadius: size / 2 }} resizeMode="contain" />
      ) : kind === 'lookalike' ? (
        <WarningGlyph size={size} />
      ) : kind === 'identicon' && p.address ? (
        <IdenticonGlyph address={p.address} size={size} />
      ) : (
        <Text style={[gType('headline'), { color: g.text, fontSize: size * 0.42, lineHeight: size * 0.5 }]}>{p.symbol.replace(/[^A-Za-z0-9]/g, '').slice(0, 1).toUpperCase() || '?'}</Text>
      )}
      {kind === 'creator' ? <CreatorMark size={size} /> : null}
    </View>
  );
}

/** Pattern from the address (shared @omega/tokens identicon: same picture as on the website and in the extension). */
export function IdenticonGlyph({ address, size = 28 }: { address: string; size?: number }) {
  const { hue, hue2, cells } = identicon(address);
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, overflow: 'hidden' }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Svg width={size} height={size} viewBox="0 0 30 30">
        <Circle cx={15} cy={15} r={15} fill={`hsl(${hue2}, 35%, 90%)`} />
        {cells.map((on, i) => (on ? <Rect key={i} x={4.4 + (i % 5) * 4.24} y={4.4 + Math.floor(i / 5) * 4.24} width={4.3} height={4.3} fill={`hsl(${hue}, 55%, 38%)`} /> : null))}
      </Svg>
    </View>
  );
}

function WarningGlyph({ size }: { size: number }) {
  const { g } = useTheme();
  return (
    <Svg width={size} height={size} viewBox="0 0 32 32" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Circle cx={16} cy={16} r={16} fill={g.warnBg} />
      <Path d="M16 7.5 26 24.5H6Z" fill="none" stroke={g.warn} strokeWidth={2.2} strokeLinejoin="round" />
      <Path d="M16 13.5v5" stroke={g.warn} strokeWidth={2.2} strokeLinecap="round" />
      <Circle cx={16} cy={21.6} r={1.3} fill={g.warn} />
    </Svg>
  );
}

/** Amber corner mark on a creator picture ("not verified"; the words are in the label and TokenLogoTag). */
function CreatorMark({ size }: { size: number }) {
  const { g } = useTheme();
  const d = Math.max(10, Math.round(size * 0.38));
  return (
    <View style={{ position: 'absolute', right: -2, bottom: -2, width: d, height: d, borderRadius: d / 2, backgroundColor: g.signal, alignItems: 'center', justifyContent: 'center', boxShadow: `0 0 0 2px ${g.bg}` } as ViewStyle} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Svg width={d * 0.62} height={d * 0.62} viewBox="0 0 10 10">
        <Path d="M5 2.2v3.4" stroke="#fff" strokeWidth={1.6} strokeLinecap="round" />
        <Circle cx={5} cy={7.7} r={0.9} fill="#fff" />
      </Svg>
    </View>
  );
}

/**
 * Small text tag next to a token in lists and reviews: "from the creator · not verified" for creator pictures,
 * "looks like X · picture hidden" for lookalikes. Nothing for verified logos and identicons.
 */
export function TokenLogoTag(p: TokenIconProps) {
  const { g } = useTheme();
  const v = useTokenVisual(p);
  const text = v ? tokenLogoTagText(v) : null;
  if (!v || !text) return null;
  const warn = v.kind === 'lookalike';
  return (
    <View testID={`token-logo-tag-${v.kind}`} style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 5, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, backgroundColor: warn ? g.warnBg : g.fill2, boxShadow: `inset 0 0 0 1px ${warn ? g.warnEdge : g.hair}` } as ViewStyle}>
      {!warn ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: g.signal }} /> : null}
      <Text style={[gType('label'), { color: warn ? g.warn : g.text2, fontSize: 11, fontWeight: '600' }]}>{text}</Text>
    </View>
  );
}
