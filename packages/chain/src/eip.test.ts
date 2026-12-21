import { describe, expect, it } from 'vitest';
import { createWalletSession, discoverWallets, validateProviderInfo, type Eip1193Provider } from './eip.ts';

const ICON = 'data:image/svg+xml;base64,PHN2Zy8+';
const info = (uuid: string, rdns = 'io.example.wallet') => ({ uuid, name: 'Example', icon: ICON, rdns });
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';

function announce(t: EventTarget, detail: unknown) {
  const ev = new Event('eip6963:announceProvider') as Event & { detail: unknown };
  Object.defineProperty(ev, 'detail', { value: detail });
  t.dispatchEvent(ev);
}
const prov = (): Eip1193Provider => ({ request: async () => null });

describe('EIP-6963 discovery', () => {
  it('requests providers, collects announcements, never replaces', () => {
    const t = new EventTarget();
    let requested = 0;
    t.addEventListener('eip6963:requestProvider', () => requested++);
    const d = discoverWallets(t);
    expect(requested).toBe(1);
    const p1 = prov();
    announce(t, { info: info(U1), provider: p1 });
    announce(t, { info: info(U1), provider: p1 }); // idempotent
    announce(t, { info: info(U1), provider: prov() }); // hijack attempt
    announce(t, { info: info(U2), provider: prov() }); // same rdns, different wallet
    const list = d.list();
    expect(list).toHaveLength(2);
    expect(list[0]?.provider).toBe(p1);
    expect(list.every((w) => w.duplicateRdns)).toBe(true);
    expect(d.conflicts().map((c) => c.reason)).toEqual(['uuid_reannounced_with_different_provider']);
    d.stop();
    announce(t, { info: info('33333333-3333-4333-8333-333333333333', 'x.y'), provider: prov() });
    expect(d.list()).toHaveLength(2);
  });
  it('rejects invalid info (remote icons, bad uuid)', () => {
    expect(validateProviderInfo(info(U1))).toBe(true);
    expect(validateProviderInfo({ ...info(U1), icon: 'https://evil.example/icon.png' })).toBe(false);
    expect(validateProviderInfo({ ...info('nope') })).toBe(false);
    expect(validateProviderInfo({ ...info(U1), name: ' ' })).toBe(false);
    const t = new EventTarget();
    const d = discoverWallets(t);
    announce(t, { info: { ...info(U1), icon: 'https://x' }, provider: prov() });
    expect(d.list()).toHaveLength(0);
    expect(d.conflicts()[0]?.reason).toBe('invalid_info');
  });
  it('works without window', () => {
    expect(discoverWallets(undefined).list()).toEqual([]);
  });
});

class FakeWallet implements Eip1193Provider {
  chainId = '0x1237';
  accounts = ['0x' + 'aa'.repeat(20)];
  listeners = new Map<string, Set<(...a: any[]) => void>>();
  sent: unknown[] = [];
  rejectNext = false;
  async request({ method, params }: { method: string; params?: unknown }) {
    if (this.rejectNext && method === 'eth_sendTransaction') {
      this.rejectNext = false;
      throw Object.assign(new Error('User rejected'), { code: 4001 });
    }
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts':
        return this.accounts;
      case 'eth_chainId':
        return this.chainId;
      case 'wallet_switchEthereumChain':
        throw Object.assign(new Error('Unrecognized chain'), { code: 4902 });
      case 'eth_sendTransaction':
        this.sent.push(params);
        return '0x' + 'ef'.repeat(32);
      default:
        return null;
    }
  }
  on(e: string, l: (...a: any[]) => void) {
    if (!this.listeners.has(e)) this.listeners.set(e, new Set());
    this.listeners.get(e)!.add(l);
  }
  removeListener(e: string, l: (...a: any[]) => void) {
    this.listeners.get(e)?.delete(l);
  }
  emit(e: string, ...a: unknown[]) {
    for (const l of this.listeners.get(e) ?? []) l(...a);
  }
}

