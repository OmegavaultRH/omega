import { describe, expect, it } from 'vitest';
import {
  CORE_STATES,
  computeCoreGeometry,
  corePx,
  formatFixed,
  LENS_BRIEF_AMOUNT_CHARS,
  LENS_BRIEF_MIN_DISC_PX,
  LENS_BRIEF_UNIT_CHARS,
  briefAmount,
  briefTypeSizes,
  ratioToDegrees,
  sectorPath,
  type CoreInput,
  type CoreState,
} from './geometry.ts';

const ETH = (raw: bigint) => ({ raw, decimals: 18, symbol: 'ETH' });
const e18 = 10n ** 18n;
const destinations = [
  { id: 'protect', label: 'Protect' },
  { id: 'privacy', label: 'Privacy' },
  { id: 'activity', label: 'Activity' },
  { id: 'security', label: 'Security' },
  { id: 'proof', label: 'Proof' },
];
const base = (over: Partial<CoreInput> = {}): CoreInput => ({
  vaultBalance: ETH(29n * e18 / 10n),
  walletBalance: ETH(75n * e18 / 100n),
  pending: [],
  findings: [],
  destinations,
  focusedIndex: -1,
  state: 'active',
  ...over,
});

describe('formatFixed / ratio math', () => {
  it('truncates, never rounds up', () => {
    expect(formatFixed(1_999_999_999_999_999_999n, 18, 4)).toEqual({ text: '1.9999', truncated: true });
    expect(formatFixed(29n * e18 / 10n, 18, 4)).toEqual({ text: '2.9000', truncated: false });
    expect(formatFixed(1_234_567n * e18, 18, 2).text).toBe('1,234,567.00');
    expect(formatFixed(5n, 0, 4).text).toBe('5');
  });
  it('bigint ratio to degrees', () => {
    expect(ratioToDegrees(1n, 4n)).toBe(90);
    expect(ratioToDegrees(0n, 4n)).toBe(0);
    expect(ratioToDegrees(1n, 0n)).toBe(0);
    // huge values do not lose precision before the final conversion
    expect(ratioToDegrees(10n ** 70n, 3n * 10n ** 70n)).toBe(120);
  });
});

describe('pending', () => {
  it('pending operations never produce ink segments', () => {
    const g = computeCoreGeometry(
      base({
        state: 'pending',
        pending: [
          { id: 'p1', kind: 'deposit', amountRaw: 5n * e18 / 10n, stage: 'submitted' },
          { id: 'p2', kind: 'deposit', amountRaw: undefined, stage: 'signed' },
        ],
      }),
    );
    const pendingSegs = g.segments.filter((s) => s.refId === 'p1' || s.refId === 'p2');
    expect(pendingSegs).toHaveLength(2);
    for (const s of pendingSegs) expect(s.style).not.toBe('ink');
    expect(pendingSegs.find((s) => s.refId === 'p1')!.style).toBe('hatch');
    expect(pendingSegs.find((s) => s.refId === 'p2')!.style).toBe('dotted');
    expect(g.hasHatch).toBe(true);
    // the lens value excludes pending
    expect(g.lens.value).toBe('2.9000');
    expect(g.lens.note).toContain('NOT CONFIRMED');
  });

  it('pending with a zero vault still never inks', () => {
    const g = computeCoreGeometry(base({ vaultBalance: ETH(0n), state: 'pending', pending: [{ id: 'a', kind: 'deposit', amountRaw: e18, stage: 'included' }] }));
    expect(g.segments.filter((s) => s.ring === 'track' && s.style === 'ink')).toHaveLength(0);
  });

  it('pending arc is proportional to the vault (bigint)', () => {
    const g = computeCoreGeometry(base({ vaultBalance: ETH(3n * e18), state: 'pending', pending: [{ id: 'a', kind: 'deposit', amountRaw: e18, stage: 'submitted' }] }));
    const seg = g.segments.find((s) => s.refId === 'a')!;
    expect(seg.end - seg.start).toBeCloseTo(90, 1);
    const ink = g.segments.find((s) => s.style === 'ink')!;
    expect(ink.start).toBeGreaterThanOrEqual(seg.end);
  });

  it('no ink for pending in any state', () => {
    for (const state of CORE_STATES) {
      const g = computeCoreGeometry(base({ state, pending: [{ id: 'x', kind: 'send', amountRaw: e18, stage: 'confirming' }] }));
      expect(g.segments.filter((s) => s.refId === 'x' && s.style === 'ink')).toHaveLength(0);
    }
  });
});

