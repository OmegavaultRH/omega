/**
 * $OMEGA in the extension: the official token comes from packages/domain/src/omegaToken.ts (same source as the web
 * app), shows in the balances with its verified logo, copies get the shared scam warning, and the Rewards screen
 * shows it as Live with the official address.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getFeature, OMEGA_TOKEN, omegaScamWarning, omegaToken } from '@omega/domain';
import { verifiedToken } from '@omega/tokens/list';
import { planTokenLogo } from '@omega/tokens/policy';
import { tokensFor } from '../ui/lib/chain.ts';
import { knownToken } from '../ui/lib/tokenCall.ts';
import { registryTokens } from '../ui/lib/anyToken.ts';
import { balanceSubtitle, isOmega, officialOmega, omegaCopyOf, omegaCopyWarning, omegaExplorerUrl } from '../ui/lib/omega.ts';

const root = resolve(import.meta.dirname, '../..');
const src = (p: string) => readFileSync(resolve(root, p), 'utf8');
const OMEGA = OMEGA_TOKEN[4663]!.address;
const FAKE = '0x1111111111111111111111111111111111111111';

describe('official $OMEGA (shared registry)', () => {
  it('is the address in packages/domain, on Robinhood Chain only', () => {
    expect(officialOmega(4663)).toEqual(omegaToken(4663));
    expect(officialOmega(4663)!.address).toBe(OMEGA);
    expect(officialOmega(46630)).toBeNull();
    expect(isOmega(4663, OMEGA)).toBe(true);
    expect(isOmega(4663, OMEGA.toUpperCase().replace('0X', '0x'))).toBe(true);
    expect(isOmega(4663, FAKE)).toBe(false);
    expect(isOmega(46630, OMEGA)).toBe(false);
    expect(isOmega(4663, 'native')).toBe(false);
  });

  it('is in the wallet token list and balances, trusted by address, right after ETH', () => {
    const list = tokensFor(4663);
    expect(list[1]).toMatchObject({ symbol: 'OMEGA', address: OMEGA, decimals: 18 });
    expect(registryTokens(4663).find((t) => t.address === OMEGA)).toMatchObject({ checked: true });
    expect(knownToken(4663, OMEGA)).toMatchObject({ symbol: 'OMEGA', trusted: true });
    expect(balanceSubtitle(4663, OMEGA, 'Omega')).toBe(`Official $OMEGA · ${OMEGA.slice(0, 6)}…${OMEGA.slice(-4)}`);
    expect(balanceSubtitle(4663, FAKE, 'Omega')).toBe('Omega');
  });

  it('shows its verified logo through the existing token logo mechanism', () => {
    const v = verifiedToken(4663, OMEGA);
    expect(v).toMatchObject({ symbol: 'OMEGA', kind: 'crypto' });
    expect(planTokenLogo({ chainId: 4663, address: OMEGA, symbol: 'OMEGA', name: 'Omega' }, { trusted: true }).kind).toBe('verified');
  });

  it('has an explorer link for the official address', () => {
    expect(omegaExplorerUrl(4663)).toMatch(new RegExp(`${OMEGA}$`, 'i'));
    expect(omegaExplorerUrl(46630)).toBeNull();
  });
});

describe('copies of $OMEGA get the shared scam warning', () => {
  it('flags a symbol or name copy at any other address, never the official one', () => {
    expect(omegaCopyOf(4663, FAKE, 'Omega', 'OMEGA')).toBe('symbol');
    expect(omegaCopyOf(4663, FAKE, 'x', 'ΩMEGA')).toBe('symbol');
    expect(omegaCopyOf(4663, FAKE, 'x', '0MEGA2')).toBe('symbol');
    expect(omegaCopyOf(4663, FAKE, 'Omega Coin', 'OCN')).toBe('name');
    expect(omegaCopyOf(4663, OMEGA, 'Omega', 'OMEGA')).toBeNull();
    expect(omegaCopyOf(4663, 'native', 'Omega', 'OMEGA')).toBeNull();
    expect(omegaCopyOf(4663, FAKE, 'USD Coin', 'USDC')).toBeNull();
  });

  it('uses omegaScamWarning word for word', () => {
    expect(omegaCopyWarning(4663, FAKE, 'Omega', 'OMEGA')).toBe(omegaScamWarning());
    expect(omegaScamWarning()).toMatch(/every other token named OMEGA is a fake/);
    expect(omegaCopyWarning(4663, OMEGA, 'Omega', 'OMEGA')).toBeNull();
  });

  it('is shown where tokens are picked, swapped and approved', () => {
    const any = src('src/ui/AnyToken.tsx');
    expect(any).toMatch(/omegaCopyWarning/);
    expect(any).toMatch(/x-omega-copy-opt-/); // picker rows
    expect(any).toMatch(/\{t \? <OmegaCopyNote t=\{t\} \/> : null\}/); // chosen token in the swap form
    expect(any).toMatch(/<OmegaCopyNote t=\{token\} \/>/); // token check before a swap
    expect(src('src/ui/tokens.tsx')).toMatch(/w-omega-copy/); // approval windows
  });
});

describe('Rewards screen', () => {
  it('$OMEGA is Live in the shared maturity registry and the screen uses it', () => {
    expect(getFeature('omega-token').availability).toBe('Live');
    const places = src('src/ui/screens/Places.tsx');
    expect(places).toMatch(/<Section title="\$OMEGA" aside=\{<Maturity feature="omega-token" \/>\}>/);
    expect(places).toMatch(/omegaLiveText\(t\)/);
    expect(places).toMatch(/omegaExplorerUrl\(4663\)/);
    expect(places).not.toMatch(/Launched on Pons/);
  });

  it('rewards wording is governed by economicsState, with the shared risk line and no promised return', () => {
    const places = src('src/ui/screens/Places.tsx');
    expect(places).toMatch(/economicsState\(\)\.rewards \?/);
    expect(places).toMatch(/OMEGA_TOKEN_TEXT\.risk/);
    expect(places).not.toMatch(/\bAPY\b|\bAPR\b|guarantee/i);
  });

  it('the README no longer calls $OMEGA coming soon', () => {
    const readme = src('README.md');
    expect(readme).not.toMatch(/\$OMEGA token coming soon/);
    expect(readme).toMatch(/\| Rewards & proof:[^\n]*\$OMEGA[^\n]*\| Live/);
  });
});

describe('status labels follow the shared maturity registry', () => {
  it('privacy, vaults and device linking are Live, so the extension no longer calls them launching soon', () => {
    for (const id of ['privacy-pools', 'pq-vault', 'device-authorization'] as const) expect(getFeature(id).availability).toBe('Live');
    const onb = src('src/ui/screens/Onboarding.tsx');
    expect(onb).toMatch(/featureLevel\('privacy-pools'\) === 'live' && featureLevel\('pq-vault'\) === 'live' \? '' : ' \(launching soon\)'/);
    const sec = src('src/ui/screens/Security.tsx');
    expect(sec).toMatch(/featureLevel\('device-authorization'\) === 'live' \?/);
    expect(sec).toMatch(/Link another device to your vault by code/);
  });

  it('WalletConnect stays Coming soon without a project id', () => {
    expect(src('src/ui/screens/WalletConnect.tsx')).toMatch(/<Section title="Coming soon">/);
  });
});
