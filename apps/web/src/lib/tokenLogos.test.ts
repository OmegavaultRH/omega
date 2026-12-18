/**
 * Token logos in the web app: the shipped logos are served/emitted from this origin, the CSP image rule stays
 * `'self' data:` (creator pictures come as data: URLs fetched through connect-src), and the shared identicon is the one
 * the app always drew.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { keccak256, toBytes } from 'viem';
import { logoFiles, TOKEN_LOGO_BASE, VERIFIED_TOKENS } from '@omega/tokens/list';
import { tokenLogosPlugin } from '@omega/tokens/vite';
import { apiOriginFor, buildCsp, DEFAULT_API_ORIGIN } from '../../csp.config.ts';
import { identicon } from '../flows/anyToken.ts';
import { TOKENS_4663 } from '../flows/tokens.ts';

const directive = (csp: string, name: string) => csp.split('; ').find((d) => d.startsWith(`${name} `)) ?? '';
const WEB = fileURLToPath(new URL('../../', import.meta.url));

describe('token logos: wiring', () => {
  it('vite config includes the token-logos plugin in every mode', async () => {
    const mod = (await import('../../vite.config.ts')) as { default: (e: { mode: string; command: 'build' | 'serve' }) => { plugins: unknown[] } };
    for (const mode of ['production', 'devnet', 'development']) {
      const cfg = mod.default({ mode, command: 'build' });
      const names = (cfg.plugins.flat(3) as ({ name?: string } | null)[]).map((p) => p?.name);
      expect(names).toContain('omega-token-logos');
    }
  });

  it('the plugin emits every listed logo under /token-logos/ and nothing else', () => {
    const emitted: string[] = [];
    const plugin = tokenLogosPlugin();
    (plugin.generateBundle as unknown as (this: { emitFile: (f: { fileName: string; source: Uint8Array }) => void }) => void).call({
      emitFile: (f) => {
        expect(f.source.subarray(1, 4).toString()).toBe('PNG');
        emitted.push(f.fileName);
      },
    });
    expect(emitted.sort()).toEqual(logoFiles().map((f) => `${TOKEN_LOGO_BASE.slice(1)}${f}`).sort());
    expect(emitted.length).toBeGreaterThan(5);
  });

  // Beyond this site, only the HoodLock token-logo hosts (lock form) are allowed; nothing else.
  const LOGOS = 'https://hoodlock.tech https://cdn.dexscreener.com https://dd.dexscreener.com https://cdn.robinhood.com https://coin-images.coingecko.com https://assets.coingecko.com https://assets.relay.link';
  it('CSP img-src stays self + data: + the HoodLock logo hosts (production and devnet); WalletConnect images only when enabled', () => {
    for (const mode of ['production', 'devnet']) expect(directive(buildCsp(mode, apiOriginFor(mode, {})), 'img-src')).toBe(`img-src 'self' data: ${LOGOS}`);
    expect(directive(buildCsp('production', DEFAULT_API_ORIGIN, { walletConnect: true }), 'img-src')).toBe(`img-src 'self' data: ${LOGOS} blob: https://api.web3modal.org https://imagedelivery.net`); // Reown modal draws wallet icons from blob: URLs
  });

  it('connect-src reaches the API the app asks for creator pictures (production default; local API in devnet/E2E)', () => {
    expect(directive(buildCsp('production', apiOriginFor('production', {})), 'connect-src').split(' ')).toContain(DEFAULT_API_ORIGIN);
    expect(directive(buildCsp('devnet', apiOriginFor('devnet', {})), 'connect-src').split(' ')).toEqual(expect.arrayContaining(['http://127.0.0.1:3500', 'http://localhost:3500']));
  });

  it('every registry token on 4663 has a shipped verified logo (ETH, WETH, USDG)', () => {
    for (const t of TOKENS_4663.filter((x) => x.symbol !== 'OMEGA')) expect(VERIFIED_TOKENS.some((v) => v.chainId === 4663 && v.address === String(t.address).toLowerCase())).toBe(true);
  });

  it('the shared identicon equals the one the web app drew before (keccak256 of the address bytes)', () => {
    const old = (address: string) => {
      const h = keccak256(toBytes(address.toLowerCase())).slice(2);
      const byte = (i: number) => parseInt(h.slice(i * 2, i * 2 + 2), 16);
      const hue = Math.round((byte(0) / 255) * 360);
      const hue2 = (hue + 120 + Math.round((byte(1) / 255) * 120)) % 360;
      const cells: boolean[] = [];
      for (let row = 0; row < 5; row++) {
        const half = [0, 1, 2].map((c) => (byte(2 + row * 3 + c) & 1) === 1);
        cells.push(half[0]!, half[1]!, half[2]!, half[1]!, half[0]!);
      }
      return { hue, hue2, cells };
    };
    for (const a of ['0x0bd7d308f8e1639fab988df18a8011f41eacad73', '0x00000000000000000000000000000000000e2e01', '0xABCDEFabcdef0123456789abcdef0123456789ab']) expect(identicon(a)).toEqual(old(a));
  });

  it.skipIf(!existsSync(`${WEB}dist/index.html`))('a built dist ships the logo files', () => {
    const files = readdirSync(`${WEB}dist/token-logos`);
    for (const f of logoFiles()) expect(files).toContain(f);
    expect(readFileSync(`${WEB}dist/index.html`, 'utf8')).toContain("img-src 'self' data:");
  });
});
