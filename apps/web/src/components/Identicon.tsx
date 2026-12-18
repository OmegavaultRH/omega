/**
 * Pattern made from an address (the shared @omega/tokens identicon, the same one the extension and mobile app draw).
 * Tokens use AssetIcon (components/TokenPicture.tsx), which falls back to this same pattern when a token has no
 * verified logo and no creator picture.
 */
import { identicon } from '@omega/tokens/identicon';

export function Identicon({ address, size = 30 }: { address: string; size?: number }) {
  const { hue, hue2, cells } = identicon(address);
  return (
    <svg className="w-identicon" width={size} height={size} viewBox="0 0 30 30" aria-hidden="true" focusable="false" data-identicon={address.toLowerCase()}>
      <rect x="0.5" y="0.5" width="29" height="29" fill={`hsl(${hue2} 35% 92%)`} stroke="currentColor" strokeWidth="1" />
      {cells.map((on, i) => (on ? <rect key={i} x={2.5 + (i % 5) * 5} y={2.5 + Math.floor(i / 5) * 5} width="5" height="5" fill={`hsl(${hue} 55% 38%)`} /> : null))}
    </svg>
  );
}
