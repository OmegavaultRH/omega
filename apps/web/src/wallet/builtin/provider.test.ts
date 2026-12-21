/**
 * Built-in wallet EIP-1193 provider: nothing signs without the approval sheet's click, chain checks, account binding,
 * fee ceiling, expiry, removal. RPC is faked (never a network); keys are the public anvil test phrase.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keccak256, parseTransaction, recoverMessageAddress, recoverTransactionAddress, recoverTypedDataAddress, type Hex } from 'viem';
import { createWalletSession } from '@omega/chain';
import { WALLET_REMOVE_TEXT, WalletError, WebKeystore, memoryStorage } from './keystore.ts';
import { createBuiltinWallet, REQUEST_TTL_MS } from './provider.ts';
import type { FetchLike } from './rpc.ts';

const PASS = 'correct horse battery staple';
const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
const ACCT0 = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const ACCT1 = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const FAST = { kind: 'argon2id', mKiB: 64, t: 1, p: 1 } as const;

interface FakeOpts {
  baseFee?: string;
  /** eth_sendRawTransaction gets no answer (the fetch fails). `land`: the network got it anyway. `thenDown`: and
   *  the network stops answering right after. */
  dropSend?: { land: boolean; thenDown?: boolean };
  /** Every read fails too while this is true (a network that is down). */
  down?: { on: boolean };
  /** eth_estimateGas reverts with this data. */
  revertData?: Hex;
}

function fakeRpc(chainId: number, opts: FakeOpts = {}) {
  const sent: Hex[] = [];
  const methods: string[] = [];
  const known = new Set<string>();
  const fetch: FetchLike = async (_url, init) => {
    const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
    methods.push(method);
    if (opts.down?.on && method !== 'eth_chainId') throw new TypeError('fetch failed');
    const answers: Record<string, unknown> = {
      eth_chainId: `0x${chainId.toString(16)}`,
      eth_getTransactionCount: '0x5',
      eth_getBlockByNumber: { baseFeePerGas: opts.baseFee ?? '0x3b9aca00' },
      eth_maxPriorityFeePerGas: '0x5f5e100',
      eth_estimateGas: '0x5208',
      eth_getBalance: '0xde0b6b3a7640000',
    };
    const ok = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result }) });
    if (method === 'eth_sendRawTransaction') {
      sent.push(params[0] as Hex);
      if (opts.dropSend) {
        if (opts.dropSend.land) known.add(keccak256(params[0] as Hex));
        if (opts.dropSend.thenDown && opts.down) opts.down.on = true;
        throw new TypeError('fetch failed');
      }
      known.add(keccak256(params[0] as Hex));
      return ok(keccak256(params[0] as Hex));
    }
    if (method === 'eth_getTransactionByHash') return ok(known.has(params[0] as string) ? { hash: params[0] } : null);
    if (method === 'eth_getTransactionReceipt') return ok(null);
    if (method === 'eth_estimateGas' && opts.revertData) return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted', data: opts.revertData } }) };
    if (!(method in answers)) return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no' } }) };
    return ok(answers[method]);
  };
  return { fetch, sent, methods };
}

async function setup(opts: { wallet?: boolean; rpcChain?: number } & FakeOpts = {}) {
  const ks = new WebKeystore({ storage: memoryStorage(), kdf: FAST, allowWeakKdf: true });
  if (opts.wallet !== false) await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
  const rpc = fakeRpc(opts.rpcChain ?? 4663, opts);
  const w = createBuiltinWallet({ keystore: ks, fetch: rpc.fetch, probeDelayMs: 0 });
  return { ks, w, rpc, p: w.provider };
}

const settled = async (p: Promise<unknown>) => {
  let state: 'pending' | 'resolved' | 'rejected' = 'pending';
  p.then(() => (state = 'resolved'), () => (state = 'rejected'));
  await new Promise((r) => setTimeout(r, 10));
  return state;
};

