import { describe, expect, it } from 'vitest';
import { glassColors, glassRadius, glassType } from '@omega/design/glass/tokens';
import { alpha, blur, blurIntensity, contrast, depth, glassText, legacyColors, nativeWeight, over, resolveTheme } from '../theme/glass';

const THEMES = ['light', 'dark'] as const;

describe('Omega Glass → React Native mapping', () => {
  it('mirrors the shared tokens (no hand-tuned colour in the app)', () => {
    for (const t of THEMES) {
      const g = glassColors[t];
      const c = legacyColors(g);
      expect(c.ink).toBe(g.text);
      expect(c.inkMuted).toBe(g.text2);
      expect(c.paper).toBe(g.bg);
      expect(c.inverse).toBe(g.accent);
      expect(c.onInverse).toBe(g.onAccent);
      expect(c.rule).toBe(g.hair);
      expect(c.signal).toBe(g.signal);
      expect(depth(t).card).toContain(g.shadow);
      expect(depth(t).raised).toContain(g.inset);
    }
    expect(glassRadius.lg).toBeGreaterThan(glassRadius.sm);
  });

  it('keeps text readable on the most transparent glass over the page (WCAG)', () => {
    for (const t of THEMES) {
      const g = glassColors[t];
      for (const layer of [g.glassWeak, g.glass, g.glassStrong]) {
        const surface = over(layer, g.bg);
        expect(contrast(g.text, surface), `${t} text on ${layer}`).toBeGreaterThanOrEqual(7);
        expect(contrast(g.text2, surface), `${t} text2 on ${layer}`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(g.text3, surface), `${t} text3 on ${layer}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(g.onAccent, g.accent)).toBeGreaterThanOrEqual(7);
      // status words on their tinted badges
      for (const [fg, bg] of [[g.good, g.goodBg], [g.warn, g.warnBg], [g.bad, g.badBg], [g.info, g.infoBg]] as const) {
        expect(contrast(fg, over(bg, over(g.glassStrong, g.bg))), `${t} ${fg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('keeps the watermark near-invisible (decoration, never competes with text)', () => {
    for (const t of THEMES) {
      const g = glassColors[t];
      expect(contrast(over(g.mark, g.bg), g.bg)).toBeLessThan(1.15);
    }
  });

  it('resolves the theme from the preference and the system', () => {
    expect(resolveTheme('system', 'dark')).toBe('dark');
    expect(resolveTheme('system', 'light')).toBe('light');
    expect(resolveTheme('system', null)).toBe('light');
    expect(resolveTheme('dark', 'light')).toBe('dark');
    expect(resolveTheme('light', 'dark')).toBe('light');
  });

  it('maps blur radii and weights to native values', () => {
    expect(blurIntensity(22)).toBe(100); // 110 clamped
    expect(blurIntensity(10)).toBe(50);
    expect(blur.layer.css).toMatch(/^blur\(22px\) saturate\(1\.7\)$/);
    expect(nativeWeight(650)).toBe('700');
    expect(nativeWeight(400)).toBe('400');
    expect(nativeWeight(750)).toBe('800');
    expect(alpha('#000000', 0.5)).toBe('rgba(0, 0, 0, 0.5)');
  });

  it('uses tabular numbers everywhere and mono only for data', () => {
    for (const role of ['hero', 'display', 'title', 'headline', 'body', 'callout', 'label', 'micro', 'data'] as const) {
      const s = glassText(role, 'ios');
      expect(s.fontVariant).toContain('tabular-nums');
      expect(s.fontSize).toBe(glassType[role][0]);
    }
    expect(glassText('data', 'ios').fontFamily).toBe('Menlo');
    expect(glassText('body', 'ios').fontFamily).toBeUndefined();
    expect(glassText('micro', 'android').textTransform).toBe('uppercase');
  });
});

import { sentence } from '../src/lib/text';
describe('legacy capitals → sentence case', () => {
  it('keeps names, units and formats', () => {
    expect(sentence('PRIVACY & PROOF')).toBe('Privacy & proof');
    expect(sentence('NEW UNLOCK DATE (UTC, YYYY-MM-DD)')).toBe('New unlock date (UTC, YYYY-MM-DD)');
    expect(sentence('AMOUNT (ETH)')).toBe('Amount (ETH)');
    expect(sentence('SEND TO (ROBINHOOD CHAIN ADDRESS)')).toBe('Send to (Robinhood chain address)');
    expect(sentence('PASTE SOMEONE\'S RECEIVE CODE')).toBe("Paste someone's receive code");
    expect(sentence('Already fine')).toBe('Already fine');
    expect(sentence('ML-DSA-65 KEY')).toBe('ML-DSA-65 key');
  });
});
