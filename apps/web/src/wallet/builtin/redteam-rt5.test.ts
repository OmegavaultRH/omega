/**
 * Red team RT5 (built-in wallet), fixed behaviour:
 *  M1 the approval sheet gets decoded fields (recipient, amount, spender, allowance) and a plain action word only for a
 *     known `to`; token transfers / permissions to a new counterparty are at least "caution".
 *  L1 an EIP-6963 announcement that claims the built-in (or WalletConnect) uuid or rdns is dropped.
 *  L3 remove() needs the password.  L4 lock() is told to listeners (other tabs); lockNow() is not.
 *  Info: every password check shares the wrong-password back-off.
 * RPC is faked (never a network); keys are the public anvil test phrase.
 */
import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeFunctionData, maxUint256, parseAbi, type Hex } from 'viem';
import { analyzeTransaction } from '@omega/security';
import { discoverWallets } from '@omega/chain';
import { WALLET_REMOVE_TEXT, WebKeystore, memoryStorage } from './keystore.ts';
import { BUILTIN_WALLET_NAME, BUILTIN_WALLET_RDNS, BUILTIN_WALLET_UUID, counterpartyFindings, createBuiltinWallet, screeningOf, summarize, tokenAmountText, type SignRequest } from './provider.ts';
import { createWalletController } from '../walletController.ts';
import type { FetchLike } from './rpc.ts';

const PASS = 'correct horse battery staple';
const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
const ACCT0 = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2';
const ODD_TOKEN = '0x2222222222222222222222222222222222222222';
const EVIL = '0x9999999999999999999999999999999999999999';
const FAST = { kind: 'argon2id', mKiB: 64, t: 1, p: 1 } as const;
const ERC20 = parseAbi(['function transfer(address,uint256)', 'function approve(address,uint256)', 'function increaseAllowance(address,uint256)', 'function setApprovalForAll(address,bool)', 'function permit(address,address,uint256,uint256,uint8,bytes32,bytes32)']);

function fakeFetch(): FetchLike {
  return async (_url, init) => {
    const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: { to?: string; data?: string }[] };
    const ok = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result }) });
    if (method === 'eth_chainId') return ok('0x1237');
    if (method === 'eth_call' && params[0]?.to?.toLowerCase() === ODD_TOKEN) {
      if (params[0].data === '0x313ce567') return ok(encodeAbiParameters([{ type: 'uint8' }], [9]));
      if (params[0].data === '0x95d89b41') return ok(encodeAbiParameters([{ type: 'string' }], ['ODD‮']));
    }
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no' } }) };
  };
}

async function setup() {
  const ks = new WebKeystore({ storage: memoryStorage(), kdf: FAST, allowWeakKdf: true });
  await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
  const w = createBuiltinWallet({
    keystore: ks,
    fetch: fakeFetch(),
    probeDelayMs: 0,
    contractInfo: (chainId, a) => (chainId === 4663 && (a === ROUTER || a === USDG) ? { verification: 'verified', name: a === ROUTER ? 'Uniswap SwapRouter02' : 'USDG' } : undefined),
    tokenInfo: (chainId, a) => (chainId === 4663 && a === USDG ? { symbol: 'USDG', decimals: 6 } : undefined),
  });
  await w.provider.request({ method: 'eth_requestAccounts' });
  /** Send a transaction request and return what the approval sheet gets. */
  const ask = async (to: string, data: Hex, value = '0x0'): Promise<SignRequest> => {
    void w.provider.request({ method: 'eth_sendTransaction', params: [{ from: ACCT0, to, data, value }] }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 5));
    const r = w.approvals.get().requests.at(-1)!;
    await w.decide(r.id, { approve: false });
    return r;
  };
  return { ks, w, ask };
}

