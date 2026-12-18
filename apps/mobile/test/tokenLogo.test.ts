/**
 * Token pictures on the phone: the bundled logo map, the plan → picture mapping, and the wording.
 * Synthetic addresses only; no network (creator answers are passed in directly).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { keccak256, toBytes } from 'viem';
import { logoFiles, verifiedToken } from '@omega/tokens/list';
import type { CreatorLogo } from '@omega/tokens/client';
import { CREATOR_MARK_TEXT } from '@omega/tokens/policy';
import { identicon, registryTokens } from '../src/lib/anyToken';
import { API_BASE } from '../src/chain/reads';
import { creatorLogos, resolveTokenVisual, TOKEN_LOGO_NOTE, tokenLogoLabel, tokenLogoTagText, wantsCreatorLogo } from '../src/lib/tokenLogo';

const app = path.resolve(__dirname, '..');
const NEW = '0x5eed00000000000000000000000000000000c0de';
const IMG: CreatorLogo = { status: 'image', dataUrl: 'data:image/png;base64,iVBORw0KGgo=', bytes: 8 };

describe('bundled verified logos', () => {
  const gen = readFileSync(path.join(app, 'src/ui/tokenLogos.generated.ts'), 'utf8');
  const entries = [...gen.matchAll(/'([0-9a-f]{16}\.png)': require\('([^']+)'\)/g)].map((m) => ({ file: m[1]!, req: m[2]! }));

  it('has one static require for exactly every file in logoFiles(), each pointing at that file', () => {
    expect(entries.map((e) => e.file).sort()).toEqual(logoFiles());
    for (const e of entries) {
      expect(path.basename(e.req)).toBe(e.file);
      expect(existsSync(path.resolve(app, 'src/ui', e.req)), e.req).toBe(true);
    }
  });

  it('the app never imports the DOM component or the Vite plugin of @omega/tokens', () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(path.join(d, f)).isDirectory() ? walk(path.join(d, f)) : /\.tsx?$/.test(f) ? [path.join(d, f)] : []));
    for (const f of [...walk(path.join(app, 'src')), ...walk(path.join(app, 'app'))]) expect(readFileSync(f, 'utf8'), f).not.toMatch(/@omega\/tokens\/(react|vite)/);
  });
});

describe('plan → picture', () => {
  it('verified by address: native ETH and the registry tokens get their bundled logo, no creator request', () => {
    const eth = resolveTokenVisual({ chainId: 4663, address: 'native', symbol: 'ETH' }, undefined);
    expect(eth).toMatchObject({ kind: 'verified', file: verifiedToken(4663, 'native')!.file });
    expect(wantsCreatorLogo({ chainId: 4663, address: 'native', symbol: 'ETH' })).toBe(false);
    for (const t of registryTokens()) {
      const v = resolveTokenVisual({ chainId: 4663, address: t.address, symbol: t.symbol, name: t.name }, IMG);
      expect(v.kind, t.symbol).toBe('verified');
      expect(wantsCreatorLogo({ chainId: 4663, address: t.address, symbol: t.symbol })).toBe(false);
    }
  });

  it('a creator picture is shown only for an unverified, non-copycat token, as a data: URL, with the mark', () => {
    const ref = { chainId: 4663, address: NEW, symbol: 'PEBBLE', name: 'Pebble Club' };
    expect(wantsCreatorLogo(ref)).toBe(true);
    const v = resolveTokenVisual(ref, IMG);
    expect(v).toEqual({ kind: 'creator', uri: IMG.status === 'image' ? IMG.dataUrl : '' });
    expect(tokenLogoTagText(v)).toBe(CREATOR_MARK_TEXT);
    expect(tokenLogoLabel(v, 'PEBBLE')).toContain('from the creator · not verified');
    // Not a re-encoded PNG data URL → never used.
    expect(resolveTokenVisual(ref, { status: 'image', dataUrl: 'https://creator.example/x.png', bytes: 1 }).kind).toBe('identicon');
  });

  it('a lookalike never shows the creator picture, whatever the server answered', () => {
    for (const ref of [
      { chainId: 4663, address: NEW, symbol: 'USDG', name: 'Global Dollar' },
      { chainId: 4663, address: NEW, symbol: 'U5DG', name: 'x' },
      { chainId: 4663, address: NEW, symbol: 'OMEGA', name: 'Omega' },
    ]) {
      expect(wantsCreatorLogo(ref), ref.symbol).toBe(false);
      const v = resolveTokenVisual(ref, IMG);
      expect(v.kind, ref.symbol).toBe('lookalike');
      expect(JSON.stringify(v)).not.toContain('data:');
      expect(tokenLogoTagText(v)).toMatch(/^looks like .+ · picture hidden$/);
      expect(tokenLogoLabel(v, ref.symbol)).toMatch(/^Warning: .*Check the address\.$/);
    }
    // The server's own lookalike refusal (409) also gives the warning sign.
    expect(resolveTokenVisual({ chainId: 4663, address: NEW, symbol: 'PEBBLE' }, { status: 'lookalike', resembles: 'USDG' })).toEqual({ kind: 'lookalike', resembles: 'USDG' });
  });

  it('otherwise an identicon from the address: pending while asking, then on 404 or error', () => {
    const ref = { chainId: 4663, address: NEW, symbol: 'PEBBLE' };
    expect(resolveTokenVisual(ref, undefined)).toEqual({ kind: 'identicon', pending: true });
    expect(resolveTokenVisual(ref, { status: 'none' })).toEqual({ kind: 'identicon', pending: false });
    expect(resolveTokenVisual(ref, { status: 'error' })).toEqual({ kind: 'identicon', pending: false });
    // Chains without creator pictures never ask and never show one.
    expect(wantsCreatorLogo({ ...ref, chainId: 1 })).toBe(false);
    expect(resolveTokenVisual({ ...ref, chainId: 1 }, IMG)).toEqual({ kind: 'identicon', pending: false });
    expect(tokenLogoTagText({ kind: 'identicon', pending: false })).toBeNull();
  });

  it('the shared identicon is the same picture the phone drew before', () => {
    const old = (address: string) => {
      const bytes = keccak256(toBytes(address.toLowerCase())).slice(2);
      const byte = (i: number) => parseInt(bytes.slice(i * 2, i * 2 + 2), 16);
      const hue = Math.round((byte(0) / 255) * 360);
      const hue2 = (hue + 120 + Math.round((byte(1) / 255) * 120)) % 360;
      const cells: boolean[] = [];
      for (let row = 0; row < 5; row++) {
        const half = [0, 1, 2].map((col) => (byte(2 + row * 3 + col) & 1) === 1);
        cells.push(half[0]!, half[1]!, half[2]!, half[1]!, half[0]!);
      }
      return { hue, hue2, cells };
    };
    for (const a of [NEW, '0x00000000000000000000000000000000deadbeef', registryTokens()[0]!.address]) expect(identicon(a)).toEqual(old(a));
  });

  it('one shared creator-logo client, on the same Omega API as the rest of the app', () => {
    expect(creatorLogos()).toBe(creatorLogos());
    expect(creatorLogos().apiBase).toBe(API_BASE);
  });
});

describe('wording', () => {
  it('says what really happens: shipped logos, marked creator pictures, warnings, the address', () => {
    expect(TOKEN_LOGO_NOTE).toContain('from the creator · not verified');
    expect(TOKEN_LOGO_NOTE).toMatch(/ship with the app/);
    expect(TOKEN_LOGO_NOTE).toMatch(/Omega server/);
    expect(TOKEN_LOGO_NOTE).toMatch(/address/);
    const files = ['src/ui/anyToken.tsx', 'src/ui/index.tsx', 'src/lib/anyToken.ts'].map((f) => readFileSync(path.join(app, f), 'utf8'));
    for (const f of files) expect(f).not.toMatch(/never loaded from token creators|no remote logos/i);
  });
});

import { verifiedBySymbol } from '../src/lib/tokenLogo';
describe('fixed bridge assets resolve to verified logos by address', () => {
  it('ETH and USDG on Robinhood Chain; unknown symbols get none', () => {
    expect(verifiedBySymbol(4663, 'ETH')?.address).toBe('native');
    expect(verifiedBySymbol(4663, 'USDG')?.address).toBe('0x5fc5360d0400a0fd4f2af552add042d716f1d168');
    expect(verifiedBySymbol(4663, 'NOPE')).toBeNull();
  });
});
