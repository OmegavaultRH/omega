import { describe, expect, it } from 'vitest';
import { createLazyWalletConnect, walletConnectOptions, walletConnectProjectId, walletConnectWallet, WC_RPC_MAP } from './walletConnect.ts';

describe('WalletConnect', () => {
  it('is hidden without a real project id (no placeholder)', () => {
    expect(walletConnectProjectId({})).toBeNull();
    expect(walletConnectProjectId({ VITE_REOWN_PROJECT_ID: 'your-project-id' })).toBeNull();
    expect(walletConnectWallet(null)).toBeNull();
    expect(walletConnectProjectId({ VITE_REOWN_PROJECT_ID: ' ' + 'ab'.repeat(16) + ' ' })).toBe('ab'.repeat(16));
  });
  it("overrides viem's dead second RPC for 4663 with the official RPC", () => {
    const o = walletConnectOptions('ab'.repeat(16), 'https://omega.example');
    expect(o.rpcMap[4663]).toBe('https://rpc.mainnet.chain.robinhood.com');
    expect(Object.values(WC_RPC_MAP).join(' ')).not.toContain('ordofi');
    expect(o.chains).toEqual([4663]);
  });
  it('loads the SDK lazily: nothing until a real request; eth_accounts before a session answers []', async () => {
    let loads = 0;
    const events: string[] = [];
    const p = createLazyWalletConnect('ab'.repeat(16), async () => {
      loads++;
      return { request: async ({ method }) => (method === 'eth_requestAccounts' ? ['0x00000000000000000000000000000000000000a1'] : '0x1237'), on: (e: string) => events.push(e) };
    });
    p.on!('chainChanged', () => undefined);
    expect(await p.request({ method: 'eth_accounts' })).toEqual([]);
    expect(loads).toBe(0);
    expect(await p.request({ method: 'eth_requestAccounts' })).toEqual(['0x00000000000000000000000000000000000000a1']);
    expect(loads).toBe(1);
    expect(events).toEqual(['chainChanged']);
    expect(p.initialized()).toBe(true);
  });
});

describe('WalletConnect session', () => {
  it('opens a session through enable() before any request (no "call connect() before request()")', async () => {
    const calls: string[] = [];
    const fake = {
      session: undefined as unknown,
      async enable() {
        calls.push('enable');
        fake.session = {};
        return ['0x000000000000000000000000000000000000dEaD'];
      },
      async request(a: { method: string }) {
        if (!fake.session) throw new Error('Please call connect() before request()');
        calls.push(a.method);
        return a.method === 'eth_chainId' ? '0x1237' : null;
      },
      on() {},
      removeListener() {},
    };
    const p = createLazyWalletConnect('0'.repeat(32), async () => fake as never);
    expect(await p.request({ method: 'eth_chainId' } as never)).toBe('0x1237');
    expect(calls).toEqual([]);
    expect(await p.request({ method: 'eth_requestAccounts' } as never)).toEqual(['0x000000000000000000000000000000000000dEaD']);
    await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1237' }] } as never);
    expect(calls).toEqual(['enable', 'wallet_switchEthereumChain']);
  });
});
