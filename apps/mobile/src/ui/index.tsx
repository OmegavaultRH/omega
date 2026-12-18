/**
 * Omega Glass primitives for React Native (spec: packages/design/GLASS.md, tokens: apps/mobile/theme/glass.ts).
 *
 * The exported names and props are the ones every screen already uses (T, Screen, Section, Row, Note, Btn, Field,
 * Toggle, Choice, Stamp, AvailabilityTag …), so the whole app renders in Glass. New building blocks (Card, ListItem,
 * IconButton, EmptyState, ErrorState, Sheet …) are added at the end.
 *
 * Meaning never rides on colour alone: every state still prints a word (Confirmed, Waiting, Unknown, Demo …).
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Animated, Modal, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View, KeyboardAvoidingView, type TextInputProps, type TextProps, type ViewStyle, type StyleProp } from 'react-native';
import Svg, { Defs, Line, Path, Pattern, Rect } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { gType, radius, space, target, typeStyle, useTheme, type TypeRoleName } from '../theme';
import { tap } from '../platform/haptics';
import { Glass, Hair } from './glass';
import { Icon, type IconName } from './icons';
import { TokenIcon, type TokenIconProps } from './TokenIcon';
import { ease, PressScale, Pulse, Shimmer, useMotionOK } from './motion';
import { motion } from '../../theme/glass';
import { sentence } from '../lib/text';

export { Glass, Hair } from './glass';
export { Icon, type IconName } from './icons';
export { TokenIcon, TokenLogoTag, IdenticonGlyph, type TokenIconProps } from './TokenIcon';
export { Rise, Pulse, Shimmer, PressScale, OmegaBlocks, useMotionOK, useCountUp } from './motion';

/** Space under scroll content on tab screens so the floating tab bar never covers the last row. */
export const TAB_BAR_CLEARANCE = 112;

// ---------------------------------------------------------------------------------------------------------------
// Text

/** `keepCase` disables the role's uppercase transform: hashes, addresses and URLs are case-sensitive (EIP-55). */
export function T({ role = 'body', muted, faint, color, style, keepCase, ...rest }: Omit<TextProps, 'role'> & { role?: TypeRoleName; muted?: boolean; faint?: boolean; color?: string; keepCase?: boolean }) {
  const { g } = useTheme();
  const col = color ?? (faint ? g.text3 : muted ? (role === 'micro' ? g.text3 : g.text2) : g.text);
  return <Text {...rest} style={[typeStyle(role), { color: col }, keepCase ? { textTransform: 'none' } : null, style]} />;
}

/** Amount with unit: tabular value, unit smaller and quieter. */
export function Amount({ value, unit, size = 'dataLg', muted }: { value: string; unit: string; size?: TypeRoleName; muted?: boolean }) {
  return (
    <Text accessibilityLabel={`${value} ${unit}`}>
      <T role={size} muted={muted}>
        {value}
      </T>
      <T role="bodySm" muted>
        {' '}
        {unit}
      </T>
    </Text>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Rules and marks

export function Rule({ strong, dotted, style }: { strong?: boolean; dotted?: boolean; style?: StyleProp<ViewStyle> }) {
  const { g } = useTheme();
  return <View style={[{ height: StyleSheet.hairlineWidth * 2, backgroundColor: strong ? g.hairStrong : g.hair, opacity: dotted ? 0.7 : 1 }, style]} />;
}

/** Former tear-off edge: now a plain hairline. */
export function Perforation({ style }: { style?: StyleProp<ViewStyle> }) {
  return <Rule style={style} />;
}

/** Pending / in transit: fine diagonal lines in the info colour. */
export function Hatch({ width, height, spacing = 6, style }: { width: number | `${number}%`; height: number; spacing?: number; style?: StyleProp<ViewStyle> }) {
  const { g } = useTheme();
  const id = `h${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  return (
    <View style={[{ width, height, borderRadius: 4, overflow: 'hidden', backgroundColor: g.infoBg }, style]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Svg width="100%" height="100%">
        <Defs>
          <Pattern id={id} patternUnits="userSpaceOnUse" width={spacing} height={spacing} patternTransform="rotate(45)">
            <Line x1="0" y1="0" x2="0" y2={spacing} stroke={g.info} strokeOpacity={0.45} strokeWidth={1.2} />
          </Pattern>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${id})`} />
      </Svg>
    </View>
  );
}

export type BadgeTone = 'neutral' | 'accent' | 'good' | 'info' | 'warn' | 'bad' | 'unknown';

const GOOD_WORDS = /^(CONFIRMED|FINAL|ARRIVED|OK|LIVE|MATCHES|VERIFIED|PASSED|ACTIVE|SAVED)/;
const INFO_WORDS = /^(WAITING|SENT|PENDING|ON ITS WAY|ARRIVING|CHECKING|RELAYING)/;

