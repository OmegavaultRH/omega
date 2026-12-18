/**
 * Glass surfaces and the page backdrop.
 *
 *  - Backdrop: page colour, three soft light pools, a fine technical grid and the official Ω as a near-invisible
 *    watermark that drifts very slowly (60 s period). Painted ONCE behind the navigator.
 *  - Glass: a frosted layer. iOS: expo-blur (UIVisualEffectView). Android: expo-blur with the Dimezis blur method,
 *    targeting the backdrop (BlurTargetView), so cards blur the light pools and the watermark. Web preview: CSS
 *    backdrop-filter. The Glass colour from the tokens is always painted on top, so the result reads the same
 *    even where a platform falls back to no blur.
 */
import { createContext, useContext, useEffect, useRef, type ComponentRef, type ReactNode, type RefObject } from 'react';
import { Animated, Easing, Platform, StyleSheet, useWindowDimensions, View, type StyleProp, type ViewStyle } from 'react-native';
import { BlurView, BlurTargetView } from 'expo-blur';
import Svg, { Defs, G, Path, Pattern, RadialGradient, Rect, Stop, Circle } from 'react-native-svg';
import { OMEGA_MARK_PATHS, OMEGA_MARK_TRANSFORM, OMEGA_MARK_VIEWBOX, OMEGA_MARK_ASPECT } from '@omega/design/glass/mark';
import { blur, blurTint, motion } from '../../theme/glass';
import { radius, useTheme } from '../theme';
import { useMotionOK } from './motion';

type TargetRef = RefObject<ComponentRef<typeof View> | null>;
const BlurTargetCtx = createContext<TargetRef | null>(null);

export type GlassLevel = 'weak' | 'base' | 'strong';

/**
 * Frosted layer. `level` picks glassWeak/glass/glassStrong; `elevated` uses the large shadow (hero, sheets, tab bar).
 * Children are laid out inside `style` (padding etc.). `tone` tints the glass for warnings/errors.
 */
export function Glass({ children, style, level = 'base', elevated, flat, r = radius.lg, tone, blurAmount = 'layer', pointerEvents }: { children?: ReactNode; style?: StyleProp<ViewStyle>; level?: GlassLevel; elevated?: boolean; flat?: boolean; r?: number; tone?: 'warn' | 'bad' | 'good' | 'info'; blurAmount?: 'layer' | 'strong'; pointerEvents?: ViewStyle['pointerEvents'] }) {
  const { g, d, name } = useTheme();
  const target = useContext(BlurTargetCtx);
  const fill = level === 'weak' ? g.glassWeak : level === 'strong' ? g.glassStrong : g.glass;
  const tint = tone === 'warn' ? g.warnBg : tone === 'bad' ? g.badBg : tone === 'good' ? g.goodBg : tone === 'info' ? g.infoBg : null;
  const edge = tone === 'warn' ? g.warnEdge : tone === 'bad' ? g.badBg : g.edge;
  const b = blurAmount === 'strong' ? blur.strong : blur.layer;
  return (
    <View style={[{ borderRadius: r, boxShadow: flat ? d.flat : elevated ? d.raised : d.card } as ViewStyle, style]} pointerEvents={pointerEvents}>
      <View style={[StyleSheet.absoluteFill, { borderRadius: r, overflow: 'hidden' }]} pointerEvents="none">
        {Platform.OS === 'web' ? (
          <View style={[StyleSheet.absoluteFill, { backdropFilter: b.css, WebkitBackdropFilter: b.css } as ViewStyle]} />
        ) : Platform.OS === 'android' ? (
          target ? <BlurView style={StyleSheet.absoluteFill} intensity={b.intensity} tint={blurTint[name]} blurMethod="dimezisBlurViewSdk31Plus" blurTarget={target} /> : null
        ) : (
          <BlurView style={StyleSheet.absoluteFill} intensity={b.intensity} tint={blurTint[name]} />
        )}
        <View style={[StyleSheet.absoluteFill, { backgroundColor: fill }]} />
        {tint ? <View style={[StyleSheet.absoluteFill, { backgroundColor: tint }]} /> : null}
      </View>
      <View style={[StyleSheet.absoluteFill, { borderRadius: r, borderWidth: StyleSheet.hairlineWidth * (Platform.OS === 'web' ? 2 : 1.5), borderColor: edge }]} pointerEvents="none" />
      {children}
    </View>
  );
}

