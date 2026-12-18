import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MISSIONS } from './missions.ts';

const docsContent = fileURLToPath(new URL('../../../apps/docs/content', import.meta.url));

describe('missions', () => {
  it('every doc link points at a real page on the docs site', () => {
    const paths = MISSIONS.flatMap((m) => m.steps.map((s) => s.docPath).filter((p): p is string => !!p));
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(existsSync(`${docsContent}${p}.md`), p).toBe(true);
  });

  it('never promises points, tokens or rewards', () => {
    expect(JSON.stringify(MISSIONS)).not.toMatch(/points|reward|airdrop/i);
  });
});
