/**
 * Claims-versus-reality checks for user-facing web text (2026-12-15 sweep): what the app says must match what works.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchApiExtras } from './transparency.ts';
import { ELIGIBILITY_RULES } from './rewards.ts';
import { ENV_INFO } from '../state/settings.ts';
import { ROUTES } from '../app/routes.ts';
import { NAV } from '../glass/nav.ts';

const SRC = new URL('..', import.meta.url).pathname;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return files(p);
    return /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : [];
  });
}

/** String literals and JSX text only (comments stripped), so internal notes don't count. */
function userText(path: string): string {
  return readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    // Wire-format literals from services (e.g. the relayer's maturity field) are not shown to users.
    .replace(/z\.literal\([^)]*\)/g, '');
}

afterEach(() => vi.unstubAllGlobals());

describe('transparency: /v1/contracts as production serves it', () => {
  it('accepts null upgradeable/sourceVerified (external contracts) instead of falling back to "server not reachable"', async () => {
    const items = [
      { chainId: 4663, chain: 'Robinhood Chain', name: 'FeeCollector', address: null, status: 'not deployed', owner: 'Omega', upgradeable: false, sourceVerified: false },
      { chainId: 4663, chain: 'Robinhood Chain', name: 'HoodLock RobinhoodLocker', address: '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f', status: 'external (third-party, read-only)', owner: 'HoodLock (not Omega)', upgradeable: null, sourceVerified: null, indexed: true },
    ];
    vi.stubGlobal('fetch', async (url: string) => {
      const path = new URL(url).pathname;
      const body = path === '/v1/contracts' ? { items } : { items: [], note: 'none' };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const x = await fetchApiExtras('https://api.omegavault.tech');
    expect(x.contracts?.map((c) => c.name)).toEqual(['FeeCollector', 'HoodLock RobinhoodLocker']);
    expect(x.teamLedger).not.toBeNull();
  });
});

describe('user-facing wording', () => {
  const all = files(SRC).filter((p) => !p.includes('/ceremony/') && !p.endsWith('claims.test.ts'));

  it('never prints internal blocker ids (B-00x) in pages, components or flows', () => {
    const offenders = all.filter((p) => /\/(pages|components|glass)\//.test(p) || /flows\/(rewards|liquidity|handoff|transparency)\.ts$/.test(p) || p.endsWith('state/settings.ts')).filter((p) => /\bB-0\d\d\b/.test(userText(p)));
    expect(offenders.map((p) => p.slice(SRC.length))).toEqual([]);
  });

  it('never uses forbidden claim words', () => {
    const bad = /prototype|\baudited\b|not reviewed|quantum-proof|untraceable|quantum-encrypted|MEV protection/i;
    expect(all.filter((p) => bad.test(userText(p))).map((p) => p.slice(SRC.length))).toEqual([]);
  });

  it('rewards are described as half of Omega product fees, not of everything Omega makes', () => {
    const text = all.map(userText).join('\n');
    expect(text).not.toMatch(/everything Omega makes/);
    expect(ELIGIBILITY_RULES[0]).toContain('half of Omega’s product fees');
  });

  it('mainnet is not called read-only (swaps, bridges, HoodLock and revokes are Live there)', () => {
    expect(ENV_INFO.mainnet.label).not.toMatch(/read-only/i);
    expect(ENV_INFO.mainnet.short).not.toMatch(/read-only/i);
  });

  it('nav hints do not promise Coming-soon features as working today', () => {
    const hints = [...ROUTES.map((r) => r.hint), ...NAV.flatMap((g) => g.items.map((i) => i.hint))];
    for (const h of hints) {
      expect(h).not.toMatch(/without a trail|earn 50% weekly|earn weekly/i);
    }
  });
});

describe('missions: every step opens something real', () => {
  it('reading steps open their guide, "open your address" opens the explorer, the rest open their screen', async () => {
    const { MISSIONS, missionStepTarget } = await import('../state/missions.ts');
    const help = new Set(readdirSync(new URL('../../../docs/content/user', import.meta.url).pathname).map((f) => `/help/user/${f.replace(/\.md$/, '')}`));
    const ACCOUNT = '0x000000000000000000000000000000000000e2e1';
    for (const m of MISSIONS) {
      for (const st of m.steps) {
        const t = missionStepTarget(m.id, st, 4663, ACCOUNT);
        expect(t.kind, `${m.id}/${st.id}`).not.toBe('none');
        if (st.docPath) expect(t.kind === 'internal' && help.has(t.to), `${m.id}/${st.id} → ${JSON.stringify(t)}`).toBe(true);
        if (st.id === 'explorer-link') expect(t).toEqual({ kind: 'external', href: `https://robinhoodchain.blockscout.com/address/${ACCOUNT}` });
      }
    }
    expect(missionStepTarget('know-your-balances', { id: 'explorer-link' }, 4663, null).kind).toBe('none');
  });
});

describe('error messages', () => {
  it('every error title and body is filled in: no raw {placeholder} reaches the screen', async () => {
    const { ERROR_SPECS, translate } = await import('@omega/domain');
    const { errorParams } = await import('../app/ui.tsx');
    for (const spec of Object.values(ERROR_SPECS)) {
      for (const key of [spec.titleKey, spec.bodyKey]) expect(translate(key, errorParams()), key).not.toMatch(/\{\w+\}/);
    }
    expect(translate('error.slowRpc.body', errorParams({ lastUpdated: '12:00:00' }))).toBe('Data may be out of date. Last update: 12:00:00.');
  });
});