/** Soft pill with a status dot. Accepts the legacy tones (inverse/outline/dotted/signal) and the Glass ones. */
export function Stamp({ children, tone = 'inverse', style, pulse }: { children: string; tone?: 'inverse' | 'outline' | 'dotted' | 'signal' | BadgeTone; style?: StyleProp<ViewStyle>; pulse?: boolean }) {
  const word = children.toUpperCase();
  const t: BadgeTone =
    tone === 'signal' ? 'warn'
    : tone === 'dotted' ? 'unknown'
    : tone === 'outline' ? (INFO_WORDS.test(word) ? 'info' : GOOD_WORDS.test(word) ? 'good' : 'neutral')
    : tone === 'inverse' ? (word === 'DEMO' ? 'accent' : GOOD_WORDS.test(word) ? 'good' : INFO_WORDS.test(word) ? 'info' : 'accent')
    : tone;
  return <Badge tone={t} style={style} pulse={pulse ?? t === 'info'}>{children}</Badge>;
}

export function Badge({ children, tone = 'neutral', style, pulse, icon, plain }: { children: string; tone?: BadgeTone; style?: StyleProp<ViewStyle>; pulse?: boolean; icon?: IconName; plain?: boolean }) {
  const { g } = useTheme();
  const map: Record<BadgeTone, { bg: string; fg: string; dot: string | null }> = {
    neutral: { bg: g.fill2, fg: g.text, dot: g.text3 },
    accent: { bg: g.accent, fg: g.onAccent, dot: null },
    good: { bg: g.goodBg, fg: g.good, dot: g.good },
    info: { bg: g.infoBg, fg: g.info, dot: g.info },
    warn: { bg: g.warnBg, fg: g.warn, dot: g.signal },
    bad: { bg: g.badBg, fg: g.bad, dot: g.bad },
    unknown: { bg: g.fill, fg: g.text2, dot: null },
  };
  const m = map[tone];
  return (
    <View style={[{ flexDirection: 'row', alignItems: 'center', gap: 5, alignSelf: 'flex-start', backgroundColor: m.bg, borderRadius: 999, paddingHorizontal: 9, paddingVertical: 4, minHeight: 22 }, style]}>
      {icon ? <Icon name={icon} size={12} color={m.fg} strokeWidth={2} /> : m.dot ? pulse ? <View style={{ margin: -4 }}><Pulse color={m.dot} size={6} /></View> : <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: m.dot }} /> : tone === 'unknown' ? <View style={{ width: 7, height: 7, borderRadius: 4, borderWidth: 1.5, borderColor: g.text3 }} /> : null}
      <Text style={[gType('micro'), { color: m.fg, fontSize: plain ? 11.5 : 10.5, letterSpacing: plain ? 0 : 0.4 }, plain ? { textTransform: 'none' } : null]}>{children}</Text>
    </View>
  );
}

export const DemoStamp = ({ style }: { style?: StyleProp<ViewStyle> }) => <Badge tone="accent" style={style}>DEMO</Badge>;

/** Numbered amber finding marker. `onSignal` inverts it for use on an amber surface. */
export function Marker({ n, size = 22, onSignal }: { n: number; size?: number; onSignal?: boolean }) {
  const { g } = useTheme();
  return (
    <View accessibilityLabel={`Finding ${n}`} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: onSignal ? '#111113' : g.signal, alignItems: 'center', justifyContent: 'center', boxShadow: '0 0 0 1.5px rgba(17,17,19,0.75)' } as ViewStyle}>
      <Text style={[gType('label'), { color: onSignal ? g.signal : '#111113', fontSize: 11.5, lineHeight: 14 }]}>{n}</Text>
    </View>
  );
}

/**
 * Feature state words: the same three labels as AVAILABILITY_LABELS in @omega/domain. `blockers` are internal
 * tracking ids; they are kept for code readers but never shown, because they mean nothing to users.
 */
export type Availability = 'Live' | 'Launching soon' | 'Coming soon';
export const AVAILABILITY_PLAIN: Record<Availability, string> = { Live: 'Live', 'Launching soon': 'Launching soon', 'Coming soon': 'Coming soon' };
export function AvailabilityTag({ state, compact }: { state: Availability; blockers?: readonly string[]; compact?: boolean }) {
  const { g } = useTheme();
  const tone: BadgeTone = state === 'Live' ? 'good' : state === 'Launching soon' ? 'info' : 'neutral';
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2], flexWrap: 'wrap' }} accessibilityLabel={`Status: ${AVAILABILITY_PLAIN[state]}`}>
      <Badge tone={tone} pulse={state === 'Live'} plain {...(compact ? { style: { paddingHorizontal: 7, paddingVertical: 3, minHeight: 20 } } : {})}>{AVAILABILITY_PLAIN[state]}</Badge>
    </View>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Layout

/** Round glass icon button (back, close, scan …). */
export function IconButton({ icon, onPress, label, size = 40, tone, style, badge }: { icon: IconName; onPress?: () => void; label: string; size?: number; tone?: 'accent'; style?: StyleProp<ViewStyle>; badge?: boolean }) {
  const { g } = useTheme();
  return (
    <PressScale accessibilityRole="button" accessibilityLabel={label} hitSlop={8} onPress={() => { tap(); onPress?.(); }} style={style} scaleTo={0.92}>
      {tone === 'accent' ? (
        <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: g.accent, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name={icon} size={size * 0.5} color={g.onAccent} />
        </View>
      ) : (
        <Glass r={size / 2} level="strong" style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name={icon} size={size * 0.5} />
        </Glass>
      )}
      {badge ? <View style={{ position: 'absolute', top: 1, right: 1, width: 9, height: 9, borderRadius: 5, backgroundColor: g.signal, boxShadow: `0 0 0 2px ${g.bg}` } as ViewStyle} /> : null}
    </PressScale>
  );
}

