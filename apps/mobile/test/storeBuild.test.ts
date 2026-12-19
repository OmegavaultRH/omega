/**
 * Store build (Omega Wallet, tech.omegavault.app): what the App Store / Google Play build hides, the app-side
 * availability override, and the in-app privacy policy link. See src/lib/storeBuild.ts and
 * store/review-checklist.md section 5.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '../..');
const read = (f: string) => readFileSync(path.join(ROOT, f), 'utf8');
const files = (dir: string): string[] =>
  readdirSync(path.join(ROOT, dir)).flatMap((f) => {
    const rel = path.join(dir, f);
    return statSync(path.join(ROOT, rel)).isDirectory() ? files(rel) : /\.tsx?$/.test(f) && !/\.generated\./.test(f) ? [rel] : [];
  });
/** Comments out of the way, so a sentence in a comment never counts as text on screen. */
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '');

/** Index just past the bracket group that opens at `i` ( "(" or "{" ). */
function skipGroup(s: string, i: number): number {
  const open = s[i]!;
  const close = open === '(' ? ')' : '}';
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === open) depth++;
    else if (s[j] === close && --depth === 0) return j + 1;
  }
  throw new Error('unbalanced');
}

/**
 * The source as the store build renders it: for every `FLAG ? A : B` where B is a bracket group, drop B (the branch
 * a true flag never runs). Used to prove the hidden text and buttons sit only behind the flag.
 */
function storeView(src: string, flag: string): string {
  let out = src;
  const re = new RegExp(`\\b${flag}\\s*\\?\\s*`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(out))) {
    let i = m.index + m[0].length;
    if (out.startsWith('null', i)) i += 4;
    else if (out[i] === "'") i = out.indexOf("'", i + 1) + 1;
    else if (out[i] === '(' || out[i] === '{') i = skipGroup(out, i);
    else continue;
    const colon = out.slice(i).match(/^\s*:\s*/);
    if (!colon) continue;
    const b = i + colon[0].length;
    if (out[b] !== '(' && out[b] !== '{') continue;
    out = out.slice(0, b) + 'null' + out.slice(skipGroup(out, b));
    re.lastIndex = b;
  }
  return out;
}
const shipped = (f: string) => storeView(storeView(code(read(f)), 'STORE_BUILD_HIDES_TOKEN_PROMOTION'), 'STORE_BUILD_HIDES_UNFINISHED');
const SCREENS = [...files('app'), ...files('src')];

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
  });
});

