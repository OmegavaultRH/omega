import { describe, expect, it } from 'vitest';
import { rpcOverride } from './rpcOverride.ts';

describe('rpcOverride', () => {
  it('uses a Base provider URL only on an allowed https host', () => {
    expect(rpcOverride(8453, { VITE_OMEGA_BASE_RPC_URL: 'https://base-mainnet.g.alchemy.com/v2/k' })).toBe('https://base-mainnet.g.alchemy.com/v2/k');
    expect(rpcOverride(8453, { VITE_OMEGA_BASE_RPC_URL: 'http://base-mainnet.g.alchemy.com/v2/k' })).toBeUndefined();
    expect(rpcOverride(8453, { VITE_OMEGA_BASE_RPC_URL: 'https://evil.example/v2/k' })).toBeUndefined();
    expect(rpcOverride(8453, { VITE_OMEGA_BASE_RPC_URL: 'not a url' })).toBeUndefined();
    expect(rpcOverride(8453, {})).toBeUndefined();
    expect(rpcOverride(4663, { VITE_OMEGA_BASE_RPC_URL: 'https://base-mainnet.g.alchemy.com/v2/k' })).toBeUndefined();
  });
});