/**
 * Screen frame: a compact glass top bar (back + title that fades in on scroll), then a large title, then content.
 * Tab screens (`back={false}`) leave room for the floating tab bar.
 */
export function Screen({ title, kicker, children, back = true, scroll = true, right, footer, onRefresh, refreshing }: { title: string; kicker?: string; children: ReactNode; back?: boolean; scroll?: boolean; right?: ReactNode; footer?: ReactNode; onRefresh?: () => void; refreshing?: boolean }) {
  const { g } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const y = useRef(new Animated.Value(0)).current;
  const inTabs = !back;
  const barH = 52;
  const body = <View style={{ paddingHorizontal: space[4], paddingBottom: (inTabs && !footer ? TAB_BAR_CLEARANCE : space[8]) + (footer ? 0 : insets.bottom), gap: space[4] }}>{children}</View>;
  const head = (
    <View style={{ paddingHorizontal: space[4] + 2, paddingTop: space[2], paddingBottom: space[4], gap: 4 }}>
      {kicker ? <T role="micro" faint>{kicker}</T> : null}
      <T role="title" accessibilityRole="header">
        {title}
      </T>
    </View>
  );
  const fade = y.interpolate({ inputRange: [24, 64], outputRange: [0, 1], extrapolate: 'clamp' });
  return (
    <View style={{ flex: 1 }}>
      <View style={{ height: insets.top + barH, paddingTop: insets.top, zIndex: 10 }}>
        <Animated.View style={[StyleSheet.absoluteFill, { opacity: fade }]} pointerEvents="none">
          <Glass r={0} level="strong" blurAmount="strong" flat style={StyleSheet.absoluteFill} />
          <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}>
            <Hair />
          </View>
        </Animated.View>
        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', paddingHorizontal: space[3], gap: space[2] }}>
          {back ? <IconButton icon="back" label="Back" size={36} onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))} /> : <View style={{ width: 36 }} />}
          <Animated.Text numberOfLines={1} style={[gType('headline'), { flex: 1, textAlign: 'center', color: g.text, opacity: fade }]}>
            {title}
          </Animated.Text>
          <View style={{ minWidth: 36, alignItems: 'flex-end' }}>{right}</View>
        </View>
      </View>
      {scroll ? (
        <Animated.ScrollView
          contentContainerStyle={{ paddingTop: 0 }}
          keyboardShouldPersistTaps="handled"
          scrollEventThrottle={16}
          onScroll={Animated.event([{ nativeEvent: { contentOffset: { y } } }], { useNativeDriver: true })}
          {...(onRefresh ? { refreshControl: <RefreshCtl onRefresh={onRefresh} refreshing={!!refreshing} /> } : {})}
        >
          {head}
          {body}
        </Animated.ScrollView>
      ) : (
        <View style={{ flex: 1 }}>
          {head}
          {body}
        </View>
      )}
      {footer ? (
        <View style={{ paddingHorizontal: space[3], paddingBottom: insets.bottom + space[2], paddingTop: space[2] }}>
          <Glass level="strong" elevated r={radius.xl} blurAmount="strong" style={{ padding: space[3], gap: space[2] }}>
            {footer}
          </Glass>
        </View>
      ) : null}
    </View>
  );
}

function RefreshCtl({ onRefresh, refreshing }: { onRefresh: () => void; refreshing: boolean }) {
  const { g } = useTheme();
  return <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={g.text2} />;
}

/** A labelled glass group. Children are stacked inside one card. */
export function Section({ label, n, children, right, plain }: { label: string; n?: string; children: ReactNode; right?: ReactNode; plain?: boolean }) {
  return (
    <View style={{ gap: space[2] }}>
      <SectionHeader label={label} right={right} />
      {plain ? <View style={{ gap: space[3] }}>{children}</View> : <Card>{children}</Card>}
    </View>
  );
}