describe('EIP-1193 session', () => {
  it('binds to epoch and invalidates on chain/account change', async () => {
    const w = new FakeWallet();
    const s = createWalletSession(w);
    const reasons: string[] = [];
    s.onInvalidate((r) => reasons.push(r));
    await s.connect();
    const b = s.bind();
    expect(b.chainId).toBe(4663);
    expect(s.isValid(b)).toBe(true);
    w.emit('accountsChanged', ['0x' + 'bb'.repeat(20)]);
    expect(s.isValid(b)).toBe(false);
    await expect(s.sendTransaction(b, { to: ('0x' + '22'.repeat(20)) as `0x${string}` })).rejects.toMatchObject({ code: 'stale_binding' });
    const b2 = s.bind();
    w.emit('chainChanged', '0x1');
    expect(s.isValid(b2)).toBe(false);
    w.emit('disconnect');
    expect(s.state().connected).toBe(false);
    expect(reasons).toEqual(['connect', 'accountsChanged', 'chainChanged', 'disconnect']);
    expect(w.sent).toHaveLength(0);
  });
  it('re-checks the live chain before sending and maps rejections', async () => {
    const w = new FakeWallet();
    const s = createWalletSession(w);
    await s.connect();
    const b = s.bind();
    w.chainId = '0x1'; // changed without an event
    await expect(s.sendTransaction(b, { to: ('0x' + '22'.repeat(20)) as `0x${string}` })).rejects.toMatchObject({ code: 'wrong_chain' });
    w.chainId = '0x1237';
    await s.sync();
    const b2 = s.bind();
    w.rejectNext = true;
    await expect(s.sendTransaction(b2, { to: ('0x' + '22'.repeat(20)) as `0x${string}`, value: 1n })).rejects.toMatchObject({ code: 'user_rejected' });
    const h = await s.sendTransaction(b2, { to: ('0x' + '22'.repeat(20)) as `0x${string}`, value: 1n });
    expect(h).toMatch(/^0x/);
    expect(w.sent).toEqual([[{ from: '0x' + 'aa'.repeat(20), to: '0x' + '22'.repeat(20), chainId: '0x1237', value: '0x1' }]]);
  });
  it('RT3-WEB-02: the request names the checked chain, so a switch between check and send is refused by the wallet', async () => {
    const w = new FakeWallet();
    const s = createWalletSession(w);
    await s.connect();
    const b = s.bind();
    // The wallet answers eth_chainId with the bound chain, then switches before signing.
    const orig = w.request.bind(w);
    w.request = async (a: { method: string; params?: unknown }) => {
      if (a.method === 'eth_sendTransaction') {
        w.chainId = '0x1';
        const p = (a.params as Array<{ chainId?: string }>)[0]!;
        if (p.chainId !== undefined && p.chainId !== w.chainId) throw Object.assign(new Error('chainId mismatch'), { code: -32602 });
      }
      return orig(a);
    };
    await expect(s.sendTransaction(b, { to: ('0x' + '22'.repeat(20)) as `0x${string}`, value: 1n })).rejects.toBeTruthy();
    expect(w.sent).toHaveLength(0);
  });
  it('switch to unknown chain is refused; 4902 surfaces as chain_not_added', async () => {
    const s = createWalletSession(new FakeWallet());
    await expect(s.switchNetwork(56)).rejects.toMatchObject({ code: 'unknown_chain' });
    // Base, Arbitrum One and OP Mainnet are wallet chains: switching is allowed (the wallet here does not know them, so
    // 4902 → chain_not_added). Which screens may ask for a switch is decided by the capability matrix.
    await expect(s.switchNetwork(8453)).rejects.toMatchObject({ code: 'chain_not_added' });
    await expect(s.switchNetwork(42161)).rejects.toMatchObject({ code: 'chain_not_added' });
    await expect(s.switchNetwork(10)).rejects.toMatchObject({ code: 'chain_not_added' });
    // Ethereum is not in the support matrix but is a canonical-bridge parent chain: switching is allowed (wallet knows it).
    await expect(s.addNetwork(1)).rejects.toMatchObject({ code: 'unknown_chain' });
    await expect(s.switchNetwork(46630)).rejects.toMatchObject({ code: 'chain_not_added' });
  });
  it('dispose removes listeners', () => {
    const w = new FakeWallet();
    const s = createWalletSession(w);
    s.dispose();
    expect([...w.listeners.values()].every((x) => x.size === 0)).toBe(true);
  });
});
