/**
 * Red team WEB-B1 / WEB-B2: a keyed Base RPC URL ships in the web bundle. When the provider refuses (quota spent by
 * anyone holding the key), reads fall back to the public RPC; and the key never appears in error text the app shows.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReadClient, redactRpcUrl, scrubRpcUrls } from './read.ts';

const KEYED = 'https://base-mainnet.g.alchemy.com/v2/AbCdEf123456GhIjKl789012MnOpQr';
const PUBLIC = 'https://mainnet.base.org';

afterEach(() => vi.unstubAllGlobals());

function rpcAnswer(body: string, result: unknown) {
  const req = JSON.parse(body) as { id: number; method: string };
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: req.method === 'eth_chainId' ? '0x2105' : result }), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('WEB-B1 keyed RPC with a public fallback', () => {
  it('a 429 from the keyed provider falls back to the public RPC instead of failing every read', async () => {
    const hosts: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      hosts.push(new URL(url).host);
      if (url.startsWith(KEYED)) return new Response('Your app has exceeded its compute units', { status: 429 });
      return rpcAnswer(String(init?.body), '0x10');
    });
    const { client } = createReadClient(8453, { rpcUrl: KEYED, fallbackRpcUrls: [PUBLIC], retryCount: 0 });
    expect(await client.getBlockNumber({ cacheTime: 0 })).toBe(16n);
    expect(hosts).toContain('mainnet.base.org');
    // Without a fallback (before the fix): the read fails, and its message must not carry the key.
    const alone = createReadClient(8453, { rpcUrl: KEYED, retryCount: 0 });
    const err = await alone.client.getBlockNumber({ cacheTime: 0 }).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err!.message)).not.toContain('AbCdEf123456GhIjKl789012MnOpQr');
    expect(String(err!.message)).toContain('alchemy.com/v2/***');
  });
});

describe('WEB-B2 RPC keys in error text', () => {
  it('redactRpcUrl hides key-like path segments and queries; scrubRpcUrls rewrites an error and its causes', () => {
    expect(redactRpcUrl(KEYED)).toBe('https://base-mainnet.g.alchemy.com/v2/***');
    expect(redactRpcUrl('https://mainnet.infura.io/v3/0123456789abcdef0123456789abcdef?x=1')).toBe('https://mainnet.infura.io/v3/***');
    expect(redactRpcUrl(PUBLIC)).toBe('https://mainnet.base.org/');
    const inner = Object.assign(new Error(`HTTP request failed. URL: ${KEYED}`), { url: KEYED });
    const outer = Object.assign(new Error(`Request failed\nURL: ${KEYED}`), { cause: inner, metaMessages: [`URL: ${KEYED}`] });
    scrubRpcUrls(outer, [KEYED]);
    expect(JSON.stringify([outer.message, inner.message, inner.url, outer.metaMessages])).not.toContain('AbCdEf');
  });
});
