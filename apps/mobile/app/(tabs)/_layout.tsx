import { useEffect, useRef, useState } from 'react';
import { Animated, Pressable, Text, View, type LayoutChangeEvent } from 'react-native';
import { Tabs } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { ComponentProps } from 'react';
import { gType, radius, useTheme } from '../../src/theme';
import { Glass } from '../../src/ui/glass';
import { Icon } from '../../src/ui/icons';
import { ease, useMotionOK } from '../../src/ui/motion';
import { tap } from '../../src/platform/haptics';
import { useApp } from '../../src/state/store';
import { motion } from '../../theme/glass';
import { VISIBLE_TAB_ITEMS } from '../../src/lib/nav';

type BottomTabBarProps = Parameters<NonNullable<ComponentProps<typeof Tabs>['tabBar']>>[0];

/** Floating glass bar; the selected pill glides between tabs. */
function Bar({ state, navigateToTab }: BottomTabBarProps) {
  const { g } = useTheme();
  const insets = useSafeAreaInsets();
  const ok = useMotionOK();
  const [w, setW] = useState(0);
  // Only the tabs this build shows (the store build leaves out Privacy: src/lib/storeBuild.ts).
  const routes = state.routes.filter((r) => VISIBLE_TAB_ITEMS.some((t) => t.name === r.name));
  const index = routes.findIndex((r) => r.key === state.routes[state.index]?.key);
  const x = useRef(new Animated.Value(Math.max(0, index))).current;
  const attention = useApp((s) => s.mode === 'demo' && s.demoScenario === 'risk');
  useEffect(() => {
    if (index < 0) return;
    if (!ok) return x.setValue(index);
    Animated.timing(x, { toValue: index, duration: motion.dur, easing: ease.spring, useNativeDriver: true }).start();
  }, [index, ok]); // eslint-disable-line react-hooks/exhaustive-deps
  const n = routes.length;
  const cell = w / n;
  return (
    <View style={{ position: 'absolute', left: 10, right: 10, bottom: Math.max(insets.bottom - 6, 10) }} pointerEvents="box-none">
      <Glass level="strong" elevated blurAmount="strong" r={26} style={{ padding: 6 }}>
        <View accessibilityRole="tablist" style={{ flexDirection: 'row' }} onLayout={(e: LayoutChangeEvent) => setW(e.nativeEvent.layout.width)}>
          {w > 0 && index >= 0 ? <Animated.View pointerEvents="none" style={{ position: 'absolute', top: 0, bottom: 0, width: cell, borderRadius: radius.lg, backgroundColor: g.fill2, transform: [{ translateX: x.interpolate({ inputRange: [0, Math.max(1, n - 1)], outputRange: [0, cell * Math.max(1, n - 1)] }) }] }} /> : null}
          {routes.map((r, i) => {
            const focused = index === i;
            const item = VISIBLE_TAB_ITEMS.find((t) => t.name === r.name);
            const label = item?.label ?? r.name;
            return (
              <Pressable
                key={r.key}
                accessibilityRole="tab"
                accessibilityState={{ selected: focused }}
                accessibilityLabel={label}
                onPress={() => {
                  tap();
                  if (!focused) navigateToTab(r.key);
                }}
                style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 7, gap: 3, minHeight: 52 }}
              >
                <Icon name={item?.icon ?? 'more'} size={23} color={focused ? g.text : g.text3} strokeWidth={focused ? 1.9 : 1.6} />
                <Text style={[gType('label'), { fontSize: 10.5, color: focused ? g.text : g.text3 }]}>{label}</Text>
                {r.name === 'more' && attention ? <View style={{ position: 'absolute', top: 6, left: '58%', width: 8, height: 8, borderRadius: 4, backgroundColor: g.signal }} /> : null}
              </Pressable>
            );
          })}
        </View>
      </Glass>
    </View>
  );
}

export default function TabsLayout() {
  return (
    <Tabs tabBar={(p) => <Bar {...p} />} screenOptions={{ headerShown: false, sceneStyle: { backgroundColor: 'transparent' }, animation: 'fade' }}>
      <Tabs.Screen name="index" />
      <Tabs.Screen name="swap" />
      <Tabs.Screen name="move" />
      <Tabs.Screen name="privacy" />
      <Tabs.Screen name="more" />
    </Tabs>
  );
}
