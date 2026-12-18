import { useId } from 'react';
import type { FigureKind } from '../content/products.ts';

const S = { fill: 'none', stroke: 'currentColor' } as const;
const mkCells = (hatch: string) => (x: number, y: number, cols: number, n: number, kind: 'ink' | 'out' | 'hatch', step = 16, size = 12) =>
  Array.from({ length: n }, (_, i) => {
    const cx = x + (i % cols) * step, cy = y + Math.floor(i / cols) * step;
    return kind === 'ink' ? <rect key={i} x={cx} y={cy} width={size} height={size} fill="currentColor" />
      : kind === 'hatch' ? <rect key={i} x={cx + .5} y={cy + .5} width={size - 1} height={size - 1} fill={hatch} stroke="currentColor" />
      : <rect key={i} x={cx + .5} y={cy + .5} width={size - 1} height={size - 1} {...S} />;
  });

/** One diagram per product, in the ink / hatch / outline / walls grammar. Decorative: the text beside it says the same. */
export function ProductFigure({ kind }: { kind: FigureKind }) {
  // one hatch pattern per figure instance: several figures share a page, so the id must be unique
  const hid = `pf-h-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const hatch = `url(#${hid})`;
  const cells = mkCells(hatch);
  return (
    <svg className="pfig" viewBox="0 0 360 200" aria-hidden="true">
      <defs>
        <pattern id={hid} width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="4" stroke="currentColor" strokeWidth="1.1" /></pattern>
      </defs>
      {kind === 'vault' && <g>
        <rect x="10" y="40" width="110" height="120" {...S} strokeDasharray="1.5 4" />
        {cells(22, 54, 6, 24, 'out')}
        <text x="10" y="30" className="pf-t">WALLET · OPEN</text>
        <rect x="200" y="30" width="150" height="140" {...S} strokeWidth="3" /><rect x="206" y="36" width="138" height="128" {...S} />
        {cells(222, 52, 7, 35, 'ink')}
        <text x="200" y="22" className="pf-t">VAULT · WALLED</text>
        <path d="M150 190 V100 H196" {...S} strokeWidth="1.5" /><rect x="138" y="176" width="24" height="18" fill="currentColor" />
        <text x="170" y="196" className="pf-t">DEVICE KEY · ML-DSA-65</text>
      </g>}
      {kind === 'screen' && <g>
        <text x="10" y="24" className="pf-t">CALLDATA, DECODED LOCALLY</text>
        {['approve(spender, amount)', 'spender  0xbad0…0bad · demo address', 'amount   2²⁵⁶−1 · unlimited', 'token    USDG'].map((t, i) => (
          <g key={i}><line x1="10" x2="350" y1={44 + i * 36} y2={44 + i * 36} stroke="currentColor" strokeDasharray="2 3" /><text x="10" y={68 + i * 36} className="pf-d">{t}</text></g>))}
        <rect x="300" y="122" width="22" height="22" rx="11" fill="var(--om-signal)" /><text x="311" y="137" textAnchor="middle" className="pf-d" fontWeight="700">1</text>
        <text x="10" y="196" className="pf-t">FINDING 1 · EVIDENCE · REVIEW BEFORE SIGNING</text>
      </g>}
      {(kind === 'pool' || kind === 'qpool') && <g>
        <text x="10" y="24" className="pf-t">DEPOSITS · PUBLIC</text>
        {[0, 1, 2].map((i) => <g key={i}><rect x="10" y={44 + i * 44} width="26" height="26" {...S} /><path d={`M38 ${57 + i * 44} H120`} {...S} /></g>)}
        <rect x="122" y="30" width="116" height="150" {...S} strokeWidth="3" /><rect x="128" y="36" width="104" height="138" {...S} />
        {cells(140, 50, 5, 30, 'out', 18, 12).map((c, i) => i === 12 ? <rect key="m" x={140 + 2 * 18} y={50 + 2 * 18} width="12" height="12" fill="currentColor" /> : c)}
        <text x="250" y="24" className="pf-t">WITHDRAWAL · PUBLIC</text>
        <path d="M240 106 H320" {...S} /><rect x="322" y="93" width="26" height="26" {...S} />
        <text x="122" y="196" className="pf-t">{kind === 'qpool' ? 'EXIT NEEDS ML-DSA · PROOF STAYS CLASSICAL' : 'NO LINE BETWEEN A DEPOSIT AND A WITHDRAWAL'}</text>
        {kind === 'qpool' && <g><rect x="240" y="128" width="118" height="22" fill="currentColor" /><text x="299" y="143" textAnchor="middle" className="pf-d" style={{ fill: 'var(--om-paper)' }}>ML-DSA · PQ</text>
          <rect x="240" y="156" width="118" height="22" fill="none" stroke="currentColor" strokeDasharray="2 2" /><text x="299" y="171" textAnchor="middle" className="pf-d">BN254 classical</text></g>}
      </g>}
      {kind === 'swap' && <g>
        <text x="10" y="24" className="pf-t">QUOTE · PINNED BLOCK</text>
        {cells(10, 40, 5, 15, 'out')}<text x="10" y="112" className="pf-t">AMOUNT IN</text>
        <path d="M110 70 H230 M220 62 L230 70 L220 78" {...S} strokeWidth="1.5" />
        {cells(250, 40, 5, 15, 'hatch')}<text x="250" y="112" className="pf-t">≥ MIN RECEIVED</text>
        {[['min received', 'exact, never zero'], ['expires', 'quote TTL'], ['approval', 'exact amount'], ['compared', 'v4 · Kyber · ParaSwap (quotes)']].map(([k, v], i) => (
          <g key={k}><line x1="10" x2="350" y1={128 + i * 18} y2={128 + i * 18} stroke="currentColor" strokeDasharray="2 3" /><text x="10" y={141 + i * 18} className="pf-t">{k}</text><text x="350" y={141 + i * 18} textAnchor="end" className="pf-d">{v}</text></g>))}
      </g>}
      {kind === 'bridge' && <g>
        <text x="10" y="24" className="pf-t">ROBINHOOD CHAIN</text><text x="350" y="24" textAnchor="end" className="pf-t">ETHEREUM</text>
        <rect x="10" y="40" width="60" height="120" {...S} strokeWidth="2" /><rect x="290" y="40" width="60" height="120" {...S} strokeWidth="2" />
        {Array.from({ length: 7 }, (_, i) => <rect key={i} x={86 + i * 28} y="88" width="22" height="22" fill={hatch} stroke="currentColor" />)}
        {Array.from({ length: 7 }, (_, i) => <text key={i} x={97 + i * 28} y="128" textAnchor="middle" className="pf-t">{i + 1}</text>)}
        <text x="180" y="78" textAnchor="middle" className="pf-t">OUT: ~6.4-DAY CHALLENGE · THEN CLAIM</text>
        <text x="10" y="176" className="pf-t">IN: RETRYABLE TICKET · TRACKED</text>
        <text x="10" y="194" className="pf-t">CANONICAL · ACROSS · RELAY · COMPARED</text>
      </g>}
      {kind === 'liquidity' && <g>
        <rect x="90" y="20" width="180" height="150" {...S} strokeWidth="3" /><rect x="96" y="26" width="168" height="138" {...S} />
        <text x="104" y="48" className="pf-t">LP POSITION · HELD BY VAULT</text>
        {cells(110, 62, 8, 16, 'ink', 18, 13)}
        {cells(110, 102, 8, 8, 'out', 18, 13)}
        <text x="104" y="152" className="pf-t">PRICE RISK REMAINS</text>
        <path d="M30 186 H90 V170" {...S} /><rect x="18" y="176" width="20" height="16" fill="currentColor" /><text x="44" y="196" className="pf-t">WITHDRAW = VAULT ACTION</text>
      </g>}
      {kind === 'rewards' && <g>
        <rect x="10" y="70" width="60" height="60" fill="currentColor" /><text x="10" y="60" className="pf-t">100 % EARNINGS</text>
        {[['40 %', 'BUY $LOCK + BURN', 48, 20], ['50 %', 'LOCKERS · WEEKLY', 60, 80], ['10 %', 'TEAM · DISCLOSED', 12, 150]].map(([p, l, h, y]) => (
          <g key={String(p)}><path d={`M70 100 C120 100 120 ${Number(y) + Number(h) / 2} 170 ${Number(y) + Number(h) / 2}`} {...S} />
            <rect x="170" y={Number(y)} width="36" height={Number(h)} fill={hatch} stroke="currentColor" />
            <text x="216" y={Number(y) + Number(h) / 2 + 4} className="pf-d">{p} · {l}</text></g>))}
      </g>}
      {kind === 'dev' && <g>
        <rect x="10" y="20" width="340" height="160" {...S} />
        {['import { createOmegaSdk } from "@omega/sdk"', 'const sdk = createOmegaSdk({ chainId: 4663 })', 'await sdk.hoodlock.totalLocks()   // read-only', 'sdk.tx.buildRevoke(token, spender) // calldata', 'sdk.security.analyze(tx)          // local'].map((t, i) => (
          <text key={i} x="24" y={50 + i * 26} className="pf-d">{t}</text>))}
      </g>}
    </svg>
  );
}