describe('unknown', () => {
  it('unknown vault never renders as zero', () => {
    for (const vb of ['unknown' as const, undefined, { unknown: true as const, symbol: 'ETH' }]) {
      const g = computeCoreGeometry(base({ vaultBalance: vb }));
      expect(g.lens.value).toBe('Unknown');
      expect(g.lens.value).not.toMatch(/^0/);
      expect(g.lens.unit.length).toBeGreaterThan(0);
      expect(g.lens.rim).toBe('dotted');
      expect(g.segments.filter((s) => s.style === 'ink')).toHaveLength(0);
      expect(g.rows.find((r) => r.key === 'vault')!.value).toBe('Unknown');
      expect(g.summary).not.toMatch(/\b0(\.0+)? ETH/);
    }
  });

  it('unknown wallet is dotted and printed as Unknown', () => {
    const g = computeCoreGeometry(base({ walletBalance: 'unknown' }));
    expect(g.segments.find((s) => s.ring === 'wallet')!.style).toBe('dotted');
    expect(g.walletCaption).toContain('UNKNOWN');
    expect(g.rows.find((r) => r.key === 'wallet')!.value).toBe('Unknown');
  });

  it('lens always has value and unit', () => {
    for (const state of CORE_STATES) {
      for (const vb of [ETH(e18), 'unknown' as const, undefined]) {
        const g = computeCoreGeometry(base({ state, vaultBalance: vb }));
        expect(g.lens.value.length, state).toBeGreaterThan(0);
        expect(g.lens.unit.length, state).toBeGreaterThan(0);
        expect(g.lens.lines.find((l) => l.role === 'value')).toBeTruthy();
        expect(g.lens.lines.find((l) => l.role === 'unit')).toBeTruthy();
      }
    }
  });

  it('stale replaces ink with dotted and prints the age', () => {
    const g = computeCoreGeometry(base({ state: 'stale', staleSeconds: 260 }));
    expect(g.segments.filter((s) => s.style === 'ink')).toHaveLength(0);
    expect(g.lens.stamp).toBe('OUT OF DATE · 4 MIN');
  });
});

describe('risk', () => {
  it('risk marker links to the finding id and its destination', () => {
    const g = computeCoreGeometry(
      base({
        state: 'risk',
        findings: [
          { id: 'f-usdc', severity: 'high', targetSide: 'wallet', label: 'Unlimited USDC approval' },
          { id: 'f-2', severity: 'info', targetSide: 'vault', label: 'Recovery not set up', destinationId: 'protect' },
        ],
      }),
    );
    expect(g.markers).toHaveLength(2);
    expect(g.markers[0]).toMatchObject({ n: 1, findingId: 'f-usdc', side: 'wallet', destinationId: 'security' });
    expect(g.markers[1]).toMatchObject({ n: 2, findingId: 'f-2', side: 'vault', destinationId: 'protect' });
    expect(g.orbit.find((o) => o.id === 'security')!.markers).toEqual([1]);
    expect(g.orbit.find((o) => o.id === 'protect')!.markers).toEqual([2]);
    expect(g.rows.some((r) => r.label === 'Finding 1' && r.value.includes('Unlimited USDC approval'))).toBe(true);
    // wallet-side marker sits on the wallet ring, not on the vault
    const m = g.markers[0]!;
    expect(Math.hypot(m.x, m.y)).toBeCloseTo(170, 0);
  });
});

