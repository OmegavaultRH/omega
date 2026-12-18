// Design QA guards (round 6): phone touch targets, the bridge amount on narrow screens, and status wording.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const src = fileURLToPath(new URL('..', import.meta.url));
const read = (p: string) => readFileSync(join(src, p), 'utf8');
/** The body of the first `@media (...)` block that follows `marker`. */
const mediaAfter = (css: string, marker: string) => {
  const at = css.indexOf(marker);
  expect(at, marker).toBeGreaterThan(-1);
  const start = css.indexOf('{', css.indexOf('@media', at)) + 1;
  let depth = 1;
  let i = start;
  for (; i < css.length && depth; i++) depth += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0;
  return css.slice(start, i - 1);
};

describe('phone touch targets', () => {
  it('app bar, small buttons, tabs and segments are at least 44px tall on phones', () => {
    const block = mediaAfter(read('glass/web.css'), 'touch targets (phones)');
    for (const sel of ['.g-iconbtn', '.g-pill', '.g-top__brand', '.om-btn--sm', '.om-tab', '.w-seg button', '.sw-flip']) {
      const rule = block.split('\n').find((l) => l.trimStart().startsWith(sel + ' ') || l.trimStart().startsWith(sel + ' {'));
      expect(rule, sel).toMatch(/(min-)?height: 44px/);
    }
    // Small-looking controls get an invisible hit area instead of a bigger look.
    expect(block).toMatch(/\.om-amount__max::before[^{]*\{ content: ''; position: absolute; inset: -10px -4px; \}/);
  });
  it('bridge: the amount never shrinks to one digit next to the token switch', () => {
    const block = mediaAfter(read('pages/bridge.css'), '@media (max-width: 520px)');
    expect(block).toContain('.br-panel__amt { flex-wrap: wrap; }');
    expect(block).toMatch(/\.br-panel__amt \.br-amt \{ flex: 1 1 140px; \}/);
    expect(block).toMatch(/\.br-tok, \.br-cp__btn \{ min-height: 44px; \}/);
  });
});

describe('status wording', () => {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx$/.test(f)) files.push(p);
    }
  };
  walk(src);
  it('notes never print a status other than Live / Launching soon / Coming soon', () => {
    const bad = files.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/<Note k="([^"]*)"/g)].map((m) => m[1]!).filter((k) => /\b(live|soon|beta|preview|prototype)\b/i.test(k) && !['Live', 'Launching soon', 'Coming soon'].includes(k)).map((k) => `${f}: ${k}`));
    expect(bad).toEqual([]);
  });
  it('no status badges ("Live · works today", "Launching soon", "Coming soon") are shown (owner 2026-12-17)', async () => {
    const { StateWord, FeatureStamp, FeatureStatus } = await import('../app/ui.tsx');
    expect(renderToStaticMarkup(createElement(StateWord, { label: 'Live', detail: 'works today' }))).toBe('');
    expect(renderToStaticMarkup(createElement(StateWord, { label: 'Coming soon', detail: '$OMEGA' }))).toBe('');
    expect(renderToStaticMarkup(createElement(FeatureStamp, { id: 'web-wallet' }))).toBe('');
    expect(renderToStaticMarkup(createElement(FeatureStatus, { ids: ['hoodlock-read', 'weekly-rewards', 'omega-token'] }))).toBe('');
  });
});

describe('swap: no route is an answer, not an error screen', () => {
  it('a NoRouteError quote shows its plain sentence instead of the transaction-status error card', () => {
    const swap = read('pages/Swap.tsx');
    const at = swap.indexOf("active_.errorName === 'NoRouteError'");
    expect(at).toBeGreaterThan(-1);
    // checked before the generic ErrorState branch
    expect(at).toBeLessThan(swap.indexOf("<ErrorState code={active_.errorCode ?? 'unknown'}"));
    expect(swap.slice(at, at + 400)).toContain('<p className="sw-empty__t">{active_.error}</p>');
  });
});

describe('token check: plain reason when it cannot finish', () => {
  it('raw RPC errors become "the network did not answer."; short plain reasons stay', async () => {
    const { checkErrorText } = await import('../components/TokenRiskSummary.tsx');
    const raw = 'An internal error was received. URL: https://rpc.mainnet.chain.robinhood.com Request body: {"method":"eth_getCode","params":["0xd5BF…"]} Details: Max retries exceeded HTTP error 429';
    expect(checkErrorText(raw)).toBe('the network did not answer.');
    expect(checkErrorText('the network did not answer while reading this token’s pools.')).toBe('the network did not answer.');
    expect(checkErrorText('This is not a token contract.')).toBe('This is not a token contract.');
    expect(read('glass/web.css')).toMatch(/\.w-risk \{ min-width: 0; overflow-wrap: anywhere;/);
  });
});