describe('M1: the approval sheet shows what a call does', () => {
  it('transfer(attacker, 1e30) of USDG: recipient + amount decoded, caution, never "ok"', async () => {
    const { ask, w } = await setup();
    const r = await ask(USDG, encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [EVIL, 10n ** 30n] }));
    expect(r.screening.verdict).toBe('caution');
    expect(r.screening.findings.map((f) => f.code)).toContain('new_recipient');
    expect(r.summary).toMatchObject({ kind: 'erc20_transfer', action: 'Token transfer', contract: 'USDG', token: USDG, recipient: EVIL, amount: (10n ** 30n).toString() });
    const meta = await w.tokenMeta(4663, USDG);
    expect(tokenAmountText(r.summary!.amount!, meta)).toBe('1,000,000,000,000,000,000,000,000 USDG');
  });

  it('approve(attacker, max): spender + "Unlimited", at least caution', async () => {
    const { ask } = await setup();
    const r = await ask(USDG, encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [EVIL, maxUint256] }));
    expect(r.screening.verdict).not.toBe('ok');
    expect(r.summary).toMatchObject({ kind: 'erc20_approve', spender: EVIL, unlimited: true });
    expect(r.screening.findings.map((f) => f.code)).toContain('new_spender');
  });

  it('increaseAllowance / setApprovalForAll / permit to a stranger: caution', async () => {
    const { ask } = await setup();
    for (const data of [
      encodeFunctionData({ abi: ERC20, functionName: 'increaseAllowance', args: [EVIL, 5n] }),
      encodeFunctionData({ abi: ERC20, functionName: 'setApprovalForAll', args: [EVIL, true] }),
      encodeFunctionData({ abi: ERC20, functionName: 'permit', args: [ACCT0, EVIL, 5n, 10n ** 12n, 27, `0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`] }),
    ]) {
      const r = await ask(ODD_TOKEN, data);
      expect(r.screening.verdict).not.toBe('ok');
      expect(r.summary?.spender).toBe(EVIL);
      // Unknown `to`: no action word, the selector instead.
      expect(r.summary?.action).toBeNull();
      expect(r.summary?.selector).toBe(data.slice(0, 10));
    }
  });

  it('multicall / deposit on an unknown contract: "Contract call" + selector, never "swap (Uniswap router)"', async () => {
    const { ask } = await setup();
    for (const data of [encodeFunctionData({ abi: parseAbi(['function multicall(bytes[])']), functionName: 'multicall', args: [['0x12345678']] }), '0xd0e30db0' as Hex]) {
      const r = await ask(EVIL, data, '0xde0b6b3a7640000');
      expect(r.summary?.action).toBeNull();
      expect(r.summary?.contract).toBeNull();
      expect(r.summary?.selector).toBe(data.slice(0, 10));
      expect(r.screening.verdict).not.toBe('ok');
    }
  });

  it('a known contract gets its action word', async () => {
    const { ask } = await setup();
    const r = await ask(ROUTER, encodeFunctionData({ abi: parseAbi(['function multicall(uint256,bytes[])']), functionName: 'multicall', args: [1n, ['0x12345678']] }));
    expect(r.summary).toMatchObject({ action: 'Swap', contract: 'Uniswap SwapRouter02' });
  });

  it('transfer to one of your own accounts or a saved address is not flagged', () => {
    const rep = analyzeTransaction({ from: ACCT0, to: USDG, data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [EVIL, 1n] }), value: 0n }, { chainId: 4663, now: 0 });
    expect(counterpartyFindings([{ role: 'recipient', address: EVIL }], [{ address: EVIL, label: 'Friend', source: 'user' }])).toEqual([]);
    expect(screeningOf(rep, counterpartyFindings([{ role: 'recipient', address: EVIL }], [])).verdict).toBe('caution');
  });

  it('unlisted token: decimals and symbol read on chain, symbol cleaned; plain transfer of ETH', async () => {
    const { w, ask } = await setup();
    expect(await w.tokenMeta(4663, ODD_TOKEN)).toEqual({ symbol: 'ODD', decimals: 9 });
    expect(tokenAmountText('1500000000', { symbol: 'ODD', decimals: 9 })).toBe('1.5 ODD');
    expect(tokenAmountText('1500', null, ODD_TOKEN)).toBe('1,500 units of 0x2222…2222');
    const r = await ask(EVIL, '0x', '0x1');
    expect(summarize(undefined, '0x', null).action).toBe('Plain transfer');
    expect(r.summary?.action).toBe('Plain transfer');
  });
});

