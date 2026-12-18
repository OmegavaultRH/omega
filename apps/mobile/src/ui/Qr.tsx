/**
 * QR rendered on this phone from lib/qr (no network). Always dark on white with a quiet zone, inside a white glass
 * tile (the spec's .om-qr). Error correction Q, so the small Ω in the centre (< 7% of the area) never breaks a scan.
 */
import { useMemo } from 'react';
import { View } from 'react-native';
import Svg, { G, Path, Rect } from 'react-native-svg';
import { OMEGA_MARK_PATHS, OMEGA_MARK_TRANSFORM } from '@omega/design/glass/mark';
import { qrMatrix, qrPath } from '../lib/qr';
import { radius, space } from '../theme';

export function Qr({ value, size = 232, label, mark = true }: { value: string; size?: number; label: string; mark?: boolean }) {
  const m = useMemo(() => qrMatrix(value, mark ? 'Q' : 'M'), [value, mark]);
  const d = useMemo(() => qrPath(m), [m]);
  const n = m.size;
  const box = n * 0.2;
  const c = n / 2;
  return (
    <View accessible accessibilityLabel={label} style={{ alignSelf: 'center', padding: space[3], backgroundColor: '#ffffff', borderRadius: radius.lg, boxShadow: '0 1px 1px rgba(14,15,18,0.04), 0 12px 32px -12px rgba(26,30,48,0.25)' } as object}>
      <Svg width={size} height={size} viewBox={`-2 -2 ${n + 4} ${n + 4}`}>
        <Rect x={-2} y={-2} width={n + 4} height={n + 4} fill="#ffffff" />
        <Path d={d} fill="#111113" />
        {mark ? (
          <>
            <Rect x={c - box / 2} y={c - box / 2} width={box} height={box} rx={box * 0.22} fill="#ffffff" />
            <G transform={`translate(${c - box * 0.36} ${c - box * 0.33}) scale(${(box * 0.72) / 832}) translate(-190 -268)`}>
              <G transform={OMEGA_MARK_TRANSFORM}>
                {OMEGA_MARK_PATHS.map((p, i) => (
                  <Path key={i} d={p} fill="#111113" />
                ))}
              </G>
            </G>
          </>
        ) : null}
      </Svg>
    </View>
  );
}
