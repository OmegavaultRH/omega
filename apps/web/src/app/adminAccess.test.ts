import { describe, expect, it } from 'vitest';
import { isTeamOnlyPath, isTeamWallet, teamAccess, TEAM_WALLETS } from './adminAccess.ts';

describe('team-only pages', () => {
  it('only /admin and /admin/* are team-only', () => {
    expect(isTeamOnlyPath('/admin')).toBe(true);
    expect(isTeamOnlyPath('/admin/deploy')).toBe(true);
    expect(isTeamOnlyPath('/admin/activate')).toBe(true);
    for (const p of ['/', '/fees', '/administrator', '/swap', '/transparency']) expect(isTeamOnlyPath(p)).toBe(false);
  });
  it('team wallets match in any letter case; anything else is refused', () => {
    for (const a of TEAM_WALLETS) {
      expect(isTeamWallet(a)).toBe(true);
      expect(isTeamWallet(a.toLowerCase())).toBe(true);
    }
    for (const a of [null, undefined, '', '0x', '0x0000000000000000000000000000000000000000', '0x1111111111111111111111111111111111111111', 'not an address']) expect(isTeamWallet(a)).toBe(false);
  });
  it('needs a CONNECTED team wallet: watching a team address does not open the pages', () => {
    const founder = TEAM_WALLETS[0]!;
    expect(teamAccess({ connected: true, accountSource: 'wallet', account: founder.toLowerCase() })).toBe(true);
    expect(teamAccess({ connected: false, accountSource: 'watched', account: founder.toLowerCase() })).toBe(false);
    expect(teamAccess({ connected: true, accountSource: 'wallet', account: '0x1111111111111111111111111111111111111111' })).toBe(false);
    expect(teamAccess({ connected: false, accountSource: null, account: null })).toBe(false);
  });
});
