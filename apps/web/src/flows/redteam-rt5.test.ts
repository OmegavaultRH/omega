/**
 * Red team RT5, fixed behaviour: recipient inputs refuse a mistyped EIP-55 checksum (L2); the Omega swap check compares
 * route legs with a PINNED venue list, not with the legs themselves (allowedVenues).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { getAddress } from 'viem';
import { omegaDeployment } from '@omega/chain';
import { checkRecipientSync, isAddressInput } from './send.ts';
import { parsePastedAddress, PINNED_VENUES_4663, pinnedVenues } from './anyToken.ts';

// The PoC address: its checksum happens to have only capital letters, so a digit typo reads as "all capitals".
const POC = getAddress('0x52908400098527886e0f7030069857d2e4169ee7'); // 0x52908400098527886E0F7030069857D2E4169EE7
const POC_TYPO = `${POC.slice(0, 41)}1`;
const GOOD = getAddress('0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359'); // mixed-case checksum
const TYPO = `${GOOD.slice(0, 41)}${GOOD[41] === '9' ? '8' : '9'}`;

describe('L2: EIP-55 checksum on typed recipients', () => {
  it('a mixed-case address with a typo is refused; the exact checksum, all-lower and all-upper are accepted', () => {
    expect(checkRecipientSync(TYPO, null).level).toBe('invalid');
    expect(checkRecipientSync(GOOD, null).level).toBe('ok');
    expect(checkRecipientSync(GOOD.toLowerCase(), null).level).toBe('ok');
    // All capitals: accepted (no checksum to check), but it says so instead of "valid".
    expect(checkRecipientSync(`0x${GOOD.slice(2).toUpperCase()}`, null).level).toBe('warn');
    expect(isAddressInput(TYPO)).toBe(false);
    expect(isAddressInput('0x123')).toBe(false);
  });
  it('the PoC typo (all capitals, no checksum to check) is never a plain "valid"', () => {
    expect(checkRecipientSync(POC_TYPO, null).level).toBe('warn');
    expect(checkRecipientSync(POC, null).level).toBe('ok');
  });
  it('the any-token paste box refuses the same typo', () => {
    expect(parsePastedAddress(` ${TYPO} `)).toBeNull();
    expect(parsePastedAddress(GOOD)).toBe(GOOD.toLowerCase());
  });
  it('still blocks the zero address and token contracts', () => {
    expect(checkRecipientSync('0x0000000000000000000000000000000000000000', null).level).toBe('block');
    expect(checkRecipientSync('0x5fc5360d0400a0fd4f2af552add042d716f1d168', null).level).toBe('block');
  });
});

describe('allowedVenues: pinned, never taken from the route', () => {
  it('matches the swap router constructor venues and the universal adapter venues in the deploy configs', () => {
    const sr = JSON.parse(readFileSync(new URL('../../../../contracts/deploy/swaprouter.config.json', import.meta.url), 'utf8')) as { swapRouter: { venues: { address: string }[] } };
    const main = JSON.parse(readFileSync(new URL('../../../../contracts/deploy/mainnet.config.json', import.meta.url), 'utf8')) as { dex: { universal: { poolManager: string; v2Factory: string; approvedHooks: string[] } } };
    const want = new Set([...sr.swapRouter.venues.map((v) => v.address.toLowerCase()), main.dex.universal.poolManager, main.dex.universal.v2Factory, ...main.dex.universal.approvedHooks].map((a) => a.toLowerCase()));
    expect(new Set(PINNED_VENUES_4663)).toEqual(want);
  });
  it('adds the deployed Pons v2 curve venues; nothing on other chains; an unknown venue is not in it', () => {
    const v = pinnedVenues(4663);
    for (const k of ['ponsV2Venue', 'swapRouterPonsV2Venue']) {
      const a = omegaDeployment(4663, k);
      if (a) expect(v).toContain(a.toLowerCase());
    }
    expect(v).not.toContain('0x9999999999999999999999999999999999999999');
    expect(pinnedVenues(1)).toEqual([]);
  });
});