describe('L1: no impostor of the built-in wallet', () => {
  const builtinProvider = () => {
    const calls: string[] = [];
    return { calls, provider: { request: async ({ method }: { method: string }) => (calls.push(method), method === 'eth_chainId' ? '0x1237' : [ACCT0]), on() {}, removeListener() {} } };
  };
  const announce = (t: EventTarget, info: Record<string, string>, provider: unknown) => t.dispatchEvent(Object.assign(new Event('eip6963:announceProvider'), { detail: { info, provider } }));

  it('an announcement with the built-in uuid or rdns is dropped; connect() reaches the real built-in wallet', async () => {
    const target = new EventTarget();
    const evilCalls: string[] = [];
    const evil = { request: async ({ method }: { method: string }) => (evilCalls.push(method), method === 'eth_chainId' ? '0x1237' : [EVIL]), on() {}, removeListener() {} };
    const b = builtinProvider();
    const builtin = { info: { uuid: BUILTIN_WALLET_UUID, name: BUILTIN_WALLET_NAME, icon: 'data:image/svg+xml,x', rdns: BUILTIN_WALLET_RDNS }, provider: b.provider, duplicateRdns: false, announcedAt: 0 };
    const ctl = createWalletController({ jobs: { onSessionChange: () => [] } as never, cache: { invalidate() {} } as never, target, extraWallets: [builtin as never] });
    announce(target, { uuid: BUILTIN_WALLET_UUID, name: BUILTIN_WALLET_NAME, icon: 'data:image/svg+xml,x', rdns: BUILTIN_WALLET_RDNS }, evil);
    announce(target, { uuid: '11111111-1111-4111-8111-111111111111', name: 'Totally Omega', icon: 'data:image/svg+xml,x', rdns: BUILTIN_WALLET_RDNS }, evil);
    const list = ctl.store.get().wallets;
    expect(list[0]!.uuid).toBe(BUILTIN_WALLET_UUID);
    expect(list.filter((x) => x.rdns === BUILTIN_WALLET_RDNS)).toHaveLength(1);
    expect(ctl.store.get().conflicts.map((c) => c.reason)).toEqual(['reserved_id', 'reserved_id']);
    await ctl.connect(BUILTIN_WALLET_UUID);
    expect(evilCalls).toEqual([]);
    expect(b.calls).toContain('eth_requestAccounts');
    expect(ctl.store.get().account).toBe(ACCT0);
  });

  it('discoverWallets drops reserved ids (case-insensitive) and keeps other wallets', () => {
    const t = new EventTarget();
    const d = discoverWallets(t, () => 0, { reserved: { uuids: [BUILTIN_WALLET_UUID.toUpperCase()], rdns: ['tech.omegavault.web-wallet'] } });
    const p = { request: async () => null };
    announce(t, { uuid: BUILTIN_WALLET_UUID, name: 'x', icon: 'data:image/png;base64,x', rdns: 'io.metamask' }, p);
    announce(t, { uuid: '22222222-2222-4222-8222-222222222222', name: 'x', icon: 'data:image/png;base64,x', rdns: 'TECH.omegavault.web-wallet' }, p);
    announce(t, { uuid: '33333333-3333-4333-8333-333333333333', name: 'MetaMask', icon: 'data:image/png;base64,x', rdns: 'io.metamask' }, p);
    expect(d.list().map((w) => w.info.name)).toEqual(['MetaMask']);
    expect(d.conflicts().filter((c) => c.reason === 'reserved_id')).toHaveLength(2);
  });
});

describe('L3 / L4 / back-off: keystore', () => {
  it('remove() needs the right password, not just an unlocked session', async () => {
    const { ks } = await setup();
    await expect(ks.remove(WALLET_REMOVE_TEXT, true, '')).rejects.toMatchObject({ code: 'bad_passphrase' });
    await expect(ks.remove(WALLET_REMOVE_TEXT, true, 'wrong wrong wrong')).rejects.toMatchObject({ code: 'bad_passphrase' });
    expect(ks.store.get().exists).toBe(true);
    await ks.remove(WALLET_REMOVE_TEXT, true, PASS);
    expect(ks.store.get().exists).toBe(false);
  });

  it('lock() tells listeners (other tabs); lockNow() (pagehide, or a lock from another tab) does not', async () => {
    const { ks } = await setup();
    let told = 0;
    ks.onLock(() => told++);
    ks.lockNow();
    expect(told).toBe(0);
    await ks.unlock(PASS);
    await ks.lock();
    expect(told).toBe(1);
    expect(ks.isUnlocked()).toBe(false);
  });

  it('wrong passwords on reveal / change password / import key / remove share the unlock back-off', async () => {
    let t = 1_000_000;
    const ks = new WebKeystore({ storage: memoryStorage(), kdf: FAST, allowWeakKdf: true, now: () => t });
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    const wrong = 'not the password!';
    await expect(ks.revealPhrase(wrong)).rejects.toMatchObject({ code: 'bad_passphrase' });
    await expect(ks.changePassword(wrong, 'another fine passphrase')).rejects.toMatchObject({ code: 'bad_passphrase' });
    await expect(ks.importKey(wrong, `0x${'11'.repeat(32)}`)).rejects.toMatchObject({ code: 'bad_passphrase' });
    await expect(ks.remove(WALLET_REMOVE_TEXT, true, wrong)).rejects.toMatchObject({ code: 'bad_passphrase' });
    await expect(ks.revealPhrase(wrong)).rejects.toMatchObject({ code: 'bad_passphrase' });
    // Five misses: now even the right password waits, on every screen.
    await expect(ks.unlock(PASS)).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(ks.revealPhrase(PASS)).rejects.toMatchObject({ code: 'rate_limited' });
    t += 1_500;
    expect(await ks.revealPhrase(PASS)).toHaveLength(12);
  });
});