describe('no token promotion in the phone app (Apple 3.1.5(iv), Play blockchain content)', () => {
  const BANNED = [/OMEGA_TOKEN_TEXT\.(buy|earn|earnDetail|noEarningsYet)/, /ponsTokenUrl\(/, /\$OMEGA on Pons/, /Buy \$OMEGA/, /WHO EARNS/, /\{SPLIT_LINE\}/, /earn \d+%/i, /WEEKLY REWARDS/, /getFeature\('(weekly-rewards|revenue-split|omega-token)'\)/];
  it('no buy button, Pons link, earnings or fee-share text is left outside the flag', () => {
    // app/(tabs)/privacy.tsx: unreachable in the store build (redirects to Stealth addresses).
    const hits = SCREENS.filter((f) => f !== 'app/(tabs)/privacy.tsx').filter((f) => f.startsWith('app/') || f.startsWith('src/ui') || f === 'src/lib/nav.ts').flatMap((f) => BANNED.filter((b) => b.test(shipped(f))).map((b) => `${f}: ${b}`));
    expect(hits).toEqual([]);
  });

  it('the Rewards screen keeps the HoodLock locks and the lock / take out action, described neutrally', () => {
    const s = shipped('app/rewards.tsx').split('export default function')[1]!;
    expect(s).toContain('YOUR HOODLOCK LOCKS');
    expect(s).toContain("router.push('/hoodlock'");
    expect(s).not.toMatch(/\bearn|WEEKLY|Rewards & proof|\$OMEGA ·/);
    // The fee-split figures are not even fetched.
    expect(s).toContain("useLoad(STORE_BUILD_HIDES_TOKEN_PROMOTION ? null : 'api'");
    const entry = MORE_GROUPS.flatMap((g) => g.items).find((e) => e.route === '/rewards')!;
    expect(entry.title).toBe('Your HoodLock locks');
    expect(`${entry.title} ${entry.line}`).not.toMatch(/reward|earn|\$OMEGA/i);
  });

  it('HoodLock never prefills the $OMEGA token in the store build', () => {
    expect(shipped('app/hoodlock.tsx')).not.toMatch(/omegaToken\(4663\)/);
  });
});

describe('no coming-soon teasers (Apple 2.1)', () => {
  // The Privacy tab's own screen redirects to Stealth addresses in the store build (checked below).
  const REACHABLE = SCREENS.filter((f) => f !== 'app/(tabs)/privacy.tsx' && (f.startsWith('app/') || f.startsWith('src/ui')));

  it('no disabled-by-design button and no "coming soon" text outside the flag', () => {
    const teaser = /<Btn\b[^>]*\sdisabled(\s+hint=|\s+\/>|\s+label=|\s+kind=)/;
    const soon = /coming soon|launching soon|isn't in the phone app|gets them later|comes later|in development/i;
    const hits = REACHABLE.flatMap((f) => {
      const s = shipped(f);
      return [...(teaser.test(s) ? [`${f}: disabled teaser button`] : []), ...(soon.test(s.replace(/'(Live|Launching soon|Coming soon)'/g, '')) ? [`${f}: ${s.match(soon)![0]}`] : [])];
    });
    expect(hits).toEqual([]);
  });

  it('the Privacy tab is out of the tab bar and its route redirects to Stealth addresses', () => {
    expect(STORE_BUILD_HIDDEN_TABS.has('privacy')).toBe(true);
    expect(VISIBLE_TAB_ITEMS.map((t) => t.name)).toEqual(['index', 'swap', 'move', 'more']);
    expect(read('app/(tabs)/_layout.tsx')).toContain('VISIBLE_TAB_ITEMS');
    expect(code(read('app/(tabs)/privacy.tsx'))).toMatch(/if \(STORE_BUILD_HIDES_UNFINISHED\) return <Redirect href="\/stealth" \/>/);
    const routes = MORE_GROUPS.flatMap((g) => g.items.map((e) => e.route));
    for (const r of STORE_BUILD_HIDDEN_ROUTES) expect(routes).not.toContain(r);
    expect(routes).toContain('/stealth');
    expect(shipped('app/(tabs)/index.tsx')).not.toContain("router.push('/privacy')");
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
  };

  it('every override has a screen and a test in this app', () => {
    expect([...STORE_BUILD_READY_ON_PHONE].sort()).toEqual(Object.keys(EVIDENCE).sort());
    for (const [id, e] of Object.entries(EVIDENCE)) {
      expect(() => getFeature(id as FeatureId), id).not.toThrow();
      expect([id, existsSync(path.join(ROOT, e.screen)), existsSync(path.join(ROOT, e.test))]).toEqual([id, true, true]);
    }
  });

  it('never covers features the phone cannot do', () => {
    for (const id of ['privacy-pools', 'quantum-privacy-pools', 'shielded-swaps', 'private-sends', 'private-bridge-out', 'private-swap', 'private-bridge', 'walletconnect', 'protected-liquidity', 'public-bridge', 'public-bridge-deposits', 'extension', 'extension-wallet'] as const) expect([id, STORE_BUILD_READY_ON_PHONE.has(id)]).toEqual([id, false]);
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
    // app/(tabs)/privacy.tsx: unreachable in the store build (redirects to Stealth addresses).
    const hits = SCREENS.filter((f) => f !== 'app/(tabs)/privacy.tsx').filter((f) => f.startsWith('app/') || f.startsWith('src/ui') || f.startsWith('src/screens')).flatMap((f) => {
      const s = shipped(f).replace(/\$OMEGA|OMEGA_[A-Z_]+|OMEGA FEE|'OMEGA'|"OMEGA"/g, '');
      return /\bOMEGA\b/.test(s) ? [`${f}: ${s.match(/.{0,40}\bOMEGA\b.{0,40}/)![0]}`] : [];
    });
    expect(hits).toEqual([]);
  });
});
