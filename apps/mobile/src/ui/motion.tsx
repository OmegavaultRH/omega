/**
 * Glass motion on the React Native Animated API (native driver where possible). Reanimated is not a declared
 * dependency of this app (it is only a transitive peer of expo-router), so nothing here relies on worklets.
 *
 * Rules: motion is decoration, never information. Every animation is skipped when the phone's Reduce Motion is on
 * or the user switched Motion off in Settings; the end state is always rendered.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Animated, Easing, Pressable, StyleSheet, View, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';
import Svg, { G, Path } from 'react-native-svg';
import { OMEGA_MARK_ORDER, OMEGA_MARK_PATHS, OMEGA_MARK_TRANSFORM, OMEGA_MARK_VIEWBOX, OMEGA_MARK_ASPECT } from '@omega/design/glass/mark';
import { motion } from '../../theme/glass';
import { useApp } from '../state/store';
import { useTheme } from '../theme';

export const ease = {
  spring: Easing.bezier(...motion.spring),
  out: Easing.bezier(...motion.out),
};

let systemReduce = false;
AccessibilityInfo.isReduceMotionEnabled?.()
  .then((v) => {
    systemReduce = v;
  })
  .catch(() => undefined);

/** True when animations may run (app setting AND the system setting). */
export function useMotionOK(): boolean {
  const pref = useApp((s) => s.prefs.motion);
  const [reduce, setReduce] = useState(systemReduce);
  useEffect(() => {
    const sub = AccessibilityInfo.addEventListener?.('reduceMotionChanged', setReduce);
    AccessibilityInfo.isReduceMotionEnabled?.().then(setReduce).catch(() => undefined);
    return () => sub?.remove?.();
  }, []);
  return pref && !reduce;
}

const native = true;

/** Rise in: fade + 10 px lift + tiny scale, staggered by `index`. */
export function Rise({ children, index = 0, delay = 0, style, distance = 10 }: { children: ReactNode; index?: number; delay?: number; style?: StyleProp<ViewStyle>; distance?: number }) {
  const ok = useMotionOK();
  const v = useRef(new Animated.Value(ok ? 0 : 1)).current;
  useEffect(() => {
    if (!ok) return v.setValue(1);
    Animated.timing(v, { toValue: 1, duration: motion.dur + 120, delay: delay + index * motion.listStagger, easing: ease.spring, useNativeDriver: native }).start();
  }, [ok]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Animated.View
      style={[
        style,
        {
          opacity: v,
          transform: [{ translateY: v.interpolate({ inputRange: [0, 1], outputRange: [distance, 0] }) }, { scale: v.interpolate({ inputRange: [0, 1], outputRange: [0.985, 1] }) }],
        },
      ]}
    >
      {children}
    </Animated.View>
  );
}

const OUTER_KEYS = new Set(['flex', 'flexGrow', 'flexShrink', 'flexBasis', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'alignSelf', 'margin', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight', 'marginHorizontal', 'marginVertical', 'position', 'top', 'left', 'right', 'bottom', 'zIndex']);

/** Pressable that scales down slightly while pressed (the Glass "press" feel). Sizing styles go on the touch target. */
export function PressScale({ children, style, scaleTo = 0.97, ...rest }: PressableProps & { children: ReactNode; style?: StyleProp<ViewStyle>; scaleTo?: number }) {
  const ok = useMotionOK();
  const s = useRef(new Animated.Value(1)).current;
  const to = (v: number) => ok && Animated.timing(s, { toValue: v, duration: motion.durFast, easing: ease.out, useNativeDriver: native }).start();
  const flat = (StyleSheet.flatten(style) ?? {}) as Record<string, unknown>;
  const outer: Record<string, unknown> = {};
  const inner: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(flat)) (OUTER_KEYS.has(k) ? outer : inner)[k] = v;
  return (
    <Pressable {...rest} style={outer as ViewStyle} onPressIn={(e) => { to(scaleTo); rest.onPressIn?.(e); }} onPressOut={(e) => { to(1); rest.onPressOut?.(e); }}>
      <Animated.View style={[inner as ViewStyle, { flexGrow: 1, transform: [{ scale: s }] }]}>{children}</Animated.View>
    </Pressable>
  );
}

/** Live indicator: a dot with a breathing halo. `tone` picks the Glass role. */
export function Pulse({ color, size = 8, active = true }: { color?: string; size?: number; active?: boolean }) {
  const { g } = useTheme();
  const ok = useMotionOK();
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!ok || !active) return;
    const loop = Animated.loop(Animated.timing(v, { toValue: 1, duration: 1600, easing: Easing.out(Easing.quad), useNativeDriver: native }));
    loop.start();
    return () => loop.stop();
  }, [ok, active]); // eslint-disable-line react-hooks/exhaustive-deps
  const col = color ?? g.live;
  return (
    <View style={{ width: size * 2.2, height: size * 2.2, alignItems: 'center', justifyContent: 'center' }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {ok && active ? (
        <Animated.View style={{ position: 'absolute', width: size * 2.2, height: size * 2.2, borderRadius: size * 1.1, backgroundColor: col, opacity: v.interpolate({ inputRange: [0, 1], outputRange: [0.35, 0] }), transform: [{ scale: v.interpolate({ inputRange: [0, 1], outputRange: [0.5, 1.2] }) }] }} />
      ) : null}
      <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: col }} />
    </View>
  );
}