export function SectionHeader({ label, right, action, onAction }: { label: string; right?: ReactNode; action?: string; onAction?: () => void }) {
  const { g } = useTheme();
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 4, minHeight: 22 }}>
      <Text style={[gType('label'), { color: g.text2, fontSize: 13 }]} accessibilityRole="header">
        {sentence(label)}
      </Text>
      {right}
      {action ? (
        <Pressable accessibilityRole="button" onPress={() => { tap(); onAction?.(); }} hitSlop={10}>
          <Text style={[gType('label'), { color: g.text, fontSize: 13 }]}>{action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export { sentence } from '../lib/text';

/** Glass card with standard padding. */
export function Card({ children, style, hero, tone, onPress, label }: { children: ReactNode; style?: StyleProp<ViewStyle>; hero?: boolean; tone?: 'warn' | 'bad' | 'good' | 'info'; onPress?: () => void; label?: string }) {
  const inner = (
    <Glass level={hero ? 'strong' : 'base'} elevated={hero} r={hero ? radius.xl : radius.lg} {...(tone ? { tone } : {})} style={[{ padding: hero ? space[5] : space[4], gap: space[3] }, style]}>
      {children}
    </Glass>
  );
  if (!onPress) return inner;
  return (
    <PressScale accessibilityRole="button" {...(label ? { accessibilityLabel: label } : {})} onPress={() => { tap(); onPress(); }} scaleTo={0.985}>
      {inner}
    </PressScale>
  );
}

const HEXISH = /^0x[0-9a-fA-F…]{6,}|^[0-9a-f]{16,}/;

/** Label/value row inside a card. Values are tabular; hex values use the monospace face. */
export function Row({ label, value, sub, mono = true, last, accessory }: { label: string; value?: ReactNode; sub?: string; mono?: boolean; last?: boolean; accessory?: ReactNode }) {
  const { g } = useTheme();
  const hex = typeof value === 'string' && HEXISH.test(value);
  return (
    <View style={{ paddingVertical: 10, borderBottomWidth: last ? 0 : StyleSheet.hairlineWidth * 2, borderColor: g.hair, flexDirection: 'row', justifyContent: 'space-between', gap: space[3], alignItems: 'flex-start' }}>
      <View style={{ flexShrink: 0, gap: 2, maxWidth: '44%' }}>
        <Text style={[gType('callout'), { color: g.text2, fontWeight: '500' }]}>{label}</Text>
        {sub ? <Text style={[gType('label'), { color: g.text3, fontWeight: '500' }]}>{sub}</Text> : null}
      </View>
      <View style={{ flex: 1, minWidth: 0, alignItems: 'flex-end', gap: 4 }}>
        {typeof value === 'string' ? (
          <Text selectable style={[hex ? gType('data') : gType('callout'), { color: g.text, textAlign: 'right', fontWeight: hex ? '500' : mono ? '500' : '400', maxWidth: '100%' }, hex && Platform.OS === 'web' ? ({ wordBreak: 'break-all' } as object) : null]}>
            {value}
          </Text>
        ) : (
          value
        )}
        {accessory}
      </View>
    </View>
  );
}

/** Callout. `signal` = needs attention (amber; numbered when `n`), `dotted` = unknown / not available. */
export function Note({ children, tone = 'plain', title, n }: { children: ReactNode; tone?: 'plain' | 'signal' | 'dotted' | 'good' | 'bad' | 'info'; title?: string; n?: number }) {
  const { g } = useTheme();
  const conf = {
    plain: { bg: g.fill, edge: 'transparent', icon: 'info' as IconName, ic: g.text2 },
    signal: { bg: g.warnBg, edge: g.warnEdge, icon: 'alert' as IconName, ic: g.warn },
    dotted: { bg: g.fill, edge: g.hair, icon: 'clock' as IconName, ic: g.text3 },
    good: { bg: g.goodBg, edge: 'transparent', icon: 'check' as IconName, ic: g.good },
    bad: { bg: g.badBg, edge: 'transparent', icon: 'alert' as IconName, ic: g.bad },
    info: { bg: g.infoBg, edge: 'transparent', icon: 'info' as IconName, ic: g.info },
  }[tone];
  return (
    <View style={{ flexDirection: 'row', gap: space[3], backgroundColor: conf.bg, borderRadius: radius.md, padding: space[3] + 2, borderWidth: StyleSheet.hairlineWidth * 2, borderColor: conf.edge }}>
      <View style={{ paddingTop: 1 }}>{tone === 'signal' && n !== undefined ? <Marker n={n} size={20} /> : <Icon name={conf.icon} size={18} color={conf.ic} />}</View>
      <View style={{ flex: 1, gap: 4 }}>
        {title ? <Text style={[gType('headline'), { color: g.text, fontSize: 15 }]}>{title}</Text> : null}
        {typeof children === 'string' ? <Text style={[gType('callout'), { color: g.text2 }]}>{children}</Text> : children}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Controls

export function Btn({ label, onPress, kind = 'primary', disabled, hint, accessibilityHint, keyCap, style, icon, busy, size = 'md' }: { label: string; onPress?: () => void; kind?: 'primary' | 'secondary' | 'quiet' | 'signal'; disabled?: boolean; hint?: string; accessibilityHint?: string; keyCap?: string; style?: StyleProp<ViewStyle>; icon?: IconName; busy?: boolean; size?: 'sm' | 'md' | 'lg' }) {
  const { g } = useTheme();
  const off = !!disabled || !!busy;
  const fg = disabled ? g.text3 : kind === 'primary' ? g.onAccent : kind === 'signal' ? '#111113' : g.text;
  const h = size === 'sm' ? 38 : size === 'lg' ? 56 : hint ? undefined : 50;
  const content = (
    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: hint ? 'space-between' : 'center', gap: space[3], minHeight: h ?? target.min + 12, paddingHorizontal: kind === 'quiet' ? space[2] : space[4], paddingVertical: hint ? space[3] : 0 }}>
      {icon && !hint ? <Icon name={icon} size={18} color={fg} strokeWidth={2} /> : null}
      <View style={{ flexShrink: 1, gap: 2, alignItems: hint ? 'flex-start' : 'center' }}>
        <Text style={[gType('headline'), { color: fg, fontSize: size === 'sm' ? 14 : size === 'lg' ? 17 : 15.5, letterSpacing: -0.15 }]}>{busy ? `${label}` : label}</Text>
        {hint ? <Text style={[gType('label'), { color: fg, opacity: 0.78, fontWeight: '400', fontSize: 12.5, lineHeight: 17 }]}>{hint}</Text> : null}
      </View>
      {busy ? <Spinner color={fg} /> : hint ? <Icon name={icon ?? 'chevron'} size={18} color={fg} /> : keyCap ? <Text style={[gType('micro'), { color: fg }]}>{keyCap}</Text> : null}
    </View>
  );
  const surface =
    kind === 'secondary' && !disabled ? (
      <Glass level="base" r={radius.md} flat style={{ boxShadow: `inset 0 0 0 1px ${g.hairStrong}` } as ViewStyle}>
        {content}
      </Glass>
    ) : (
      <View style={{ borderRadius: radius.md, backgroundColor: disabled ? (kind === 'quiet' ? 'transparent' : g.fill2) : kind === 'primary' ? g.accent : kind === 'signal' ? g.signal : 'transparent', boxShadow: !disabled && kind === 'primary' ? '0 1px 2px rgba(0,0,0,0.12), 0 6px 16px -6px rgba(0,0,0,0.3)' : undefined } as ViewStyle}>
        {content}
      </View>
    );
  return (
    <PressScale
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: off, busy: !!busy }}
      {...(accessibilityHint || hint ? { accessibilityHint: accessibilityHint ?? hint } : {})}
      disabled={off}
      onPress={() => {
        tap();
        onPress?.();
      }}
      style={style}
    >
      {surface}
    </PressScale>
  );
}

export function Spinner({ color, size = 18 }: { color?: string; size?: number }) {
  const { g } = useTheme();
  const ok = useMotionOK();
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!ok) return;
    const loop = Animated.loop(Animated.timing(v, { toValue: 1, duration: 700, easing: (t) => t, useNativeDriver: true }));
    loop.start();
    return () => loop.stop();
  }, [ok]); // eslint-disable-line react-hooks/exhaustive-deps
  const c = color ?? g.text;
  return <Animated.View accessibilityLabel="Working" style={{ width: size, height: size, borderRadius: size / 2, borderWidth: 2, borderColor: c, borderTopColor: 'transparent', opacity: 0.85, transform: [{ rotate: v.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] }} />;
}

