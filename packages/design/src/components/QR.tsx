import { useMemo } from 'react';
import { encodeQr, qrPath, type Ecc } from '../core/qr.ts';
import { cx } from './util.ts';

export interface QRProps {
  /** Payload, e.g. the address or an EIP-681 URI. */
  value: string;
  /** Printed under the code; defaults to the value. Always show the network next to a receive QR. */
  caption?: string;
  ecc?: Ecc;
  /** Rendered size in px. */
  size?: number;
  className?: string;
}

/** Locally generated QR (own encoder, no network, no canvas). Dark modules in ink on a light quiet zone in both themes. */
export function QR({ value, caption, ecc = 'M', size = 168, className }: QRProps) {
  const code = useMemo(() => encodeQr(value, ecc), [value, ecc]);
  const n = code.size + 8;
  return (
    <figure className={cx('om-qr', className)}>
      <svg viewBox={`0 0 ${n} ${n}`} width={size} height={size} role="img" aria-label={`QR code for ${caption ?? value}`} shapeRendering="crispEdges">
        <rect width={n} height={n} className="om-qr__bg" />
        <path d={qrPath(code)} className="om-qr__fg" />
      </svg>
      <figcaption className="om-qr__cap om-data">{caption ?? value}</figcaption>
    </figure>
  );
}