/** The page backdrop. Wrap the whole navigator: children render above it. */
export function Backdrop({ children }: { children: ReactNode }) {
  const { g } = useTheme();
  const ref = useRef<ComponentRef<typeof View>>(null);
  const layer = (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: g.bg }]} pointerEvents="none">
      <Field />
      <Watermark />
    </View>
  );
  return (
    <BlurTargetCtx.Provider value={ref}>
      <View style={{ flex: 1, backgroundColor: g.bg }}>
        {Platform.OS === 'android' ? (
          <BlurTargetView ref={ref} style={StyleSheet.absoluteFill} pointerEvents="none">
            {layer}
          </BlurTargetView>
        ) : (
          layer
        )}
        {children}
      </View>
    </BlurTargetCtx.Provider>
  );
}

/** Light pools + fine grid. Static SVG (cheap: painted once). */
function Field() {
  const { g, dark } = useTheme();
  const { width, height } = useWindowDimensions();
  const cell = 22;
  return (
    <Svg width={width} height={height} style={StyleSheet.absoluteFill}>
      <Defs>
        <RadialGradient id="fa" cx="0.12" cy="0.08" r="0.75" fx="0.12" fy="0.08">
          <Stop offset="0" stopColor={g.fieldA} stopOpacity={1} />
          <Stop offset="1" stopColor={g.fieldA} stopOpacity={0} />
        </RadialGradient>
        <RadialGradient id="fb" cx="1" cy="0.42" r="0.7" fx="1" fy="0.42">
          <Stop offset="0" stopColor={g.fieldB} stopOpacity={1} />
          <Stop offset="1" stopColor={g.fieldB} stopOpacity={0} />
        </RadialGradient>
        <RadialGradient id="fc" cx="0.3" cy="1" r="0.7" fx="0.3" fy="1">
          <Stop offset="0" stopColor={g.fieldC} stopOpacity={1} />
          <Stop offset="1" stopColor={g.fieldC} stopOpacity={0} />
        </RadialGradient>
        <Pattern id="grid" patternUnits="userSpaceOnUse" width={cell} height={cell}>
          <Circle cx={cell / 2} cy={cell / 2} r={dark ? 0.7 : 0.8} fill={g.grid} />
        </Pattern>
      </Defs>
      <Rect x="0" y="0" width={width} height={height} fill="url(#fa)" />
      <Rect x="0" y="0" width={width} height={height} fill="url(#fb)" />
      <Rect x="0" y="0" width={width} height={height} fill="url(#fc)" />
      <Rect x="0" y="0" width={width} height={height} fill="url(#grid)" />
    </Svg>
  );
}

/** The official Ω, very faint, centred slightly below the middle, drifting a few px over a minute. */
function Watermark() {
  const { g } = useTheme();
  const { width, height } = useWindowDimensions();
  const ok = useMotionOK();
  const t = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!ok) return;
    const loop = Animated.loop(Animated.timing(t, { toValue: 1, duration: motion.driftPeriod, easing: Easing.linear, useNativeDriver: true }));
    loop.start();
    return () => loop.stop();
  }, [ok]); // eslint-disable-line react-hooks/exhaustive-deps
  const w = Math.min(width * 1.12, 560);
  const h = w / OMEGA_MARK_ASPECT;
  const p = motion.parallax;
  return (
    <Animated.View
      style={{
        position: 'absolute',
        left: (width - w) / 2,
        top: height * 0.5 - h * 0.42,
        width: w,
        height: h,
        transform: [
          { translateX: t.interpolate({ inputRange: [0, 0.25, 0.5, 0.75, 1], outputRange: [0, p, 0, -p, 0] }) },
          { translateY: t.interpolate({ inputRange: [0, 0.25, 0.5, 0.75, 1], outputRange: [0, -p * 0.6, 0, p * 0.6, 0] }) },
        ],
      }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg width={w} height={h} viewBox={OMEGA_MARK_VIEWBOX}>
        <G transform={OMEGA_MARK_TRANSFORM}>
          {OMEGA_MARK_PATHS.map((d, i) => (
            <Path key={i} d={d} fill={g.mark} />
          ))}
        </G>
      </Svg>
    </Animated.View>
  );
}

/** Hairline used inside glass groups. */
export function Hair({ inset = 0, style }: { inset?: number; style?: StyleProp<ViewStyle> }) {
  const { g } = useTheme();
  return <View style={[{ height: StyleSheet.hairlineWidth * 2, backgroundColor: g.hair, marginLeft: inset }, style]} />;
}
