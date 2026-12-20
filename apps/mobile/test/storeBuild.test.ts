/**
 * Store build (Omega Wallet, tech.omegavault.app): what the App Store / Google Play build hides, the app-side
 * availability override, and the in-app privacy policy link. See src/lib/storeBuild.ts and
 * store/review-checklist.md section 5.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { getFeature, type FeatureId } from '@omega/domain';
import {
  APP_NAME,
  PRIVACY_POLICY_URL,
  STORE_BUILD_HIDDEN_ROUTES,
  STORE_BUILD_HIDDEN_TABS,
  STORE_BUILD_HIDES_TOKEN_PROMOTION,
  STORE_BUILD_HIDES_UNFINISHED,
  STORE_BUILD_READY_ON_PHONE,
  TERMS_URL,
} from '../src/lib/storeBuild';
import { PHONE_SIGNED, phoneAvailability, phoneSendAvailability, phoneWalletAvailability } from '../src/lib/phoneAvailability';
import { MORE_GROUPS, VISIBLE_TAB_ITEMS } from '../src/lib/nav';
import { code, read, REPO, ROOT, SCREENS, shipped, storeView } from './storeView';



describe('store build switches', () => {
  it('both switches are on, in one module', () => {
    expect(STORE_BUILD_HIDES_TOKEN_PROMOTION).toBe(true);
    expect(STORE_BUILD_HIDES_UNFINISHED).toBe(true);
    expect(APP_NAME).toBe('Omega Wallet');
    const flagUsers = SCREENS.filter((f) => /STORE_BUILD_HIDES_(TOKEN_PROMOTION|UNFINISHED)/.test(read(f)) && !f.endsWith('storeBuild.ts'));
    for (const f of flagUsers) expect([f, /from '[./]*(src\/)?lib\/storeBuild'|from '\.\/storeBuild'/.test(read(f))]).toEqual([f, true]);
  });

  it('strips a guarded branch (helper self-check)', () => {
    expect(storeView("{FLAG ? null : (<Btn label=\"Buy\" />)} keep", 'FLAG')).toBe('{FLAG ? null : null} keep');
    expect(storeView("x = FLAG ? (<A />) : (<B disabled />);", 'FLAG')).toBe('x = FLAG ? (<A />) : null;');
    expect(storeView("FLAG ? { t: 'a' } : { t: 'b' }", 'FLAG')).toBe("FLAG ? { t: 'a' } : null");
    expect(storeView("useState(FLAG ? '' : (token()))", 'FLAG')).toBe("useState(FLAG ? '' : null)");
    expect(storeView("push(FLAG ? '/a' : '/b')", 'FLAG')).toBe("push(FLAG ? '/a' : null)");
  });
});

describe('no token promotion in the phone app (Apple 3.1.5(iv), Play blockchain content)', () => {
  const BANNED = [/OMEGA_TOKEN_TEXT\.(buy|earn|earnDetail|noEarningsYet)/, /ponsTokenUrl\(/, /\$OMEGA on Pons/, /Buy \$OMEGA/, /WHO EARNS/, /\{SPLIT_LINE\}/, /earn \d+%/i, /WEEKLY REWARDS/, /getFeature\('(weekly-rewards|revenue-split|omega-token)'\)/];
  it('no buy button, Pons link, earnings or fee-share text is left outside the flag', () => {
    const hits = SCREENS.filter((f) => f.startsWith('app/') || f.startsWith('src/ui') || f === 'src/lib/nav.ts').flatMap((f) => BANNED.filter((b) => b.test(shipped(f))).map((b) => `${f}: ${b}`));
    expect(hits).toEqual([]);
  });

  it('the Rewards screen keeps the HoodLock locks and the lock / take out action, described neutrally', () => {
    const s = shipped('app/rewards.tsx').split('export default function')[1]!;
    expect(s).toContain('YOUR HOODLOCK LOCKS');
    expect(s).toContain("router.push('/hoodlock'");
    expect(s).not.toMatch(/\bearn|WEEKLY|Rewards & proof|\$OMEGA ·/);
    // The fee-split figures are not even fetched.
    expect(code(read('app/rewards.tsx'))).toContain("useLoad(STORE_BUILD_HIDES_TOKEN_PROMOTION ? null : 'api'");
    expect(s).toContain('useLoad(STORE_BUILD_HIDES_TOKEN_PROMOTION ? null : null');
    const entry = MORE_GROUPS.flatMap((g) => g.items).find((e) => e.route === '/rewards')!;
    expect(entry.title).toBe('Your HoodLock locks');
    expect(`${entry.title} ${entry.line}`).not.toMatch(/reward|earn|\$OMEGA/i);
  });

  it('HoodLock never prefills the $OMEGA token in the store build', () => {
    expect(shipped('app/hoodlock.tsx')).not.toMatch(/omegaToken\(4663\)/);
  });
});

describe('no coming-soon teasers (Apple 2.1)', () => {
  // Every screen is reachable in the store build, the Privacy tab and the pool screens (app/pool) included.
  const REACHABLE = SCREENS.filter((f) => f.startsWith('app/') || f.startsWith('src/ui'));

  it('no disabled-by-design button and no "coming soon" text outside the flag', () => {
    const teaser = /<Btn\b[^>]*\sdisabled(\s+hint=|\s+\/>|\s+label=|\s+kind=)/;
    const soon = /coming soon|launching soon|isn't in the phone app|gets them later|comes later|in development/i;
    const hits = REACHABLE.flatMap((f) => {
      const s = shipped(f);
      return [...(teaser.test(s) ? [`${f}: disabled teaser button`] : []), ...(soon.test(s.replace(/'(Live|Launching soon|Coming soon)'/g, '')) ? [`${f}: ${s.match(soon)![0]}`] : [])];
    });
    expect(hits).toEqual([]);
  });

  it('the Privacy tab is in the tab bar: privacy pools and stealth addresses work on the phone', () => {
    expect(STORE_BUILD_HIDDEN_TABS.size).toBe(0);
    expect(VISIBLE_TAB_ITEMS.map((t) => t.name)).toEqual(['index', 'swap', 'move', 'privacy', 'more']);
    expect(read('app/(tabs)/_layout.tsx')).toContain('VISIBLE_TAB_ITEMS');
    const privacy = shipped('app/(tabs)/privacy.tsx');
    expect(privacy).not.toMatch(/<Redirect\b/);
    // Every pool action the tab offers has its screen, and each runs the shared pipeline (no stand-in text).
    for (const r of ['deposit', 'withdraw', 'exit', 'backup']) {
      expect(privacy).toContain(`'/pool/${r}'`);
      expect(existsSync(path.join(ROOT, `app/pool/${r}.tsx`))).toBe(true);
    }
    expect(shipped('app/pool/deposit.tsx')).toContain('startDeposit(');
    expect(shipped('app/pool/withdraw.tsx')).toMatch(/proveAction\(readClient\(\), net, prep/);
    expect(shipped('app/pool/exit.tsx')).toContain('prepareExit(');
    // Nothing on the tab points to the website for the pools, and the hidden prover is mounted at the root.
    expect(privacy).not.toMatch(/app\.omegavault\.tech|use the website/i);
    expect(code(read('app/_layout.tsx'))).toContain('<ProverWebView />');
    const routes = MORE_GROUPS.flatMap((g) => g.items.map((e) => e.route));
    for (const r of STORE_BUILD_HIDDEN_ROUTES) expect(routes).not.toContain(r);
    expect(routes).toContain('/stealth');
    expect(shipped('app/(tabs)/index.tsx')).toContain("router.push('/privacy')");
  });

  it('the Send tab offers only the kinds that work on the phone (no privacy-pool send)', () => {
    const s = shipped('app/(tabs)/move.tsx');
    expect(s).toMatch(/const KINDS: readonly Kind\[\] = STORE_BUILD_HIDES_UNFINISHED \? \['public', 'stealth'\]/);
    expect(s).not.toContain("router.push('/privacy?step=code')");
  });
});

describe('availability override: implemented and tested on the phone = available in the store build', () => {
  // Where each override is built and tested in this app. Adding an id to STORE_BUILD_READY_ON_PHONE needs a row here.
  const EVIDENCE: Record<string, { screen: string; test: string }> = {
    mobile: { screen: 'app/_layout.tsx', test: 'test/storeConfig.test.ts' },
    'mobile-wallet-send': { screen: 'app/(tabs)/move.tsx', test: 'test/sendPlan.test.ts' },
    'mobile-wallet-swap': { screen: 'app/(tabs)/swap.tsx', test: 'test/omegaRouterSwap.test.ts' },
    'pq-vault': { screen: 'app/vault/manage.tsx', test: 'test/vaultPhone.test.ts' },
    'vault-recovery': { screen: 'app/vault/recover.tsx', test: 'test/vaultWords.test.ts' },
    'device-authorization': { screen: 'app/pair/scan.tsx', test: 'test/pairing.test.ts' },
    'partner-bridges': { screen: 'app/bridge.tsx', test: 'test/bridgeRoutes.test.ts' },
    'public-swap': { screen: 'app/(tabs)/swap.tsx', test: 'test/omegaSwap.test.ts' },
    'hoodlock-actions': { screen: 'app/hoodlock.tsx', test: 'test/parity.test.ts' },
    'stealth-addresses': { screen: 'app/stealth.tsx', test: 'test/claims.test.ts' },
    'public-bridge': { screen: 'app/bridge.tsx', test: 'test/officialBridge.test.ts' },
    'public-bridge-deposits': { screen: 'app/bridge.tsx', test: 'test/officialBridge.test.ts' },
    'privacy-pools': { screen: 'app/(tabs)/privacy.tsx', test: 'test/privacyPhone.fork.test.ts' },
    'quantum-privacy-pools': { screen: 'app/pool/deposit.tsx', test: 'test/privacyNotes.test.ts' },
  };

  it('every override has a screen and a test in this app', () => {
    expect([...STORE_BUILD_READY_ON_PHONE].sort()).toEqual(Object.keys(EVIDENCE).sort());
    for (const [id, e] of Object.entries(EVIDENCE)) {
      expect(() => getFeature(id as FeatureId), id).not.toThrow();
      expect([id, existsSync(path.join(ROOT, e.screen)), existsSync(path.join(ROOT, e.test))]).toEqual([id, true, true]);
    }
  });

  it('never covers features the phone cannot do', () => {
    for (const id of ['shielded-swaps', 'private-sends', 'private-bridge-out', 'private-swap', 'private-bridge', 'walletconnect', 'protected-liquidity', 'extension', 'extension-wallet'] as const) expect([id, STORE_BUILD_READY_ON_PHONE.has(id)]).toEqual([id, false]);
  });

  it('features on the list show their own registry label (Live today), the phone wallet is Live, the rest stay capped', () => {
    expect(getFeature('mobile-wallet-send').availability).toBe('Coming soon'); // the shared registry is unchanged
    expect(phoneWalletAvailability()).toBe('Live');
    expect(phoneAvailability('mobile')).toBe('Live');
    expect(phoneAvailability('mobile-wallet-swap')).toBe('Live');
    for (const id of STORE_BUILD_READY_ON_PHONE) if (!['mobile', 'mobile-wallet-send', 'mobile-wallet-swap'].includes(id)) expect([id, phoneAvailability(id)]).toEqual([id, getFeature(id).availability]);
    for (const id of ['pq-vault', 'vault-recovery', 'device-authorization'] as const) expect([id, phoneAvailability(id)]).toEqual([id, 'Live']);
    // Not on the list: still capped by the phone wallet's registry entry.
    for (const id of PHONE_SIGNED) if (!STORE_BUILD_READY_ON_PHONE.has(id)) expect([id, phoneAvailability(id)]).toEqual([id, getFeature('mobile-wallet-send').availability]);
    // A send kind is never more available than the kind itself.
    expect(phoneSendAvailability('private-sends')).toBe(getFeature('private-sends').availability === 'Live' ? 'Live' : getFeature('private-sends').availability);
    expect(phoneSendAvailability('stealth-addresses')).toBe('Live');
  });
});

describe('privacy policy and terms inside the app (Apple 5.1.1(i))', () => {
  it('links the public policy and terms pages, which exist on the marketing site', () => {
    expect(PRIVACY_POLICY_URL).toBe('https://omegavault.tech/privacy-policy');
    expect(TERMS_URL).toBe('https://omegavault.tech/terms');
    const app = readFileSync(path.join(REPO, 'apps/marketing/src/App.tsx'), 'utf8');
    expect(app).toContain("path === '/privacy-policy'");
    expect(app).toContain("path === '/terms'");
  });

  it('Settings and the onboarding footer show the links', () => {
    const legal = read('src/ui/legal.tsx');
    expect(legal).toMatch(/title: 'Privacy policy', url: PRIVACY_POLICY_URL/);
    expect(legal).toMatch(/title: 'Terms', url: TERMS_URL/);
    expect(legal).toContain('Linking.openURL');
    expect(shipped('app/settings.tsx')).toContain('<LegalRows />');
    expect(shipped('app/onboarding.tsx')).toContain('<LegalFooter />');
  });

  it('the policy has a section for the phone app', () => {
    const policy = readFileSync(path.join(REPO, 'apps/marketing/src/content/privacyPolicy.ts'), 'utf8');
    expect(policy).toContain('PHONE_APP_HOSTS');
    expect(readFileSync(path.join(REPO, 'apps/marketing/src/routes/PrivacyPolicy.tsx'), 'utf8')).toContain('The Omega Wallet phone app');
  });
});

describe('the app names itself Omega Wallet', () => {
  it('Face ID prompts and the app-name strings say Omega Wallet, not OMEGA', () => {
    expect(read('src/wallet/keystore.ts')).toContain("authenticationPrompt: 'Unlock your Omega Wallet'");
    expect(read('src/platform/secureKeys.ts')).toContain("'Unlock your Omega Wallet vault key'");
    const hits = SCREENS.filter((f) => f.startsWith('app/') || f.startsWith('src/ui') || f.startsWith('src/screens')).flatMap((f) => {
      const s = shipped(f).replace(/\$OMEGA|OMEGA_[A-Z_]+|OMEGA FEE|'OMEGA'|"OMEGA"/g, '');
      return /\bOMEGA\b/.test(s) ? [`${f}: ${s.match(/.{0,40}\bOMEGA\b.{0,40}/)![0]}`] : [];
    });
    expect(hits).toEqual([]);
  });
});
