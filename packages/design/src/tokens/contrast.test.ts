import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { color, contrastPairs, CONTRAST_MIN, THEMES } from './color.ts';
import { contrastRatio } from './contrast.ts';
import { tokensCss } from './css.ts';

describe('contrast', () => {
  it('WCAG reference values', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
  });

  for (const theme of THEMES) {
    describe(theme, () => {
      for (const p of contrastPairs) {
        const fg = color[theme][p.fg];
        const bg = color[theme][p.bg];
        const min = CONTRAST_MIN[p.kind];
        it(`${p.fg} on ${p.bg} (${p.kind} >= ${min}:1, ${p.use})`, () => {
          const r = contrastRatio(fg, bg);
          expect(r, `${theme}: ${p.fg} ${fg} on ${p.bg} ${bg} = ${r.toFixed(2)}`).toBeGreaterThanOrEqual(min);
        });
      }
      it('body text pairs >= 4.5 and data pairs >= 7 (summary)', () => {
        const body = contrastPairs.filter((p) => p.kind !== 'ui');
        expect(body.length).toBeGreaterThan(5);
        for (const p of body) {
          expect(contrastRatio(color[theme][p.fg], color[theme][p.bg])).toBeGreaterThanOrEqual(p.kind === 'data' ? 7 : 4.5);
        }
      });
    });
  }

  it('both themes declare identical semantic keys', () => {
    expect(Object.keys(color.paper).sort()).toEqual(Object.keys(color.graphite).sort());
  });

  it('generated CSS is in sync with the TS tokens (run `pnpm --filter @omega/design gen:css`)', () => {
    const file = readFileSync(fileURLToPath(new URL('../styles/tokens.generated.css', import.meta.url)), 'utf8');
    expect(file).toBe(tokensCss());
  });
});
