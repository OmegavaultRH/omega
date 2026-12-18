import { describe, expect, it } from 'vitest';
import { foldTokenText, isOfficialOmega, OMEGA_TOKEN, OMEGA_TOKEN_TEXT, omegaLaunchText, omegaLookalike, omegaScamWarning, omegaSwapPath, omegaToken, ponsTokenUrl, type OmegaTokenInfo } from './omegaToken.ts';

// Synthetic address only. The real one is set in OMEGA_TOKEN after the Pons launch.
const SYN = '0x00000000000000000000000000000000000c0de1' as const;
const reg: Record<number, OmegaTokenInfo | null> = {
  4663: { chainId: 4663, address: SYN, symbol: 'OMEGA', name: 'OMEGA', decimals: 18, totalSupply: '1000000000', launchpad: 'pons-v3', launchTx: null },
};

describe('$OMEGA token config', () => {
  it('is one entry per chain, valid when set', () => {
    expect(Object.keys(OMEGA_TOKEN)).toEqual(['4663']);
    const t = OMEGA_TOKEN[4663];
    if (t) {
      expect(t.address).toMatch(/^0x[0-9a-f]{40}$/);
      expect(t.decimals).toBe(18);
      expect(t.symbol).toBe('OMEGA');
    } else expect(omegaToken()).toBeNull();
  });
  it('null until launch: no swap path, nothing is official', () => {
    expect(omegaToken(4663, { 4663: null })).toBeNull();
    expect(omegaSwapPath(4663, { 4663: null })).toBeNull();
    expect(isOfficialOmega(4663, SYN, { 4663: null })).toBe(false);
  });
  it('after launch: swap deep link, Pons page, official check by address only', () => {
    expect(omegaSwapPath(4663, reg)).toBe(`/swap?in=ETH&out=${SYN}`);
    expect(ponsTokenUrl(SYN.toUpperCase().replace('0X', '0x'))).toBe(`https://ponsfamily.com/launchpad/${SYN}`);
    expect(isOfficialOmega(4663, SYN.toUpperCase().replace('0X', '0x'), reg)).toBe(true);
    expect(isOfficialOmega(4663, '0x00000000000000000000000000000000000c0de2', reg)).toBe(false);
    expect(isOfficialOmega(46630, SYN, reg)).toBe(false);
  });
  it('rejects a mixed-case or malformed configured address', () => {
    expect(() => omegaToken(4663, { 4663: { ...reg[4663]!, address: '0xABC' as `0x${string}` } })).toThrow(/lowercase/);
  });
  it('launch-aware wording flips when the address is set', () => {
    expect(omegaLaunchText('pending text', { 4663: null })).toBe('pending text');
    expect(omegaLaunchText('pending text', reg)).toBe(`$OMEGA is live on Robinhood Chain: ${SYN}. Check it on omegavault.tech/token.`);
    expect(omegaScamWarning({ 4663: null })).toMatch(/has not launched; anyone offering it is a scammer/);
    expect(omegaScamWarning(reg)).toMatch(/^Only the address on omegavault\.tech\/token is \$OMEGA; every other token named OMEGA is a fake\.$/);
  });
  it('wording keeps the founder phrasing and makes no promises', () => {
    expect(OMEGA_TOKEN_TEXT.pending).toBe('$OMEGA launches on Pons. The official address will appear here.');
    const all = Object.values(OMEGA_TOKEN_TEXT).join(' ').toLowerCase();
    for (const bad of ['coming soon', 'guarantee', 'apy', 'apr', 'moon', 'price target']) expect(all).not.toContain(bad);
  });
});

describe('$OMEGA copycat detection', () => {
  it('folds look-alike letters', () => {
    expect(foldTokenText('ΩMEGA')).toBe('OMEGA');
    expect(foldTokenText('0mega')).toBe('OMEGA');
    expect(foldTokenText('$OMEGA')).toBe('OMEGA');
    expect(foldTokenText('ОМЕГА')).not.toBe('OMEGA'); // Cyrillic spelling differs; non-ASCII is flagged separately
  });
  it('symbol copies are "symbol", name-only copies are "name"', () => {
    for (const sym of ['OMEGA', '$OMEGA', 'omega', 'ΩMEGA', '0MEGA', 'OMEGA2', 'O.M.E.G.A']) expect(omegaLookalike('Anything', sym)).toBe('symbol');
    expect(omegaLookalike('Omega Inu', 'OINU')).toBe('name');
    expect(omegaLookalike('The 0mega Vault', 'TOV')).toBe('name');
    expect(omegaLookalike('Mega Dog', 'MDOG')).toBeNull();
    expect(omegaLookalike('OMG', 'OMG')).toBeNull();
  });
});
