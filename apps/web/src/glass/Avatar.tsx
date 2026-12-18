/**
 * Account avatar for the shell: a 5×5 mirrored block pattern read straight from the address nibbles (no hashing,
 * no network). Decorative; the address text next to it is the real identifier.
 */
export function Avatar({ address, size = 28 }: { address: string; size?: number }) {
  const hex = address.toLowerCase().replace(/^0x/, '').padEnd(40, '0');
  const n = (i: number) => parseInt(hex[i % 40]!, 16);
  const hue = (n(0) * 16 + n(1)) * 1.4;
  const cells: boolean[] = [];
  for (let r = 0; r < 5; r++) for (let c = 0; c < 3; c++) cells[r * 5 + c] = cells[r * 5 + (4 - c)] = n(2 + r * 3 + c) % 2 === 0;
  return (
    <svg className="g-avatar" width={size} height={size} viewBox="0 0 30 30" aria-hidden="true" focusable="false">
      <rect width="30" height="30" rx="8" fill={`hsl(${hue} 40% 90%)`} />
      {cells.map((on, i) => (on ? <rect key={i} x={3 + (i % 5) * 4.8} y={3 + Math.floor(i / 5) * 4.8} width="4.8" height="4.8" rx="1" fill={`hsl(${hue} 55% 36%)`} /> : null))}
    </svg>
  );
}
