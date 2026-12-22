/** Base proving keys: the same files as Robinhood Chain's, listed in manifest.8453.json (bound to 8453), pinned on their own. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { KeysError, loadProvingKeys } from '@omega/privacy';
import { privacyServices } from './config.ts';

const dir = new URL('../../public/privacy/keys/', import.meta.url);
const text = (f: string) => readFileSync(new URL(f, dir), 'utf8');
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const prodEnv = Object.fromEntries(
  readFileSync(new URL('../../.env.production', import.meta.url), 'utf8')
    .split('\n')
    .filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]),
);
const fetchFrom = (files: Record<string, string>): typeof fetch =>
  (async (url: string) => {
    const name = String(url).split('/').pop()!;
    return files[name] === undefined ? new Response('', { status: 404 }) : new Response(files[name]);
  }) as unknown as typeof fetch;

describe('Base proving-key manifest', () => {
  it('lists exactly the Robinhood Chain files, bound to chain 8453, and the production build pins it', () => {
    const base = JSON.parse(text('manifest.8453.json')) as { chainId: number };
    const home = JSON.parse(text('manifest.json')) as { chainId: number };
    expect(base.chainId).toBe(8453);
    expect(home.chainId).toBe(4663);
    expect({ ...base, chainId: 4663 }).toEqual(home);
    expect(prodEnv.VITE_PRIVACY_KEYS_SHA256_8453).toBe(sha(text('manifest.8453.json')));
    expect(prodEnv.VITE_PRIVACY_KEYS_SHA256).toBe(sha(text('manifest.json')));
  });

  it('loads per chain, refuses the other chain’s manifest and odd manifest names', async () => {
    const files = { 'manifest.json': text('manifest.json'), 'manifest.8453.json': text('manifest.8453.json') };
    const k = await loadProvingKeys({ chainId: 8453, pin: sha(files['manifest.8453.json']), base: '/privacy/keys/', manifest: 'manifest.8453.json', fetchFn: fetchFrom(files) });
    expect(k.manifest.chainId).toBe(8453);
    await expect(loadProvingKeys({ chainId: 8453, pin: sha(files['manifest.json']), base: '/privacy/keys/', fetchFn: fetchFrom(files) })).rejects.toMatchObject({ code: 'wrong_chain' });
    await expect(loadProvingKeys({ chainId: 8453, pin: sha(files['manifest.json']), base: '/privacy/keys/', manifest: '../manifest.json', fetchFn: fetchFrom(files) })).rejects.toBeInstanceOf(KeysError);
  });

  it('each chain has its own relayer: Base never falls back to the Robinhood Chain relayer', () => {
    expect(privacyServices(4663).relayerUrl).toBe('https://relay.omegavault.tech');
    expect(privacyServices(8453)).toEqual({ relayerUrl: null, aspUrl: null });
    // Nor do the next networks: no relayer until the build sets VITE_PRIVACY_RELAYER_URL_<chainId>.
    for (const id of [42161, 10, 130, 1]) expect(privacyServices(id)).toEqual({ relayerUrl: null, aspUrl: null });
  });

  it('the next networks: the same files, a manifest bound to each chain, pinned by the production build', () => {
    const home = JSON.parse(text('manifest.json')) as { chainId: number };
    for (const id of [42161, 10, 130, 1]) {
      const m = JSON.parse(text(`manifest.${id}.json`)) as { chainId: number };
      expect(m.chainId).toBe(id);
      expect({ ...m, chainId: 4663 }).toEqual(home);
      expect(prodEnv[`VITE_PRIVACY_KEYS_SHA256_${id}`]).toBe(sha(text(`manifest.${id}.json`)));
    }
  });
});