export function Field({ label, hint, error, mono = true, ...rest }: TextInputProps & { label: string; hint?: string; error?: string | null; mono?: boolean }) {
  const { g } = useTheme();
  const [focus, setFocus] = useState(false);
  return (
    <View style={{ gap: 7 }}>
      <Text style={[gType('label'), { color: g.text, fontSize: 13 }]}>{sentence(label)}</Text>
      <TextInput
        placeholderTextColor={g.text3}
        autoCorrect={false}
        autoCapitalize="none"
        spellCheck={false}
        {...rest}
        onFocus={(e) => { setFocus(true); rest.onFocus?.(e); }}
        onBlur={(e) => { setFocus(false); rest.onBlur?.(e); }}
        accessibilityLabel={label}
        style={[mono ? gType('data') : gType('body'), { fontSize: mono ? 15 : 16, lineHeight: undefined, color: g.text, backgroundColor: g.glassStrong, borderWidth: 1, borderColor: error ? g.bad : focus ? g.text : g.hair, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, minHeight: 50, boxShadow: error ? `0 0 0 3px ${g.badBg}` : focus ? `0 0 0 4px ${g.fill2}` : 'inset 0 1px 2px rgba(0,0,0,0.03)' } as ViewStyle, Platform.OS === 'web' ? ({ outlineStyle: 'none' } as object) : null, rest.style]}
      />
      {error ? (
        <View style={{ flexDirection: 'row', gap: space[2], alignItems: 'flex-start' }}>
          <View style={{ backgroundColor: g.bad, borderRadius: 5, paddingHorizontal: 6, paddingVertical: 3, marginTop: 1 }}>
            <Text style={[gType('micro'), { color: '#fff', fontSize: 9.5 }]}>FIX</Text>
          </View>
          <Text style={[gType('callout'), { color: g.bad, flex: 1, fontSize: 13 }]}>{error}</Text>
        </View>
      ) : hint ? (
        <Text style={[gType('label'), { color: g.text2, fontWeight: '400', fontSize: 12.5, lineHeight: 17 }]}>{hint}</Text>
      ) : null}
    </View>
  );
}

