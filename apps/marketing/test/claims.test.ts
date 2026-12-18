import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { apiDownText } from '../src/lib/apiText.ts';
import { docsLink } from '../src/lib/docsLink.ts';
import { LEGAL_PAGES, buildRouteMeta } from '../src/content/meta.ts';
import { PRODUCTS } from '../src/content/products.ts';
import { FEATURES } from '../../../packages/domain/src/maturity.ts';

const SRC = resolve(__dirname, '../src');
const files = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? files(p) : /\.(tsx?|json)$/.test(f) ? [p] : []; });
const all = files(SRC).map((p) => ({ p, s: readFileSync(p, 'utf8') }));

describe('marketing claims', () => {
  it('uses no banned public wording', () => {
    const banned = /prototype|\baudit(ed)?\b|not reviewed|reviewed by (counsel|a lawyer)|quantum-proof|anonym|untraceable|invisible|quantum-encrypted|MEV protection/i;
    // omega.audit is a storage key name, not public wording
    const hits = all.flatMap(({ p, s }) => s.split('\n').filter((l) => banned.test(l.replace(/omega\.audit/g, ''))).map((l) => `${p}: ${l.trim().slice(0, 100)}`));
    expect(hits).toEqual([]);
  });
  it('never says the 40/50/10 split covers everything Omega makes', () => {
    const wrong = /everything Omega makes|platform earnings|every fee Omega earns/i;
    expect(all.filter(({ s }) => wrong.test(s)).map(({ p }) => p)).toEqual([]);
  });
  it('never prints internal blocker ids or stale "not deployed/hosted" claims', () => {
    const wrong = /\(B-0\d\d\)|not deployed (anywhere|publicly)|portal is not hosted|No hosted API/;
    expect(all.filter(({ s }) => wrong.test(s)).map(({ p }) => p)).toEqual([]);
  });
  it('every product feature id exists in the registry', () => {
    const ids = new Set(FEATURES.map((f) => f.id));
    expect(PRODUCTS.flatMap((p) => p.featureIds).filter((id) => !ids.has(id as never))).toEqual([]);
  });
  it('route meta covers every product and legal page', () => {
    const paths = buildRouteMeta(FEATURES).map((r) => r.path);
    for (const p of PRODUCTS) expect(paths).toContain(`/products/${p.id}`);
    for (const l of LEGAL_PAGES) expect(paths).toContain(`/legal/${l.slug}`);
  });
});

describe('apiDownText', () => {
  const api = 'https://api.omegavault.tech/v1';
  it('explains a 5xx without claiming the API does not exist', () => {
    const t = apiDownText('HTTP 503 · unavailable: maintenance', api);
    expect(t).toContain('api.omegavault.tech');
    expect(t).toMatch(/not answering right now/);
    expect(t).not.toMatch(/not deployed/);
  });
  it('handles rate limits, network failures and bad data', () => {
    expect(apiDownText('HTTP 429', api)).toMatch(/busy/);
    expect(apiDownText('HTTP 404', api)).toMatch(/HTTP 404/);
    expect(apiDownText(`No response from ${api}`, api)).toMatch(/could not be reached/);
    expect(apiDownText('unexpected shape', api)).toMatch(/could not check/);
  });
});

describe('docsLink', () => {
  const D = 'https://docs.omegavault.tech';
  it('maps legal pages to site routes and other docs to the portal', () => {
    expect(docsLink('./risk-disclosures.md', LEGAL_PAGES, D)).toBe('/legal/risk');
    expect(docsLink('../user/fees.md#caps', LEGAL_PAGES, D)).toBe('https://docs.omegavault.tech/user/fees#caps');
    expect(docsLink('../developers/api.md', LEGAL_PAGES, D + '/')).toBe('https://docs.omegavault.tech/developers/api');
    expect(docsLink('../status/index.md', LEGAL_PAGES, D)).toBe('/status');
    expect(docsLink('https://example.org', LEGAL_PAGES, D)).toBe('https://example.org');
    expect(docsLink('../../contracts/src/Foo.sol', LEGAL_PAGES, D)).toBeNull();
  });
});
