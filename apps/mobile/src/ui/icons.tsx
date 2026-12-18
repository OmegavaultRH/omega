/**
 * Glass icon set: 24-unit grid, 1.7 stroke, round caps. Drawn with react-native-svg (no icon font, no network).
 */
import type { ReactElement } from 'react';
import { View } from 'react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import { useTheme } from '../theme';

export type IconName =
  | 'home' | 'swap' | 'send' | 'receive' | 'move' | 'privacy' | 'more' | 'bridge' | 'vault' | 'lock' | 'unlock' | 'key'
  | 'shield' | 'scan' | 'qr' | 'copy' | 'check' | 'close' | 'chevron' | 'back' | 'plus' | 'settings' | 'activity'
  | 'eye' | 'eyeOff' | 'face' | 'alert' | 'info' | 'link' | 'clock' | 'sparkle' | 'layers' | 'stealth' | 'gift'
  | 'wallet' | 'devices' | 'sun' | 'moon' | 'auto' | 'trash' | 'download' | 'arrowDown' | 'search' | 'flag' | 'doc';

const P: Record<IconName, (c: string) => ReactElement[]> = {
  home: (c) => [<Path key="a" d="M3.5 10.5 12 4l8.5 6.5V19a1.5 1.5 0 0 1-1.5 1.5h-4.2v-5.8H9.2v5.8H5A1.5 1.5 0 0 1 3.5 19z" stroke={c} />],
  swap: (c) => [<Path key="a" d="M7 4.5 3.5 8 7 11.5M3.5 8h13M17 12.5l3.5 3.5-3.5 3.5M20.5 16h-13" stroke={c} />],
  send: (c) => [<Path key="a" d="M12 19.5v-15M6 10.5l6-6 6 6" stroke={c} />],
  receive: (c) => [<Path key="a" d="M12 4.5v15M6 13.5l6 6 6-6" stroke={c} />],
  move: (c) => [<Path key="a" d="M8 20V5M4 9l4-4 4 4M16 4v15M12 15l4 4 4-4" stroke={c} />],
  privacy: (c) => [<Path key="a" d="M12 3.5 19.5 6v5.6c0 4.4-3.1 7.9-7.5 8.9-4.4-1-7.5-4.5-7.5-8.9V6z" stroke={c} />, <Path key="b" d="M9 12.2a3 3 0 0 0 6 0M9.5 9.5h.01M14.5 9.5h.01" stroke={c} />],
  more: (c) => [<Rect key="a" x="4" y="4" width="6.5" height="6.5" rx="2" stroke={c} />, <Rect key="b" x="13.5" y="4" width="6.5" height="6.5" rx="2" stroke={c} />, <Rect key="c" x="4" y="13.5" width="6.5" height="6.5" rx="2" stroke={c} />, <Rect key="d" x="13.5" y="13.5" width="6.5" height="6.5" rx="3.25" stroke={c} />],
  bridge: (c) => [<Path key="a" d="M3 16.5h18M5.5 16.5V20M18.5 16.5V20M3.5 13c3-5.5 14-5.5 17 0M8.5 9.4v7.1M15.5 9.4v7.1M12 8.5v8" stroke={c} />],
  vault: (c) => [<Rect key="a" x="3.5" y="4.5" width="17" height="15" rx="3" stroke={c} />, <Circle key="b" cx="12" cy="12" r="3.4" stroke={c} />, <Path key="c" d="M12 8.6V7M12 17v-1.6M15.4 12H17M7 12h1.6M6.5 19.5v1M17.5 19.5v1" stroke={c} />],
  lock: (c) => [<Rect key="a" x="5" y="10.5" width="14" height="10" rx="2.5" stroke={c} />, <Path key="b" d="M8 10.5V8a4 4 0 0 1 8 0v2.5M12 14.5v2" stroke={c} />],
  unlock: (c) => [<Rect key="a" x="5" y="10.5" width="14" height="10" rx="2.5" stroke={c} />, <Path key="b" d="M8 10.5V8a4 4 0 0 1 7.6-1.7M12 14.5v2" stroke={c} />],
  key: (c) => [<Circle key="a" cx="8" cy="15" r="4" stroke={c} />, <Path key="b" d="m11 12 8.5-8.5M16.5 6.5l2.5 2.5M14.5 8.5 16 10" stroke={c} />],
  shield: (c) => [<Path key="a" d="M12 3.5 19.5 6v5.6c0 4.4-3.1 7.9-7.5 8.9-4.4-1-7.5-4.5-7.5-8.9V6z" stroke={c} />, <Path key="b" d="m8.8 12 2.2 2.2 4.2-4.4" stroke={c} />],
  scan: (c) => [<Path key="a" d="M4 8.5V6a2 2 0 0 1 2-2h2.5M15.5 4H18a2 2 0 0 1 2 2v2.5M20 15.5V18a2 2 0 0 1-2 2h-2.5M8.5 20H6a2 2 0 0 1-2-2v-2.5M4 12h16" stroke={c} />],
  qr: (c) => [<Rect key="a" x="4" y="4" width="6" height="6" rx="1.2" stroke={c} />, <Rect key="b" x="14" y="4" width="6" height="6" rx="1.2" stroke={c} />, <Rect key="c" x="4" y="14" width="6" height="6" rx="1.2" stroke={c} />, <Path key="d" d="M14 14h2.5v2.5H14zM17.5 17.5H20V20h-2.5zM14 19.5V20M20 14v.5" stroke={c} />],
  copy: (c) => [<Rect key="a" x="8.5" y="8.5" width="11" height="11" rx="2.5" stroke={c} />, <Path key="b" d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" stroke={c} />],
  check: (c) => [<Path key="a" d="m5 12.5 4.5 4.5L19 7.5" stroke={c} />],
  close: (c) => [<Path key="a" d="M6 6l12 12M18 6 6 18" stroke={c} />],
  chevron: (c) => [<Path key="a" d="m9.5 5.5 6.5 6.5-6.5 6.5" stroke={c} />],
  back: (c) => [<Path key="a" d="M14.5 5.5 8 12l6.5 6.5" stroke={c} />],
  plus: (c) => [<Path key="a" d="M12 5v14M5 12h14" stroke={c} />],
  settings: (c) => [<Path key="a" d="M4 7h9M17 7h3M4 17h3M11 17h9M4 12h5M13 12h7" stroke={c} />, <Circle key="b" cx="15" cy="7" r="2" stroke={c} />, <Circle key="c" cx="9" cy="17" r="2" stroke={c} />, <Circle key="d" cx="11" cy="12" r="2" stroke={c} />],
  activity: (c) => [<Path key="a" d="M3.5 12h3.5l2.5-6 5 12 2.5-6h3.5" stroke={c} />],
  eye: (c) => [<Path key="a" d="M2.8 12S6 5.5 12 5.5 21.2 12 21.2 12 18 18.5 12 18.5 2.8 12 2.8 12z" stroke={c} />, <Circle key="b" cx="12" cy="12" r="3" stroke={c} />],
  eyeOff: (c) => [<Path key="a" d="M4 4l16 16M9.9 6A9.7 9.7 0 0 1 12 5.5c6 0 9.2 6.5 9.2 6.5a16 16 0 0 1-2.6 3.4M6.4 7.5A15.5 15.5 0 0 0 2.8 12S6 18.5 12 18.5a9 9 0 0 0 4.3-1.1M10 10a3 3 0 0 0 4.1 4.1" stroke={c} />],
  face: (c) => [<Path key="a" d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2M9 9.5v1M15 9.5v1M12 9.5V13h-1M9.3 15.5a4 4 0 0 0 5.4 0" stroke={c} />],
  alert: (c) => [<Path key="a" d="M12 4 21 19.5H3z" stroke={c} />, <Path key="b" d="M12 10v4.2M12 16.8v.2" stroke={c} />],
  info: (c) => [<Circle key="a" cx="12" cy="12" r="8.5" stroke={c} />, <Path key="b" d="M12 11v5M12 8v.2" stroke={c} />],
  link: (c) => [<Path key="a" d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" stroke={c} />],
  clock: (c) => [<Circle key="a" cx="12" cy="12" r="8.5" stroke={c} />, <Path key="b" d="M12 7.5V12l3 2" stroke={c} />],
  sparkle: (c) => [<Path key="a" d="M12 3.5c.6 4.2 2.3 5.9 6.5 6.5-4.2.6-5.9 2.3-6.5 6.5-.6-4.2-2.3-5.9-6.5-6.5 4.2-.6 5.9-2.3 6.5-6.5zM18.5 15.5c.3 1.6.9 2.2 2.5 2.5-1.6.3-2.2.9-2.5 2.5-.3-1.6-.9-2.2-2.5-2.5 1.6-.3 2.2-.9 2.5-2.5z" stroke={c} />],
  layers: (c) => [<Path key="a" d="M12 4 20.5 8.5 12 13 3.5 8.5zM3.5 12.5 12 17l8.5-4.5M3.5 16.5 12 21l8.5-4.5" stroke={c} />],
  stealth: (c) => [<Path key="a" d="M3.5 13.5c2-1.6 5-2.5 8.5-2.5s6.5.9 8.5 2.5M6 11l1.5-5h9L18 11" stroke={c} />, <Circle key="b" cx="8" cy="17" r="2.5" stroke={c} />, <Circle key="c" cx="16" cy="17" r="2.5" stroke={c} />, <Path key="d" d="M10.5 17h3" stroke={c} />],
  gift: (c) => [<Rect key="a" x="4" y="9" width="16" height="11" rx="2" stroke={c} />, <Path key="b" d="M3.5 9h17M12 9v11M12 9c-1.5-3.5-5.5-4-5.5-1.5S10 9 12 9zm0 0c1.5-3.5 5.5-4 5.5-1.5S14 9 12 9z" stroke={c} />],
  wallet: (c) => [<Path key="a" d="M4 7.5A2.5 2.5 0 0 1 6.5 5h10A1.5 1.5 0 0 1 18 6.5V8M4 7.5v10A2.5 2.5 0 0 0 6.5 20h12a1.5 1.5 0 0 0 1.5-1.5v-9A1.5 1.5 0 0 0 18.5 8h-12A2.5 2.5 0 0 1 4 7.5z" stroke={c} />, <Circle key="b" cx="16" cy="14" r="1.2" stroke={c} />],
  devices: (c) => [<Rect key="a" x="3" y="5" width="13" height="10" rx="2" stroke={c} />, <Rect key="b" x="15" y="9" width="6" height="11" rx="1.8" stroke={c} />, <Path key="c" d="M6 19h6M9.5 15v4" stroke={c} />],
  sun: (c) => [<Circle key="a" cx="12" cy="12" r="4" stroke={c} />, <Path key="b" d="M12 3v1.8M12 19.2V21M3 12h1.8M19.2 12H21M5.6 5.6l1.3 1.3M17.1 17.1l1.3 1.3M5.6 18.4l1.3-1.3M17.1 6.9l1.3-1.3" stroke={c} />],
  moon: (c) => [<Path key="a" d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z" stroke={c} />],
  auto: (c) => [<Circle key="a" cx="12" cy="12" r="8.5" stroke={c} />, <Path key="b" d="M12 3.5v17a8.5 8.5 0 0 0 0-17z" fill={c} stroke={c} />],
  trash: (c) => [<Path key="a" d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5" stroke={c} />],
  download: (c) => [<Path key="a" d="M12 4v11M7 10.5l5 5 5-5M4.5 19.5h15" stroke={c} />],
  arrowDown: (c) => [<Path key="a" d="M12 5v14M6.5 13.5 12 19l5.5-5.5" stroke={c} />],
  search: (c) => [<Circle key="a" cx="11" cy="11" r="6.5" stroke={c} />, <Path key="b" d="m16 16 4 4" stroke={c} />],
  flag: (c) => [<Path key="a" d="M5.5 20.5v-16M5.5 4.5h11l-2 4 2 4h-11" stroke={c} />],
  doc: (c) => [<Path key="a" d="M6.5 3.5h7l4 4v13h-11zM13.5 3.5v4h4M9 12h6M9 15.5h6" stroke={c} />],
};

export function Icon({ name, size = 22, color, strokeWidth = 1.7 }: { name: IconName; size?: number; color?: string; strokeWidth?: number }) {
  const { g } = useTheme();
  const c = color ?? g.text;
  // Wrapped in a View: on the web preview a bare <svg> is not positioned and would paint under glass layers.
  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {P[name](c)}
    </Svg>
    </View>
  );
}