/** Big amount input (swap/send): large tabular figure, token pill (logo by address via `token`), optional Max. */
export function AmountInput({ value, onChange, symbol, token, onMax, sub, error, label, editable = true, onSymbol }: { value: string; onChange?: (v: string) => void; symbol: string; token?: Omit<TokenIconProps, 'symbol' | 'size'>; onMax?: () => void; sub?: string; error?: string | null; label?: string; editable?: boolean; onSymbol?: () => void }) {
  const { g } = useTheme();
  return (
    <View style={{ gap: 6 }}>
      {label ? <Text style={[gType('label'), { color: g.text2, fontSize: 13 }]}>{label}</Text> : null}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2] }}>
        <TextInput
          value={value}
          onChangeText={onChange}
          editable={editable}
          keyboardType="decimal-pad"
          placeholder="0"
          placeholderTextColor={g.text3}
          accessibilityLabel={label ?? `Amount in ${symbol}`}
          style={[gType('hero'), { flex: 1, fontSize: 34, lineHeight: 40, color: error ? g.bad : g.text, padding: 0, letterSpacing: -1 }, Platform.OS === 'web' ? ({ outlineStyle: 'none', minWidth: 0 } as object) : null]}
        />
        <Pressable onPress={onSymbol} disabled={!onSymbol} accessibilityRole={onSymbol ? 'button' : undefined} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: g.glassStrong, borderRadius: 999, paddingLeft: 6, paddingRight: onSymbol ? 8 : 12, paddingVertical: 6, boxShadow: `inset 0 0 0 1px ${g.hair}` } as ViewStyle}>
          <TokenIcon symbol={symbol} {...token} size={24} />
          <Text style={[gType('headline'), { color: g.text, fontSize: 15 }]}>{symbol}</Text>
          {onSymbol ? <View style={{ transform: [{ rotate: '90deg' }] }}><Icon name="chevron" size={14} color={g.text2} /></View> : null}
        </Pressable>
      </View>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', minHeight: 26 }}>
        <Text style={[gType('label'), { color: error ? g.bad : g.text2, fontWeight: '500', flex: 1 }]}>{error ?? sub ?? ' '}</Text>
        {onMax ? (
          <Pressable onPress={() => { tap(); onMax(); }} accessibilityRole="button" accessibilityLabel="Use maximum" style={{ backgroundColor: g.fill2, borderRadius: 999, paddingHorizontal: 12, height: 26, justifyContent: 'center' }}>
            <Text style={[gType('label'), { color: g.text }]}>Max</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

/** iOS-style switch row. */
export function Toggle({ label, value, onChange, hint, disabled }: { label: string; value: boolean; onChange: (v: boolean) => void; hint?: string; disabled?: boolean }) {
  const { g } = useTheme();
  const ok = useMotionOK();
  const x = useRef(new Animated.Value(value ? 1 : 0)).current;
  useEffect(() => {
    if (!ok) return x.setValue(value ? 1 : 0);
    Animated.timing(x, { toValue: value ? 1 : 0, duration: motion.dur, easing: ease.spring, useNativeDriver: false }).start();
  }, [value, ok]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled: !!disabled }}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={() => {
        tap();
        onChange(!value);
      }}
      style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: space[2] + 2, opacity: disabled ? 0.5 : 1, gap: space[3] }}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[gType('body'), { color: g.text, fontWeight: '600', fontSize: 14.5 }]}>{label}</Text>
        {hint ? <Text style={[gType('label'), { color: g.text2, fontWeight: '400', fontSize: 12.5, lineHeight: 17 }]}>{hint}</Text> : null}
      </View>
      <Animated.View style={{ width: 51, height: 31, borderRadius: 16, backgroundColor: x.interpolate({ inputRange: [0, 1], outputRange: [g.fill2, g.good] }), boxShadow: value ? undefined : `inset 0 0 0 1px ${g.hair}` } as object}>
        <Animated.View style={{ position: 'absolute', top: 2, left: 2, width: 27, height: 27, borderRadius: 14, backgroundColor: '#fff', boxShadow: '0 2px 6px rgba(0,0,0,0.18), 0 0 0 0.5px rgba(0,0,0,0.06)', transform: [{ translateX: x.interpolate({ inputRange: [0, 1], outputRange: [0, 20] }) }] } as object} />
      </Animated.View>
    </Pressable>
  );
}