describe('states', () => {
  it('accessible summary and rows are non-empty for every state', () => {
    for (const state of CORE_STATES) {
      const g = computeCoreGeometry(base({ state }));
      expect(g.summary.length, state).toBeGreaterThan(20);
      expect(g.rows.length, state).toBeGreaterThan(2);
      expect(g.state).toBe(state);
    }
  });

  it('summary states differ for every state', () => {
    const set = new Set(CORE_STATES.map((s: CoreState) => computeCoreGeometry(base({ state: s })).summary));
    expect(set.size).toBe(CORE_STATES.length);
  });

  it('no-vault prints None, never zero', () => {
    const g = computeCoreGeometry(base({ state: 'no-vault', vaultBalance: undefined }));
    expect(g.lens.value).toBe('None');
    expect(g.rows.find((r) => r.key === 'vault')!.value).toBe('No vault');
  });

  it('no-vault has a brief lens (one word + one unit line)', () => {
    const g = computeCoreGeometry(base({ state: 'no-vault', vaultBalance: undefined }));
    expect(g.lens.brief).toMatchObject({ word: 'None', unit: 'NO VAULT' });
    // The full lens stays available for the accessible name and the text view.
    expect(g.lens.unit).toBe('NOTHING PROTECTED YET');
  });

  it('every state has a brief lens that prints at >= 11 px on a 138 px disc, one word + one unit line', () => {
    const inputs: CoreInput[] = [
      ...CORE_STATES.map((s) => base({ state: s })),
      base({ state: 'no-vault', vaultBalance: undefined }),
      base({ state: 'disconnected', vaultBalance: 'unknown', walletBalance: undefined }),
      base({ state: 'active', vaultBalance: 'unknown' }),
      base({ state: 'active', vaultBalance: ETH(123456789n * 10n ** 18n + 5n) }),
      base({ state: 'active', vaultBalance: { raw: 98765432109876n, decimals: 6, symbol: 'VERYLONGSYMBOL' } }),
      base({ state: 'stale', staleSeconds: 240 }),
    ];
    for (const input of inputs) {
      const b = computeCoreGeometry(input).lens.brief!;
      expect(b, input.state).toBeDefined();
      expect(b.word.split(' '), b.word).toHaveLength(1);
      expect(b.word.length).toBeLessThanOrEqual(LENS_BRIEF_AMOUNT_CHARS);
      expect(b.unit.length).toBeLessThanOrEqual(LENS_BRIEF_UNIT_CHARS);
      const t = briefTypeSizes(b);
      expect(corePx(t.word, LENS_BRIEF_MIN_DISC_PX), `${input.state} word ${b.word}`).toBeGreaterThanOrEqual(11);
      expect(corePx(t.unit, LENS_BRIEF_MIN_DISC_PX), `${input.state} unit ${b.unit}`).toBeGreaterThanOrEqual(11);
    }
  });

  it('brief lens: examples, and mandatory stamps leave the disc', () => {
    const at = (i: Partial<CoreInput>) => computeCoreGeometry(base(i)).lens.brief!;
    expect(at({ state: 'disconnected', vaultBalance: 'unknown', walletBalance: undefined })).toMatchObject({ word: '…', unit: 'NOT LOADED' });
    expect(at({ state: 'active', vaultBalance: 'unknown' })).toMatchObject({ word: '?', unit: 'UNKNOWN' });
    expect(at({ state: 'pending', pending: [{ id: 'p', kind: 'deposit', amountRaw: 10n ** 17n, stage: 'submitted' }] })).toMatchObject({ word: 'Moving', unit: 'ON ITS WAY' });
    expect(at({ state: 'demo' }).stamp?.kind).toBe('demo');
    expect(at({ state: 'stale', staleSeconds: 240 }).stamp).toMatchObject({ kind: 'stale', detail: '4 MIN' });
    expect(at({ state: 'unsupported' }).stamp?.kind).toBe('unknown');
    expect(at({ state: 'active' }).stamp).toBeUndefined();
    // amounts: truncated, never rounded up, at most 7 characters
    expect(briefAmount(29n * 10n ** 17n, 18)).toEqual({ text: '2.9000', truncated: false });
    expect(briefAmount(123456789n * 10n ** 18n, 18)).toEqual({ text: '123M', truncated: true });
    expect(briefAmount(1234567n * 10n ** 16n, 18)).toEqual({ text: '12,345', truncated: true });
    expect(briefAmount(19999n * 10n ** 14n, 18)).toEqual({ text: '1.9999', truncated: false });
  });

  it('final enables closure and prints the block', () => {
    const g = computeCoreGeometry(base({ state: 'final', finalBlock: 1284331n }));
    expect(g.closure).toBe(true);
    expect(g.lens.note).toBe('CONFIRMED · BLOCK 1,284,331');
  });

  it('demo is labelled demo everywhere', () => {
    const g = computeCoreGeometry(base({ state: 'demo' }));
    expect(g.lens.stamp).toBe('DEMO');
    expect(g.summary).toMatch(/Demo/);
    expect(g.walletCaption).toContain('NOT CONNECTED');
  });

  it('orbit: five destinations, focused rotates the bezel', () => {
    const g = computeCoreGeometry(base({ focusedIndex: 3 }));
    expect(g.orbit.map((o) => o.angle)).toEqual([0, 72, 144, 216, 288]);
    expect(g.orbit[3]!.focused).toBe(true);
    expect(g.bezelRotation).toBe(216);
  });

  it('sector paths are well-formed', () => {
    expect(sectorPath(10, 20, 0, 90)).toMatch(/^M .* Z$/);
    expect(sectorPath(10, 20, 0, 360)).toContain('Z');
  });
});
