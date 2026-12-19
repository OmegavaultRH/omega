/**
 * Claims checks for the extension: status labels come from the
 * feature registry, and the copy the claims sweep flagged stays fixed.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FEATURES, getFeature, type FeatureId } from '@omega/domain';

const root = resolve(import.meta.dirname, '../..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const screens = readdirSync(join(root, 'src/ui/screens')).filter((f) => f.endsWith('.tsx'));
const ui = screens.map((f) => [f, read(`src/ui/screens/${f}`)] as const);

describe('extension status labels', () => {
  it('every feature id passed to <Maturity feature> exists in the registry', () => {
    const ids = new Set<string>(FEATURES.map((f) => f.id));
    for (const [f, src] of ui) for (const m of src.matchAll(/<Maturity feature="([a-z0-9-]+)"/g)) expect(ids.has(m[1]!), `${f}: ${m[1]}`).toBe(true);
  });

  it('hard-coded levels are only used for states the registry does not describe', () => {
    const hard = ui.flatMap(([f, src]) => [...src.matchAll(/<Maturity level=("[a-z]+"|\{[^}]+\})[^>]*>/g)].map((m) => `${f}: ${m[0]}`));
    // Live balance data for a watched address; WalletConnect depends on the build's project id; "not on this network".
    for (const h of hard) expect(h, h).toMatch(/Home\.tsx: <Maturity level="live" \/>|WalletConnect\.tsx|Hubs\.tsx: <Maturity level="design" \/>|detail="not on this network"/);
  });

  const uses = (file: string, section: string, feature: FeatureId) => {
    const src = read(`src/ui/screens/${file}`);
    expect(src).toMatch(new RegExp(`${section}[^\\n]*<Maturity feature="${feature}"`));
  };
  it('HoodLock lock, address book and bridge read their label from the registry (all Live)', () => {
    uses('Places.tsx', 'Lock tokens on HoodLock', 'hoodlock-actions');
    uses('Security.tsx', 'Address book', 'address-risk');
    uses('Flows.tsx', 'title="Bridge"', 'public-bridge');
    for (const id of ['hoodlock-actions', 'address-risk', 'public-bridge'] as const) expect(getFeature(id).availability).toBe('Live');
  });
  it('weekly rewards are labelled from the registry and never estimated', () => {
    uses('Places.tsx', 'Weekly rewards', 'weekly-rewards');
    expect(read('src/ui/screens/Places.tsx')).not.toMatch(/Estimated from your locks/);
  });
});

describe('extension copy flagged by the claims sweep', () => {
  const places = read('src/ui/screens/Places.tsx');
  it('the public earnings page is not called coming soon (it is live)', () => {
    expect(places).not.toMatch(/what Omega earns[^\n]*coming soon/i);
    expect(places).toMatch(/omegavault\.tech\/proof/);
  });
  it('the vault fee is the live rate from the deployed fee table, never a "nothing charged today" claim', () => {
    expect(places).toContain("resolveOmegaFee(rc(4663), 'VAULT_WITHDRAW')");
    expect(places).toMatch(/Taking money out has a \$\{formatBps\(r\.data\.bps\)\} Omega fee \(read live from Omega's fee table\)/);
    expect(places).not.toMatch(/No fee is charged today|Once vaults launch/);
  });
  it('no screen claims Omega contracts or fees are not deployed or not charged on Robinhood Chain', () => {
    const files = ['src/ui/screens/Places.tsx', 'src/ui/screens/HoodLock.tsx', 'src/ui/screens/Flows.tsx', 'src/ui/lib/anyToken.ts', 'src/background/app.ts'];
    for (const f of files) expect([f, read(f)]).not.toEqual([f, expect.stringMatching(/once Omega's fee contracts are live|not deployed yet|No fee is charged today|once the Omega swap contract is live/)]);
  });
  it('the manifest description does not lead with the vault', () => {
    // The text may be inline (`description: '…'`) or a shared constant (`const description = '…'`) used by both manifests.
    expect(read('scripts/build.mjs')).toMatch(/description(: | = )'Omega: checked wallet, transaction review and proof for Robinhood Chain\.'/);
  });
  it('store listing, submission guide and image script use no banned or stale wording', () => {
    const text = `${read('store/listing.md')}\n${read('store/submit.md')}\n${read('scripts/store-shots.mjs')}`;
    expect(text).not.toMatch(/early version for testing|Read-only ·|\. Read-only\./);
    expect(text).not.toMatch(/Coming soon until|stays "?Coming soon/i);
    expect(text).not.toContain('\u2014'); // no em dashes in store copy
    expect(text).not.toMatch(/prototype|quantum-proof|anonymous|untraceable|invisible|quantum-encrypted|MEV protection|\baudit/i);
  });
});
