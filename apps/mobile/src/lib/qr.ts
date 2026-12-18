/** QR matrix generation, entirely on device (no network, no image service). Rendered with react-native-svg. */
// The core encoder has no Node/DOM dependencies; importing it directly keeps PNG/terminal renderers out of the bundle.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const QRCode = require('qrcode/lib/core/qrcode') as { create(text: string, opts: { errorCorrectionLevel: 'L' | 'M' | 'Q' | 'H' }): { modules: { size: number; data: Uint8Array } } };

export interface QrMatrix {
  size: number;
  dark(x: number, y: number): boolean;
}

export function qrMatrix(text: string, ecc: 'L' | 'M' | 'Q' | 'H' = 'M'): QrMatrix {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: ecc });
  return { size: modules.size, dark: (x, y) => modules.data[y * modules.size + x] === 1 };
}

/** One SVG path string (1 unit per module) for efficient rendering. */
export function qrPath(m: QrMatrix): string {
  let d = '';
  for (let y = 0; y < m.size; y++) {
    let x = 0;
    while (x < m.size) {
      if (!m.dark(x, y)) { x++; continue; }
      const start = x;
      while (x < m.size && m.dark(x, y)) x++;
      d += `M${start} ${y}h${x - start}v1h${start - x}z`;
    }
  }
  return d;
}
