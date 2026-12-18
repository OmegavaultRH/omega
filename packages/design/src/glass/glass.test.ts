import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { contrastRatio, parseColor } from '../tokens/contrast.ts';
import { OMEGA_MARK_ORDER, OMEGA_MARK_PATHS } from './mark.ts';
import { glassColors, glassTokensCss, type GlassTheme } from './tokens.ts';

/** Composite an rgba() layer over an opaque colour → #rrggbb. */
function over(top: string, under: string): string {
  const a = /rgba\([^)]*,\s*([\d.]+)\)/.exec(top)?.[1];
  const alpha = a ? Number(a) : 1;
  const t = parseColor(top);
  const u = parseColor(under);
  return `#${t.map((c, i) => Math.round(c * alpha + u[i]! * (1 - alpha)).toString(16).padStart(2, '0')).join('')}`;
}

describe('Omega Glass tokens', () => {
  it('tokens.css is generated from tokens.ts (run gen:glass)', () => {
    const css = readFileSync(fileURLToPath(new URL('./tokens.css', import.meta.url)), 'utf8');
    expect(css).toBe(glassTokensCss());
  });

  for (const theme of ['light', 'dark'] as GlassTheme[]) {
    const c = glassColors[theme];
    // Worst case: the weakest glass over the page colour (the ambient pools only ever add light/colour in small amounts).
    const surface = over(c.glassWeak, c.bg);
    it(`${theme}: body text ≥ 7:1, secondary ≥ 4.5:1 on the weakest glass`, () => {
      expect(contrastRatio(c.text, surface)).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(c.text2, surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(c.text3, surface)).toBeGreaterThanOrEqual(4.5);
    });
    it(`${theme}: accent button text ≥ 7:1, status colours ≥ 4.5:1`, () => {
      expect(contrastRatio(c.onAccent, c.accent)).toBeGreaterThanOrEqual(7);
      for (const k of ['good', 'warn', 'bad', 'info'] as const) expect(contrastRatio(c[k], surface), k).toBeGreaterThanOrEqual(4.5);
    });
    it(`${theme}: the watermark stays faint (≤ 5 % ink)`, () => {
      const a = Number(/,\s*([\d.]+)\)$/.exec(c.mark)?.[1]);
      expect(a).toBeLessThanOrEqual(0.05);
    });
  }

  it('the mark has 30 blocks and an assembly order in 0..1', () => {
    expect(OMEGA_MARK_PATHS).toHaveLength(30);
    expect(OMEGA_MARK_ORDER.every((o) => o >= 0 && o <= 1)).toBe(true);
  });
});