/** Loading placeholder: a soft glass bar with a moving sheen. */
export function Shimmer({ width = '100%', height = 14, radius = 7, style }: { width?: number | `${number}%`; height?: number; radius?: number; style?: StyleProp<ViewStyle> }) {
  const { g } = useTheme();
  const ok = useMotionOK();
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!ok) return;
    const loop = Animated.loop(Animated.timing(v, { toValue: 1, duration: 1400, easing: Easing.inOut(Easing.quad), useNativeDriver: native }));
    loop.start();
    return () => loop.stop();
  }, [ok]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <View style={[{ width, height, borderRadius: radius, backgroundColor: g.fill2, overflow: 'hidden' }, style]} accessibilityLabel="Loading">
      {ok ? <Animated.View style={{ position: 'absolute', top: 0, bottom: 0, width: 80, backgroundColor: g.fill, opacity: 0.9, transform: [{ translateX: v.interpolate({ inputRange: [0, 1], outputRange: [-80, 360] }) }] }} /> : null}
    </View>
  );
}

/** Counts a number up when it first appears (balances). Text is always the final string for screen readers. */
export function useCountUp(target: number, enabled: boolean, ms = 700): number {
  const [v, setV] = useState(enabled ? 0 : target);
  useEffect(() => {
    if (!enabled || !Number.isFinite(target)) return setV(target);
    let raf = 0;
    const t0 = Date.now();
    const step = () => {
      const p = Math.min(1, (Date.now() - t0) / ms);
      const e = 1 - Math.pow(1 - p, 3);
      setV(target * e);
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, enabled, ms]);
  return v;
}

const AnimatedPath = Animated.createAnimatedComponent(Path);

/**
 * The official block Ω. `assemble` plays the block-assembly motion: each block drops into place after
 * `blockStagger × order` ms (top-left first). Static otherwise. Always one flat colour.
 */
export function OmegaBlocks({ size = 28, color, assemble = false, opacity = 1, onDone }: { size?: number; color?: string; assemble?: boolean; opacity?: number; onDone?: () => void }) {
  const { g } = useTheme();
  const ok = useMotionOK() && assemble;
  const vals = useRef(OMEGA_MARK_PATHS.map(() => new Animated.Value(ok ? 0 : 1))).current;
  useEffect(() => {
    if (!ok) {
      vals.forEach((v) => v.setValue(1));
      return;
    }
    const anims = vals.map((v, i) => Animated.timing(v, { toValue: 1, duration: 520, delay: (OMEGA_MARK_ORDER[i] ?? 0) * motion.blockStagger * 3, easing: ease.spring, useNativeDriver: false }));
    Animated.parallel(anims).start(() => onDone?.());
  }, [ok]); // eslint-disable-line react-hooks/exhaustive-deps
  const w = size * OMEGA_MARK_ASPECT;
  const fill = color ?? g.text;
  return (
    <View style={{ width: w, height: size }} accessible accessibilityLabel="OMEGA">
    <Svg width={w} height={size} viewBox={OMEGA_MARK_VIEWBOX} opacity={opacity}>
      <G transform={OMEGA_MARK_TRANSFORM}>
        {OMEGA_MARK_PATHS.map((d, i) =>
          ok ? (
            <AnimatedPath key={i} d={d} fill={fill} opacity={vals[i]} translateY={vals[i]!.interpolate({ inputRange: [0, 1], outputRange: [900, 0] })} />
          ) : (
            <Path key={i} d={d} fill={fill} />
          ),
        )}
      </G>
    </Svg>
    </View>
  );
}
