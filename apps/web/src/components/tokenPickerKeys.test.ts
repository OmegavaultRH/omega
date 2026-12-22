import { describe, expect, it } from 'vitest';
import { ETH_TOK, pickerKey, shippedLogo } from './TokenPicker.tsx';

describe('token picker keyboard (search box)', () => {
  it('Enter picks the first row by default', () => {
    expect(pickerKey('Enter', 0, 3)).toEqual({ active: 0, pick: true });
  });
  it('arrows move the highlight and stop at the ends; Enter picks the highlighted row', () => {
    let a = 0;
    for (const k of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown']) a = pickerKey(k, a, 3).active;
    expect(a).toBe(2);
    expect(pickerKey('Enter', a, 3)).toEqual({ active: 2, pick: true });
    expect(pickerKey('ArrowUp', 0, 3).active).toBe(0);
    expect(pickerKey('End', 0, 3).active).toBe(2);
    expect(pickerKey('Home', 2, 3).active).toBe(0);
  });
  it('a highlight past fewer new results is pulled back to the last row', () => {
    expect(pickerKey('Enter', 5, 2)).toEqual({ active: 1, pick: true });
  });
  it('does nothing while there are no rows (results still loading)', () => {
    expect(pickerKey('Enter', 0, 0)).toEqual({ active: 0, pick: false });
    expect(pickerKey('ArrowDown', 0, 0)).toEqual({ active: 0, pick: false });
  });
  it('other keys only type', () => {
    expect(pickerKey('a', 1, 3)).toEqual({ active: 1, pick: false });
  });
});

describe('token picker logos', () => {
  it('native ETH uses the logo shipped with the app, not a third-party picture', () => {
    for (const chainId of [4663, 1, 8453]) expect(shippedLogo(chainId, ETH_TOK.address)).toMatch(/^\/token-logos\/[0-9a-f]{16}\.png$/);
  });
  it('checked tokens use the shipped logo by contract address; an unknown contract has none', () => {
    expect(shippedLogo(4663, '0x5fc5360d0400a0fd4f2af552add042d716f1d168')).toMatch(/^\/token-logos\//);
    expect(shippedLogo(4663, '0x000000000000000000000000000000000000e2e0')).toBeUndefined();
  });
});