/** Segmented control. Wraps to several rows when the options don't fit. */
export function Choice<K extends string>({ options, value, onChange, label }: { options: readonly { key: K; label: string }[]; value: K; onChange: (k: K) => void; label: string }) {
  const { g } = useTheme();
  const long = options.length > 4 || options.some((o) => o.label.length > 16);
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ flexDirection: 'row', flexWrap: long ? 'wrap' : 'nowrap', gap: 3, backgroundColor: g.fill2, borderRadius: radius.md, padding: 3 }}>
      {options.map((o) => {
        const on = o.key === value;
        return (
          <Pressable
            key={o.key}
            accessibilityRole="radio"
            accessibilityState={{ selected: on }}
            onPress={() => {
              tap();
              onChange(o.key);
            }}
            style={{ flexGrow: 1, flexBasis: long ? '45%' : 0, minHeight: 36, borderRadius: radius.md - 3, justifyContent: 'center', alignItems: 'center', paddingHorizontal: space[2], paddingVertical: 6, backgroundColor: on ? g.glassStrong : 'transparent', boxShadow: on ? '0 1px 2px rgba(0,0,0,0.08), 0 3px 10px -4px rgba(0,0,0,0.18)' : undefined } as ViewStyle}
          >
            <Text numberOfLines={2} style={[gType('label'), { color: on ? g.text : g.text2, fontSize: 13, textAlign: 'center' }]}>
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Address in groups of four, start and end emphasised (lookalike defence). Never truncated. */
export function AddressBlock({ address, label }: { address: string; label?: string }) {
  const { g } = useTheme();
  const groups: string[] = [];
  for (let i = 2; i < address.length; i += 4) groups.push(address.slice(i, i + 4));
  const cell = (s: string, i: number, n: number) => (
    <Text key={i} style={[gType('data'), { fontSize: 15, lineHeight: 22, color: i === 0 || i === n - 1 ? g.text : g.text2, fontWeight: i === 0 || i === n - 1 ? '700' : '500' }]}>
      {s}
      {i < n - 1 ? ' ' : ''}
    </Text>
  );
  return (
    <View style={{ gap: 6 }} accessibilityLabel={`${label ? `${label}: ` : ''}${address}`}>
      {label ? <Text style={[gType('label'), { color: g.text2 }]}>{sentence(label)}</Text> : null}
      <View style={{ backgroundColor: g.fill, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 10 }}>
        <Text selectable>
          <Text style={[gType('data'), { fontSize: 15, lineHeight: 22, color: g.text3 }]}>0x </Text>
          {groups.slice(0, 5).map((s, i) => cell(s, i, groups.length))}
        </Text>
        <Text selectable>
          <Text style={[gType('data'), { fontSize: 15, lineHeight: 22, color: 'transparent' }]}>0x </Text>
          {groups.slice(5).map((s, i) => cell(s, i + 5, groups.length))}
        </Text>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Lists and states

/** Tappable list row with icon tile, title, subtitle and a right slot (or chevron). */
export function ListItem({ icon, title, subtitle, right, below, onPress, last, tint, accessibilityLabel }: { icon?: IconName; title: string; subtitle?: string; right?: ReactNode; below?: ReactNode; onPress?: () => void; last?: boolean; tint?: string; accessibilityLabel?: string }) {
  const { g } = useTheme();
  const body = (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3], paddingVertical: 11 }}>
      {icon ? (
        <View style={{ width: 36, height: 36, borderRadius: 11, alignItems: 'center', justifyContent: 'center', backgroundColor: tint ?? g.fill2 }}>
          <Icon name={icon} size={19} color={g.text} />
        </View>
      ) : null}
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[gType('headline'), { color: g.text, fontSize: 15.5 }]} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={[gType('label'), { color: g.text2, fontWeight: '400', fontSize: 12.5, lineHeight: 17 }]} numberOfLines={3}>
            {subtitle}
          </Text>
        ) : null}
        {below ? <View style={{ marginTop: 4 }}>{below}</View> : null}
      </View>
      {right}
      {onPress ? <Icon name="chevron" size={16} color={g.text3} /> : null}
    </View>
  );
  return (
    <View>
      {onPress ? (
        <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? `${title}${subtitle ? `. ${subtitle}` : ''}`} onPress={() => { tap(); onPress(); }} style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}>
          {body}
        </Pressable>
      ) : (
        body
      )}
      {last ? null : <Hair inset={icon ? 48 : 0} />}
    </View>
  );
}

export function EmptyState({ icon = 'sparkle', title, body, action, onAction }: { icon?: IconName; title: string; body?: string; action?: string; onAction?: () => void }) {
  const { g } = useTheme();
  return (
    <Card style={{ alignItems: 'center', paddingVertical: space[6], gap: space[2] }}>
      <View style={{ width: 52, height: 52, borderRadius: 18, backgroundColor: g.fill2, alignItems: 'center', justifyContent: 'center', marginBottom: 4 }}>
        <Icon name={icon} size={24} color={g.text2} />
      </View>
      <Text style={[gType('headline'), { color: g.text, textAlign: 'center' }]}>{title}</Text>
      {body ? <Text style={[gType('callout'), { color: g.text2, textAlign: 'center', maxWidth: 300 }]}>{body}</Text> : null}
      {action ? <Btn kind="secondary" size="sm" label={action} onPress={onAction} style={{ marginTop: space[2] }} /> : null}
    </Card>
  );
}

export function ErrorState({ title = 'Could not load', body, onRetry }: { title?: string; body?: string; onRetry?: () => void }) {
  const { g } = useTheme();
  return (
    <Card tone="bad" style={{ gap: space[2] }}>
      <View style={{ flexDirection: 'row', gap: space[2], alignItems: 'center' }}>
        <Icon name="alert" size={18} color={g.bad} />
        <Text style={[gType('headline'), { color: g.text, flex: 1 }]}>{title}</Text>
        {onRetry ? <Btn kind="quiet" size="sm" label="Try again" onPress={onRetry} /> : null}
      </View>
      {body ? <Text selectable style={[gType('callout'), { color: g.text2 }]}>{body}</Text> : null}
      <Text style={[gType('label'), { color: g.text3, fontWeight: '400' }]}>Nothing is shown as zero when a read fails.</Text>
    </Card>
  );
}