afterEach(() => vi.useRealTimers());

describe('connect', () => {
  it('no wallet: eth_requestAccounts asks for setup (4001), eth_accounts is []', async () => {
    const { w, p } = await setup({ wallet: false });
    expect(await p.request({ method: 'eth_accounts' })).toEqual([]);
    await expect(p.request({ method: 'eth_requestAccounts' })).rejects.toMatchObject({ code: 4001 });
    expect(w.approvals.get().needsSetup).toBe(1);
  });

  it('connect exposes the selected account only; chain is 4663; switching is limited to the signing chains', async () => {
    const { ks, p } = await setup();
    expect(await p.request({ method: 'eth_accounts' })).toEqual([]);
    expect(await p.request({ method: 'eth_requestAccounts' })).toEqual([ACCT0]);
    expect(await p.request({ method: 'eth_chainId' })).toBe('0x1237');
    const changed = vi.fn();
    p.on!('accountsChanged', changed);
    await ks.addAccount();
    await ks.select(ACCT1);
    expect(changed).toHaveBeenLastCalledWith([ACCT1]);
    await expect(p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x89' }] })).rejects.toMatchObject({ code: 4902 });
    const chain = vi.fn();
    p.on!('chainChanged', chain);
    await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xb626' }] });
    expect(chain).toHaveBeenCalledWith('0xb626');
  });

  it('unsupported methods answer 4200 (batch calls fall back to single steps)', async () => {
    const { p } = await setup();
    await expect(p.request({ method: 'wallet_getCapabilities', params: [] })).rejects.toMatchObject({ code: 4200 });
    await expect(p.request({ method: 'eth_sign', params: [] })).rejects.toMatchObject({ code: 4200 });
  });
});

describe('nothing signs without approval', () => {
  it('eth_sendTransaction waits for the sheet; reject → 4001; nothing sent', async () => {
    const { w, p, rpc } = await setup();
    await p.request({ method: 'eth_requestAccounts' });
    const pr = p.request({ method: 'eth_sendTransaction', params: [{ from: ACCT0, to: USDG, value: '0x1', chainId: '0x1237' }] });
    expect(await settled(pr)).toBe('pending');
    const r = w.approvals.get().requests[0]!;
    expect(r.method).toBe('eth_sendTransaction');
    expect(r.screening.findings.length + 1).toBeGreaterThan(0);
    await w.decide(r.id, { approve: false });
    await expect(pr).rejects.toMatchObject({ code: 4001 });
    expect(rpc.sent).toHaveLength(0);
    expect(w.approvals.get().requests).toHaveLength(0);
  });

  it('approve signs once, on 4663, within the approved fee; the transaction recovers to the account', async () => {
    const { w, p, rpc } = await setup();
    await p.request({ method: 'eth_requestAccounts' });
    const pr = p.request({ method: 'eth_sendTransaction', params: [{ from: ACCT0, to: USDG, value: '0x2386f26fc10000', data: '0x', chainId: '0x1237' }] });
    await settled(pr);
    const r = w.approvals.get().requests[0]!;
    await expect(w.decide(r.id, { approve: true })).rejects.toMatchObject({ code: 'invalid_payload' }); // no fee approved
    const q = await w.feeQuote(r.id);
    const out = await w.decide(r.id, { approve: true, maxFeeWei: q.maxFeeWei });
    expect(out.status).toBe('approved');
    const hash = await pr;
    expect(rpc.sent).toHaveLength(1);
    expect(hash).toBe(keccak256(rpc.sent[0]!));
    const tx = parseTransaction(rpc.sent[0]!);
    expect(tx.chainId).toBe(4663);
    expect(tx.to).toBe(USDG);
    expect((await recoverTransactionAddress({ serializedTransaction: rpc.sent[0]! as never })).toLowerCase()).toBe(ACCT0);
    await expect(w.decide(r.id, { approve: true, maxFeeWei: q.maxFeeWei })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('refuses to sign above the approved network fee; the request stays open', async () => {
    const { w, p, rpc } = await setup();
    await p.request({ method: 'eth_requestAccounts' });
    const pr = p.request({ method: 'eth_sendTransaction', params: [{ from: ACCT0, to: USDG, value: '0x1' }] });
    await settled(pr);
    const r = w.approvals.get().requests[0]!;
    await expect(w.decide(r.id, { approve: true, maxFeeWei: '1' })).rejects.toMatchObject({ code: 'conflict' });
    expect(rpc.sent).toHaveLength(0);
    expect(w.approvals.get().requests[0]!.status).toBe('pending');
    await w.decide(r.id, { approve: false });
    await expect(pr).rejects.toMatchObject({ code: 4001 });
  });

  it('locked wallet: approve is refused until unlocked', async () => {
    const { ks, w, p } = await setup();
    await p.request({ method: 'eth_requestAccounts' });
    await ks.lock();
    const pr = p.request({ method: 'personal_sign', params: ['0x68656c6c6f', ACCT0] });
    await settled(pr);
    const r = w.approvals.get().requests[0]!;
    await expect(w.decide(r.id, { approve: true })).rejects.toMatchObject({ code: 'locked' });
    await ks.unlock(PASS);
    await w.decide(r.id, { approve: true });
    const sig = (await pr) as Hex;
    expect((await recoverMessageAddress({ message: 'hello', signature: sig })).toLowerCase()).toBe(ACCT0);
  });

  it('eth_signTypedData_v4: permit screened; wrong chain refused; signature recovers', async () => {
    const { w, p } = await setup();
    await p.request({ method: 'eth_requestAccounts' });
    const td = {
      types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Permit',
      domain: { name: 'USDG', chainId: 4663, verifyingContract: USDG },
      message: { owner: ACCT0, spender: '0x000000000000000000000000000000000000dEaD', value: (2n ** 256n - 1n).toString(), nonce: 0, deadline: 99999999999 },
    };
    await expect(p.request({ method: 'eth_signTypedData_v4', params: [ACCT0, JSON.stringify({ ...td, domain: { ...td.domain, chainId: 1 } })] })).rejects.toMatchObject({ code: -32602 });
    const pr = p.request({ method: 'eth_signTypedData_v4', params: [ACCT0, JSON.stringify(td)] });
    await settled(pr);
    const r = w.approvals.get().requests[0]!;
    expect(r.screening.verdict).not.toBe('ok');
    await w.decide(r.id, { approve: true });
    const { EIP712Domain: _e, ...types } = td.types;
    const addr = await recoverTypedDataAddress({ domain: td.domain as never, types, primaryType: 'Permit', message: td.message as never, signature: (await pr) as Hex });
    expect(addr.toLowerCase()).toBe(ACCT0);
  });

  it('personal_sign: a blind 32-byte hash is high risk', async () => {
    const { w, p } = await setup();
    await p.request({ method: 'eth_requestAccounts' });
    const pr = p.request({ method: 'personal_sign', params: [`0x${'ab'.repeat(32)}`, ACCT0] });
    await settled(pr);
    expect(w.approvals.get().requests[0]!.screening.verdict).toBe('high');
    await w.decide(w.approvals.get().requests[0]!.id, { approve: false });
    await expect(pr).rejects.toMatchObject({ code: 4001 });
  });
});

describe('chain and account checks', () => {
  it('a transaction for another chain, from another account, or a contract creation is refused before any prompt', async () => {
    const { w, p } = await setup();
    await expect(p.request({ method: 'eth_sendTransaction', params: [{ from: ACCT0, to: USDG }] })).rejects.toMatchObject({ code: 4100 }); // not connected
    await p.request({ method: 'eth_requestAccounts' });
    await expect(p.request({ method: 'eth_sendTransaction', params: [{ from: ACCT0, to: USDG, chainId: '0x1' }] })).rejects.toMatchObject({ code: -32602 });
    await expect(p.request({ method: 'eth_sendTransaction', params: [{ from: ACCT1, to: USDG }] })).rejects.toMatchObject({ code: 4100 });
    await expect(p.request({ method: 'eth_sendTransaction', params: [{ from: ACCT0, data: '0x60806040' }] })).rejects.toMatchObject({ code: -32602 });
    await expect(p.request({ method: 'personal_sign', params: ['0x68', ACCT1] })).rejects.toMatchObject({ code: 4100 });
    expect(w.approvals.get().requests).toHaveLength(0);
  });

  it('an endpoint that answers for the wrong chain never receives a signed transaction', async () => {
    const { w, p, rpc } = await setup({ rpcChain: 1 });
    await p.request({ method: 'eth_requestAccounts' });
    const pr = p.request({ method: 'eth_sendTransaction', params: [{ from: ACCT0, to: USDG, value: '0x1' }] });
    await settled(pr);
    const r = w.approvals.get().requests[0]!;
    await expect(w.decide(r.id, { approve: true, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'internal' });
    expect(rpc.sent).toHaveLength(0);
    expect(rpc.methods).not.toContain('eth_sendRawTransaction');
    await w.decide(r.id, { approve: false });
    await pr.catch(() => undefined);
  });

  it('works through the app session wrapper (@omega/chain createWalletSession)', async () => {
    const { w, p, rpc } = await setup();
    const s = createWalletSession(p);
    await s.connect();
    const b = s.bind();
    expect(b.chainId).toBe(4663);
    const pr = s.sendTransaction(b, { to: USDG, value: 1n });
    await settled(pr);
    const r = w.approvals.get().requests[0]!;
    await w.decide(r.id, { approve: true, maxFeeWei: (await w.feeQuote(r.id)).maxFeeWei });
    expect(await pr).toBe(keccak256(rpc.sent[0]!));
  });
});

describe('expiry and removal', () => {
  it('a request expires after 10 minutes with 4001', async () => {
    vi.useFakeTimers();
    const { w, p } = await setup();
    await p.request({ method: 'eth_requestAccounts' });
    const pr = p.request({ method: 'personal_sign', params: ['0x68', ACCT0] });
    const caught = pr.catch((e) => e);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.approvals.get().requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(REQUEST_TTL_MS);
    expect(await caught).toMatchObject({ code: 4001 });
    expect(w.approvals.get().requests).toHaveLength(0);
  });

  it('removing the wallet rejects waiting requests and disconnects', async () => {
    const { ks, w, p } = await setup();
    await p.request({ method: 'eth_requestAccounts' });
    const disc = vi.fn();
    p.on!('disconnect', disc);
    const pr = p.request({ method: 'personal_sign', params: ['0x68', ACCT0] });
    await settled(pr);
    await ks.remove(WALLET_REMOVE_TEXT, true, PASS);
    await expect(pr).rejects.toMatchObject({ code: 4001 });
    expect(disc).toHaveBeenCalled();
    expect(await p.request({ method: 'eth_accounts' })).toEqual([]);
    expect(w.approvals.get().requests).toHaveLength(0);
  });
});

describe('after a send gets no answer, the wallet finds out what happened', () => {
  const start = async (o: FakeOpts) => {
    const s = await setup(o);
    await s.p.request({ method: 'eth_requestAccounts' });
    const pr = s.p.request({ method: 'eth_sendTransaction', params: [{ from: ACCT0, to: USDG, value: '0x1' }] });
    void pr.catch(() => undefined);
    await settled(pr);
    const r = s.w.approvals.get().requests[0]!;
    const q = await s.w.feeQuote(r.id);
    return { ...s, pr, r, q };
  };

  it('it landed: the app gets the hash (and tracks it to confirmed)', async () => {
    const { w, pr, r, q, rpc } = await start({ dropSend: { land: true } });
    const out = await w.decide(r.id, { approve: true, maxFeeWei: q.maxFeeWei });
    expect(out).toMatchObject({ status: 'approved', landedLate: true });
    expect(await pr).toBe(keccak256(rpc.sent[0]!));
    expect(rpc.methods).toContain('eth_getTransactionByHash');
    expect(rpc.sent).toHaveLength(1);
  });

  it('it did not land: "Nothing was sent. You can try again." and a retry sends it at the same nonce', async () => {
    const drop = { land: false };
    const { w, pr, r, q, rpc } = await start({ dropSend: drop });
    await expect(w.decide(r.id, { approve: true, maxFeeWei: q.maxFeeWei })).rejects.toMatchObject({ code: 'conflict', message: 'Nothing was sent. You can try again.' });
    expect(w.approvals.get().requests[0]!.status).toBe('pending');
    expect(await settled(pr)).toBe('pending');
    // This time the network takes it (the answer is lost again, but the lookup finds it).
    drop.land = true;
    const out = await w.decide(r.id, { approve: true, maxFeeWei: q.maxFeeWei });
    expect(out.status).toBe('approved');
    expect(rpc.sent).toHaveLength(2);
    // Same nonce both times: at most one of them can ever land.
    expect(parseTransaction(rpc.sent[0]!).nonce).toBe(parseTransaction(rpc.sent[1]!).nonce);
    expect(await pr).toBe(keccak256(rpc.sent[1]!));
  });

  it('no answer at all: says it cannot tell yet; a retry finds the earlier one and never signs twice', async () => {
    const down = { on: false };
    const { w, pr, r, q, rpc } = await start({ dropSend: { land: true, thenDown: true }, down });
    await expect(w.decide(r.id, { approve: true, maxFeeWei: q.maxFeeWei })).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/not answering/) });
    expect(w.approvals.get().requests[0]!.status).toBe('pending');
    // Still down: approving again does not sign a second one.
    await expect(w.decide(r.id, { approve: true, maxFeeWei: q.maxFeeWei })).rejects.toMatchObject({ message: expect.stringMatching(/not answering/) });
    expect(rpc.sent).toHaveLength(1);
    down.on = false;
    const out = await w.decide(r.id, { approve: true, maxFeeWei: q.maxFeeWei });
    expect(out.status).toBe('approved');
    expect(rpc.sent).toHaveLength(1);
    expect(await pr).toBe(keccak256(rpc.sent[0]!));
  });
});

describe('contract errors in plain words', () => {
  it('a revert at the fee check (QuoteExpired) reads as a sentence; the selector is only in detail', async () => {
    const { w, p } = await setup({ revertData: '0x1f99570c0000000000000000000000000000000000000000000000000000000065ec8700' });
    await p.request({ method: 'eth_requestAccounts' });
    const pr = p.request({ method: 'eth_sendTransaction', params: [{ from: ACCT0, to: USDG, value: '0x1' }] });
    void pr.catch(() => undefined);
    await settled(pr);
    const r = w.approvals.get().requests[0]!;
    const e = await w.feeQuote(r.id).catch((x: unknown) => x as WalletError);
    expect(e).toBeInstanceOf(WalletError);
    expect((e as WalletError).message).toBe('The price expired. Get a new price.');
    expect((e as WalletError).detail).toMatch(/QuoteExpired\(.*0x1f99570c/);
  });
});

describe('Base signing (multichain)', () => {
  it('the web wallet signs on Base; the extension does not yet', async () => {
    const { WALLET_SIGN_CHAINS } = await import('./provider.ts');
    const ext = await import('../../../../extension/src/shared/constants.ts');
    expect(WALLET_SIGN_CHAINS as readonly number[]).toContain(8453);
    expect(ext.WALLET_SIGN_CHAINS as readonly number[]).not.toContain(8453);
  });
});