export function LoadingRows({ rows = 3 }: { rows?: number }) {
  return (
    <Card style={{ gap: space[4] }}>
      {Array.from({ length: rows }, (_, i) => (
        <View key={i} style={{ flexDirection: 'row', gap: space[3], alignItems: 'center' }}>
          <Shimmer width={36} height={36} radius={18} />
          <View style={{ flex: 1, gap: 7 }}>
            <Shimmer width="55%" height={12} />
            <Shimmer width="35%" height={10} />
          </View>
          <Shimmer width={60} height={12} />
        </View>
      ))}
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Sheet

/** Bottom sheet over a dimmed, slightly blurred page. Used for reviews and confirmations. */
export function Sheet({ visible, onClose, title, children, footer }: { visible: boolean; onClose: () => void; title?: string; children: ReactNode; footer?: ReactNode }) {
  const { g } = useTheme();
  const insets = useSafeAreaInsets();
  const ok = useMotionOK();
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (visible) Animated.timing(v, { toValue: 1, duration: ok ? motion.dur + 80 : 0, easing: ease.spring, useNativeDriver: true }).start();
    else v.setValue(0);
  }, [visible, ok]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Modal visible={visible} transparent animationType="none" onRequestClose={onClose} statusBarTranslucent>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, justifyContent: 'flex-end' }}>
        <Animated.View style={[StyleSheet.absoluteFill, { opacity: v }]}>
          <Pressable accessibilityLabel="Close" style={[StyleSheet.absoluteFill, { backgroundColor: g.scrim }]} onPress={onClose} />
        </Animated.View>
        <Animated.View style={{ transform: [{ translateY: v.interpolate({ inputRange: [0, 1], outputRange: [600, 0] }) }], maxHeight: '92%', paddingHorizontal: 8, paddingBottom: Math.max(insets.bottom, 8) }}>
          <Glass level="strong" elevated blurAmount="strong" r={radius.sheet} style={{ overflow: 'hidden', maxHeight: '100%' }}>
            <View style={{ alignItems: 'center', paddingTop: 8 }}>
              <View style={{ width: 38, height: 5, borderRadius: 3, backgroundColor: g.hairStrong }} />
            </View>
            {title ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: space[5], paddingTop: space[3], paddingBottom: space[2] }}>
                <Text style={[gType('title'), { color: g.text, flex: 1, fontSize: 22 }]} accessibilityRole="header">
                  {title}
                </Text>
                <IconButton icon="close" label="Close" size={32} onPress={onClose} />
              </View>
            ) : null}
            <ScrollView contentContainerStyle={{ paddingHorizontal: space[5], paddingBottom: space[4], gap: space[3] }} keyboardShouldPersistTaps="handled">
              {children}
            </ScrollView>
            {footer ? <View style={{ paddingHorizontal: space[5], paddingBottom: space[4], paddingTop: space[2], gap: space[2] }}>{footer}</View> : null}
          </Glass>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/** Hold-to-confirm button: the action fires only after a deliberate 0.9 s press (prevents accidental signing). */
export function HoldButton({ label, onConfirm, disabled, holdingLabel = 'Keep holding…', icon = 'key' }: { label: string; onConfirm: () => void; disabled?: boolean; holdingLabel?: string; icon?: IconName }) {
  const { g } = useTheme();
  const p = useRef(new Animated.Value(0)).current;
  const [holding, setHolding] = useState(false);
  const anim = useRef<Animated.CompositeAnimation | null>(null);
  const start = () => {
    if (disabled) return;
    tap();
    setHolding(true);
    anim.current = Animated.timing(p, { toValue: 1, duration: 900, easing: (t) => t, useNativeDriver: false });
    anim.current.start(({ finished }) => {
      setHolding(false);
      if (finished) {
        p.setValue(0);
        onConfirm();
      }
    });
  };
  const stop = () => {
    anim.current?.stop();
    setHolding(false);
    Animated.timing(p, { toValue: 0, duration: 160, useNativeDriver: false }).start();
  };
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityHint="Press and hold to confirm" accessibilityState={{ disabled: !!disabled }} onPressIn={start} onPressOut={stop} onLongPress={() => undefined} delayLongPress={5000} disabled={disabled} onAccessibilityTap={onConfirm}>
      <View style={{ height: 56, borderRadius: radius.md, backgroundColor: disabled ? g.fill2 : g.accent, overflow: 'hidden', justifyContent: 'center', alignItems: 'center' }}>
        <Animated.View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: g.good, opacity: 0.9, width: p.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }) }} />
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Icon name={icon} size={18} color={disabled ? g.text3 : g.onAccent} strokeWidth={2} />
          <Text style={[gType('headline'), { color: disabled ? g.text3 : g.onAccent }]}>{holding ? holdingLabel : label}</Text>
        </View>
      </View>
    </Pressable>
  );
}

/** Small stat block: caption over a tabular value. */
export function Stat({ label, value, sub, align = 'left' }: { label: string; value: string; sub?: string; align?: 'left' | 'right' }) {
  const { g } = useTheme();
  return (
    <View style={{ gap: 2, alignItems: align === 'right' ? 'flex-end' : 'flex-start' }}>
      <Text style={[gType('label'), { color: g.text2, fontWeight: '500' }]}>{label}</Text>
      <Text style={[gType('headline'), { color: g.text, fontSize: 17 }]}>{value}</Text>
      {sub ? <Text style={[gType('label'), { color: g.text3, fontWeight: '400' }]}>{sub}</Text> : null}
    </View>
  );
}
