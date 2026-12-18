/**
 * WalletConnect v2 (wallet side): URI checks, namespace plan, and the service with a fake SDK client. Every request
 * must go through the same approval window and checks as a website request: nothing is approved or signed
 * automatically, sessions are bound to the approved account, transactions need the approved maximum network fee.
 * Keys are the public anvil test phrase; RPC is faked; nothing touches a network.
 */
import { describe, expect, it } from 'vitest';
import { keccak256, recoverMessageAddress, recoverTypedDataAddress, type Hex } from 'viem';
import { makeApp, makeEnv } from './fakeEnv.ts';
import { call } from './helpers.ts';
import { buildNamespaces, parseWcUri, peerView, verifyWord } from '../shared/walletconnect.ts';
import { LOCAL_KEYS } from '../shared/store.ts';
import type { WcClientLike, WcFactory, WcNamespaces, WcProposalEvent, WcRequestEvent, WcResponse } from '../background/wc.ts';
import type { FetchLike } from '../shared/walletRpc.ts';

const PASS = 'correct horse battery staple';
const MNEMONIC = 'test test test test test test test test test test test junk';
const ACCT0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ACCT1 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const PROJECT = '0123456789abcdef0123456789abcdef';
const PAIR_TOPIC = 'a'.repeat(64);
const SESSION_TOPIC = 'b'.repeat(64);
const URI = `wc:${PAIR_TOPIC}@2?relay-protocol=irn&symKey=${'c'.repeat(64)}&expiryTimestamp=4102444800`;

class FakeWc implements WcClientLike {
  proposalCb?: (p: WcProposalEvent, v: unknown) => void;
  requestCb?: (r: WcRequestEvent, v: unknown) => void;
  goneCb?: (t: string) => void;
  paired: string[] = [];
  approved: { id: number; ns: WcNamespaces }[] = [];
  rejected: { id: number; code: number }[] = [];
  responses: { topic: string; r: WcResponse }[] = [];
  disconnected: string[] = [];
  live = new Set<string>();
  pending: WcRequestEvent[] = [];
  onProposal(cb: FakeWc['proposalCb']) { this.proposalCb = cb; }
  onRequest(cb: FakeWc['requestCb']) { this.requestCb = cb; }
  onSessionGone(cb: FakeWc['goneCb']) { this.goneCb = cb; }
  async pair(uri: string) { this.paired.push(uri); }
  async approve(id: number, ns: WcNamespaces) {
    this.approved.push({ id, ns });
    this.live.add(SESSION_TOPIC);
    return { topic: SESSION_TOPIC, expiry: Math.floor(1_900_000_000_000 / 1000) + 7 * 86_400 };
  }
  async reject(id: number, reason: { code: number }) { this.rejected.push({ id, code: reason.code }); }
  async respond(topic: string, r: WcResponse) { this.responses.push({ topic, r }); }
  async disconnect(topic: string) { this.disconnected.push(topic); this.live.delete(topic); }
  sessions() { return [...this.live].map((topic) => ({ topic, accounts: [], expiry: 0 })); }
  pendingRequests() { return this.pending; }
}

function fakeRpc() {
  const sent: Hex[] = [];
  const fetch: FetchLike = async (_url, init) => {
    const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
    const answers: Record<string, unknown> = { eth_chainId: '0x1237', eth_getTransactionCount: '0x5', eth_getBlockByNumber: { baseFeePerGas: '0x3b9aca00' }, eth_maxPriorityFeePerGas: '0x5f5e100', eth_estimateGas: '0x5208' };
    if (method === 'eth_sendRawTransaction') {
      sent.push(params[0] as Hex);
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result: keccak256(params[0] as Hex) }) };
    }
    return { ok: true, status: 200, json: async () => (method in answers ? { jsonrpc: '2.0', id, result: answers[method] } : { jsonrpc: '2.0', id, error: { code: -32601, message: 'no' } }) };
  };
  return { fetch, sent };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle() {
  for (let i = 0; i < 20; i++) await tick();
}

async function setup(o: { projectId?: string | null; wallet?: boolean } = {}) {
  const fx = makeEnv();
  const wc = new FakeWc();
  let created = 0;
  const factory: WcFactory = async () => {
    created++;
    return wc;
  };
  const rpc = fakeRpc();
  const app = makeApp(fx, { wallet: { pollWaitMs: 0, fetch: rpc.fetch }, wc: { ...(o.projectId === null ? {} : { projectId: o.projectId ?? PROJECT }), factory } });
  if (o.wallet !== false) await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: MNEMONIC });
  return { fx, app, wc, rpc, created: () => created };
}

const proposal = (over: Partial<WcProposalEvent> = {}): WcProposalEvent => ({
  id: 1001,
  pairingTopic: PAIR_TOPIC,
  expiryTimestamp: Math.floor(1_900_000_000_000 / 1000) + 300,
  proposer: { metadata: { name: 'Example DEX', url: 'https://app.example-dex.test', description: 'Swap tokens' } },
  requiredNamespaces: {},
  optionalNamespaces: { eip155: { chains: ['eip155:4663', 'eip155:1', 'eip155:137'], methods: ['eth_sendTransaction', 'personal_sign', 'eth_signTypedData_v4', 'eth_sign'], events: ['chainChanged'] } },
  ...over,
});

async function connect(s: Awaited<ReturnType<typeof setup>>, account = ACCT0, verify: unknown = undefined) {
  await call(s.app, 'wc.pair', { uri: URI });
  s.wc.proposalCb!(proposal(), verify);
  await settle();
  const snap = await call(s.app, 'state.get');
  const req = snap.walletRequests.find((r: { via?: string }) => r.via === 'walletconnect');
  expect(req).toBeTruthy();
  await call(s.app, 'walletRequest.decide', { id: req.id, approve: true, account });
  return req.id as string;
}

const request = (id: number, method: string, params: unknown[], chain = 'eip155:4663'): WcRequestEvent => ({ id, topic: SESSION_TOPIC, params: { request: { method, params }, chainId: chain } });

async function pendingFor(s: Awaited<ReturnType<typeof setup>>, rpcId: number) {
  await settle();
  const reqs = await s.app.wallet.requests();
  return reqs.find((r) => r.via?.rpcId === rpcId && r.status === 'pending');
}

describe('WalletConnect URI and namespaces', () => {
  it('accepts a v2 pairing link and refuses v1, missing keys and unknown relays', () => {
    expect(parseWcUri(URI)).toMatchObject({ topic: PAIR_TOPIC, symKey: 'c'.repeat(64), relayProtocol: 'irn', expiryTimestamp: 4102444800 });
    expect(() => parseWcUri('wc:00e46b69-d0cc-4b3e-b6a2-cee442f97188@1?bridge=https%3A%2F%2Fbridge.walletconnect.org&key=91303dedf64285cbbaf9120f6e9d160a5c8aa3deb67017a3874cd272323f48ae')).toThrow(/v1/);
    expect(() => parseWcUri(`wc:${PAIR_TOPIC}@2?relay-protocol=irn`)).toThrow(/no key/);
    expect(() => parseWcUri(`wc:${PAIR_TOPIC}@2?relay-protocol=evil&symKey=${'c'.repeat(64)}`)).toThrow(/relay/);
    expect(() => parseWcUri('https://evil.test')).toThrow(/not a WalletConnect link/);
  });

  it('approves only chains the wallet signs for, one account, and refuses unmet requirements', () => {
    const ok = buildNamespaces({}, proposal().optionalNamespaces!, [4663, 46630, 1], ACCT0, 4663);
    expect(ok.ok && ok.chains).toEqual([4663, 1]);
    expect(ok.ok && ok.namespaces.eip155.accounts).toEqual([`eip155:4663:${ACCT0}`, `eip155:1:${ACCT0}`]);
    expect(ok.ok && ok.namespaces.eip155.methods).not.toContain('eth_sign'); // optional and unsupported: not offered
    const req = buildNamespaces({ eip155: { chains: ['eip155:137'], methods: ['eth_sendTransaction'] } }, {}, [4663, 1], ACCT0);
    expect(req).toMatchObject({ ok: false, reason: 'unsupported_chains' });
    expect(buildNamespaces({ solana: { chains: ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'] } }, {}, [4663], ACCT0)).toMatchObject({ ok: false, reason: 'unsupported_namespace' });
    expect(buildNamespaces({}, { eip155: { chains: ['eip155:137'] } }, [4663], ACCT0)).toMatchObject({ ok: false, reason: 'no_common_chain' });
    expect(buildNamespaces({ 'eip155:4663': { methods: ['personal_sign'] } }, {}, [4663], ACCT0)).toMatchObject({ ok: true, chains: [4663] });
  });

  it('peer metadata is bounded and stripped of control and bidi characters; Verify never defaults to valid', () => {
    const p = peerView({ name: 'Uni‮swap\u0000' + 'x'.repeat(100), url: 'javascript:alert(1)' });
    expect(p.name).not.toMatch(/[‮\u0000]/);
    expect(p.name.length).toBeLessThanOrEqual(60);
    expect(p.origin).toBe('walletconnect://unknown-app');
    expect(verifyWord(undefined)).toBe('unknown');
    expect(verifyWord({ verified: { validation: 'VALID', isScam: true } })).toBe('scam');
    expect(verifyWord({ verified: { validation: 'INVALID' } })).toBe('invalid');
  });
});

describe('WalletConnect service', () => {
  it('without a project id: unavailable, no client created, snapshot says so, nothing crashes', async () => {
    const s = await setup({ projectId: null });
    const snap = await call(s.app, 'state.get');
    expect(snap.walletConnect).toEqual({ available: false, sessions: [] });
    await expect(call(s.app, 'wc.pair', { uri: URI })).rejects.toMatchObject({ code: 'unavailable' });
    await s.app.boot();
    expect(s.created()).toBe(0);
  });

  it('pairing needs a wallet and a valid, unexpired link', async () => {
    const s = await setup({ wallet: false });
    await expect(call(s.app, 'wc.pair', { uri: URI })).rejects.toThrow(/wallet first/);
    const t = await setup();
    await expect(call(t.app, 'wc.pair', { uri: 'wc:nope' })).rejects.toMatchObject({ code: 'invalid_payload' });
    await expect(call(t.app, 'wc.pair', { uri: URI.replace('4102444800', '1700000000') })).rejects.toMatchObject({ code: 'expired' });
    expect(t.wc.paired).toEqual([]);
  });

  it('a session proposal opens the approval window and is only approved by the user, with the chosen account', async () => {
    const s = await setup();
    await call(s.app, 'wallet.addAccount', {});
    await call(s.app, 'wc.pair', { uri: URI });
    expect(s.wc.paired).toEqual([URI]);
    s.wc.proposalCb!(proposal(), undefined);
    await settle();
    expect(s.wc.approved).toEqual([]);
    const req = (await s.app.wallet.requests()).find((r) => r.via)!;
    expect(s.fx.opened).toContain(`dashboard.html#/approve/${req.id}`);
    expect(req).toMatchObject({ method: 'eth_requestAccounts', origin: 'https://app.example-dex.test', tabId: -1, via: { kind: 'walletconnect', rpcId: 1001, verify: 'unknown' }, proposal: { chains: [4663, 1] } });
    const view = await call(s.app, 'walletRequest.get', { id: req.id });
    expect(view.screening.findings.map((f: { code: string }) => f.code)).toContain('wc_unverified');
    await call(s.app, 'walletRequest.decide', { id: req.id, approve: true, account: ACCT1 });
    expect(s.wc.approved).toHaveLength(1);
    expect(s.wc.approved[0]!.ns.eip155.accounts).toEqual([`eip155:4663:${ACCT1}`, `eip155:1:${ACCT1}`]);
    const sessions = (await call(s.app, 'wc.sessions')).sessions;
    expect(sessions).toMatchObject([{ topic: SESSION_TOPIC, accounts: [ACCT1], chains: [4663, 1], peer: { name: 'Example DEX' } }]);
    // Not a website connection: the page at the claimed origin gets nothing.
    expect((await call(s.app, 'state.get')).connections).toEqual([]);
    // A second decide on the same proposal is refused.
    await expect(call(s.app, 'walletRequest.decide', { id: req.id, approve: true, account: ACCT0 })).rejects.toMatchObject({ code: 'conflict' });
    expect(s.wc.approved).toHaveLength(1);
    expect(s.fx.alarms.has('omega.wc.keepalive')).toBe(true);
  });

  it('rejecting a proposal tells the app; unsupported required chains are refused without a window', async () => {
    const s = await setup();
    await call(s.app, 'wc.pair', { uri: URI });
    s.wc.proposalCb!(proposal(), undefined);
    await settle();
    const req = (await s.app.wallet.requests()).find((r) => r.via)!;
    await call(s.app, 'walletRequest.decide', { id: req.id, approve: false });
    expect(s.wc.rejected).toEqual([{ id: 1001, code: 5000 }]);
    const opened = s.fx.opened.length;
    s.wc.proposalCb!(proposal({ id: 1002, requiredNamespaces: { eip155: { chains: ['eip155:137'], methods: ['eth_sendTransaction'] } } }), undefined);
    await settle();
    expect(s.wc.rejected).toContainEqual({ id: 1002, code: 5100 });
    expect(s.fx.opened.length).toBe(opened);
    expect((await call(s.app, 'wc.sessions')).problem.message).toMatch(/chain 137/);
  });

  it('a scam or mismatched Verify result is a high-risk finding', async () => {
    const s = await setup();
    await call(s.app, 'wc.pair', { uri: URI });
    s.wc.proposalCb!(proposal(), { verified: { validation: 'INVALID', origin: 'https://evil.test' } });
    await settle();
    const req = (await s.app.wallet.requests()).find((r) => r.via)!;
    expect(req.screening.verdict).toBe('high');
    expect(req.screening.findings[0]!.code).toBe('wc_domain_mismatch');
  });

  it('personal_sign and eth_signTypedData_v4: approval window, then a valid signature goes back to the app', async () => {
    const s = await setup();
    await connect(s);
    s.wc.requestCb!(request(7, 'personal_sign', ['0x68656c6c6f', ACCT0]), undefined);
    const ps = await pendingFor(s, 7);
    expect(ps).toMatchObject({ method: 'personal_sign', account: ACCT0, via: { topic: SESSION_TOPIC } });
    expect(s.wc.responses).toEqual([]); // nothing answered before the user decides
    await call(s.app, 'walletRequest.decide', { id: ps!.id, approve: true });
    const sig = s.wc.responses.find((x) => x.r.id === 7)!.r as { result: Hex };
    expect(await recoverMessageAddress({ message: 'hello', signature: sig.result })).toBe(ACCT0);

    const td = { domain: { name: 'Test', version: '1', chainId: 4663 }, types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }], Note: [{ name: 'text', type: 'string' }] }, primaryType: 'Note', message: { text: 'hi' } };
    s.wc.requestCb!(request(8, 'eth_signTypedData_v4', [ACCT0, JSON.stringify(td)]), undefined);
    const t = await pendingFor(s, 8);
    await call(s.app, 'walletRequest.decide', { id: t!.id, approve: true });
    const tsig = s.wc.responses.find((x) => x.r.id === 8)!.r as { result: Hex };
    const { EIP712Domain: _d, ...types } = td.types;
    expect(await recoverTypedDataAddress({ domain: td.domain, types, primaryType: 'Note', message: td.message, signature: tsig.result })).toBe(ACCT0);
  });

  it('eth_sendTransaction needs the approved fee cap and is screened; rejecting answers 4001', async () => {
    const s = await setup();
    await connect(s);
    s.wc.requestCb!(request(9, 'eth_sendTransaction', [{ from: ACCT0, to: '0x000000000000000000000000000000000000dEaD', value: '0x2386f26fc10000' }]), undefined);
    const r = await pendingFor(s, 9);
    expect(r?.tx).toMatchObject({ to: '0x000000000000000000000000000000000000dEaD', value: '10000000000000000' });
    await expect(call(s.app, 'walletRequest.decide', { id: r!.id, approve: true })).rejects.toThrow(/maximum network fee/);
    await expect(call(s.app, 'walletRequest.decide', { id: r!.id, approve: true, maxFeeWei: '1' })).rejects.toThrow(/fees rose/);
    expect(s.rpc.sent).toEqual([]);
    expect(s.wc.responses.find((x) => x.r.id === 9)!.r).toMatchObject({ error: { code: -32603 } });

    s.wc.requestCb!(request(10, 'eth_sendTransaction', [{ from: ACCT0, to: '0x000000000000000000000000000000000000dEaD', value: '0x1' }]), undefined);
    const r2 = await pendingFor(s, 10);
    const fee = await call(s.app, 'wallet.feeQuote', { requestId: r2!.id });
    await call(s.app, 'walletRequest.decide', { id: r2!.id, approve: true, maxFeeWei: fee.maxFeeWei });
    expect(s.rpc.sent).toHaveLength(1);
    expect(s.wc.responses.find((x) => x.r.id === 10)!.r).toMatchObject({ result: keccak256(s.rpc.sent[0]!) });

    // Same per-app limit as websites (the proposal the user started by pasting the link does not count): a 4th
    // window within a minute is refused (answered, no window).
    s.wc.requestCb!(request(12, 'personal_sign', ['0x6869', ACCT0]), undefined);
    expect(await pendingFor(s, 12)).toBeTruthy();
    s.wc.requestCb!(request(13, 'personal_sign', ['0x6869', ACCT0]), undefined);
    await settle();
    expect(s.wc.responses.find((x) => x.r.id === 13)!.r).toMatchObject({ error: { code: 4001 } });
    s.fx.advance(60_000);
    s.wc.requestCb!(request(11, 'personal_sign', ['0x6869', ACCT0]), undefined);
    const r3 = await pendingFor(s, 11);
    await call(s.app, 'walletRequest.decide', { id: r3!.id, approve: false });
    expect(s.wc.responses.find((x) => x.r.id === 11)!.r).toMatchObject({ error: { code: 4001 } });
  });

  it('requests for other accounts, unapproved chains, unknown sessions and unsupported methods are answered with errors, no window', async () => {
    const s = await setup();
    await connect(s);
    const opened = s.fx.opened.length;
    s.wc.requestCb!(request(20, 'personal_sign', ['0x68', ACCT1]), undefined);
    s.wc.requestCb!(request(21, 'personal_sign', ['0x68', ACCT0], 'eip155:137'), undefined);
    s.wc.requestCb!({ ...request(22, 'personal_sign', ['0x68', ACCT0]), topic: 'd'.repeat(64) }, undefined);
    s.wc.requestCb!(request(23, 'eth_sign', [ACCT0, '0x' + '11'.repeat(32)]), undefined);
    s.wc.requestCb!(request(24, 'eth_chainId', []), undefined);
    s.wc.requestCb!(request(25, 'eth_accounts', []), undefined);
    await settle();
    expect(s.fx.opened.length).toBe(opened);
    const by = (id: number) => s.wc.responses.find((x) => x.r.id === id)!.r;
    expect(by(20)).toMatchObject({ error: { code: 4100 } });
    expect(by(21)).toMatchObject({ error: { code: 4901 } });
    expect(by(22)).toMatchObject({ error: { code: 4100 } });
    expect(by(23)).toMatchObject({ error: { code: 4200 } });
    expect(by(24)).toMatchObject({ result: '0x1237' });
    expect(by(25)).toMatchObject({ result: [ACCT0] });
  });

  it('a request delivered twice (worker restart) opens one window; a disconnected session cannot be signed for', async () => {
    const s = await setup();
    await connect(s);
    const ev = request(30, 'personal_sign', ['0x68', ACCT0]);
    s.wc.requestCb!(ev, undefined);
    s.wc.requestCb!(ev, undefined);
    await settle();
    s.wc.requestCb!(ev, undefined);
    await settle();
    const reqs = (await s.app.wallet.requests()).filter((r) => r.via?.rpcId === 30);
    expect(reqs).toHaveLength(1);
    await call(s.app, 'wc.disconnect', { topic: SESSION_TOPIC });
    expect(s.wc.disconnected).toEqual([SESSION_TOPIC]);
    await expect(call(s.app, 'walletRequest.decide', { id: reqs[0]!.id, approve: true })).rejects.toThrow(/no longer connected/);
    expect(s.wc.responses.find((x) => x.r.id === 30)!.r).toMatchObject({ error: { code: 4100 } });
    expect((await call(s.app, 'wc.sessions')).sessions).toEqual([]);
    expect(s.fx.alarms.has('omega.wc.keepalive')).toBe(false);
  });

  it('a page at the claimed origin can never collect a WalletConnect result', async () => {
    const s = await setup();
    await connect(s);
    s.fx.origins.add('https://app.example-dex.test/*');
    await s.app.grants.grant('https://app.example-dex.test');
    s.wc.requestCb!(request(40, 'personal_sign', ['0x68', ACCT0]), undefined);
    const r = await pendingFor(s, 40);
    for (const tab of [-1, 7]) {
      const res = await s.app.handle({ v: 1, id: `poll_${tab}_xxxxxxxx`, type: 'dapp.poll', payload: { requestId: r!.id } }, { id: 'abcdefghijklmnopabcdefghijklmnop', url: 'https://app.example-dex.test/x', origin: 'https://app.example-dex.test', frameId: 0, tab: { id: tab }, documentLifecycle: 'active' } as never, 'content');
      expect(res.ok).toBe(false);
    }
  });

  it('the app ending the session removes it; removing the wallet disconnects every session and wipes WalletConnect storage', async () => {
    const s = await setup();
    await connect(s);
    await s.wc.disconnect(SESSION_TOPIC); // app side
    s.wc.goneCb!(SESSION_TOPIC);
    await settle();
    expect((await call(s.app, 'wc.sessions')).sessions).toEqual([]);
    const t = await setup();
    await connect(t);
    await t.app.wallet.store.lock();
    await call(t.app, 'wallet.remove', { confirmText: 'REMOVE WALLET', backupAcknowledged: true });
    expect(t.wc.disconnected).toContain(SESSION_TOPIC);
    expect(t.fx.local.data.has('omega.wcSessions')).toBe(false);
    expect(t.fx.local.data.has('omega.walletconnect')).toBe(false);
  });

  it('SDK storage stays in one allow-listed chrome.storage.local key and never holds wallet secrets', async () => {
    const s = await setup();
    await connect(s);
    const kv = (s.app.wc as unknown as { kv(): { setItem(k: string, v: unknown): Promise<void>; getItem(k: string): Promise<unknown>; getKeys(): Promise<string[]> } }).kv();
    await kv.setItem('wc@2:core:0.3//keychain', { [SESSION_TOPIC]: 'ff'.repeat(32) });
    expect(await kv.getItem('wc@2:core:0.3//keychain')).toEqual({ [SESSION_TOPIC]: 'ff'.repeat(32) });
    expect(await kv.getKeys()).toEqual(['wc@2:core:0.3//keychain']);
    expect([...s.fx.local.data.keys()].every((k) => LOCAL_KEYS.has(k))).toBe(true);
    const dump = s.fx.local.dump() + s.fx.session.dump();
    expect(dump).not.toContain(PASS);
    expect(dump).not.toMatch(/test test test/);
  });

  it('after a worker restart, the client reconnects when sessions exist and picks up queued requests', async () => {
    const s = await setup();
    await connect(s);
    const fresh = new FakeWc();
    fresh.live.add(SESSION_TOPIC);
    fresh.pending = [request(50, 'personal_sign', ['0x68', ACCT0])];
    const app2 = makeApp(s.fx, { wallet: { pollWaitMs: 0, fetch: s.rpc.fetch }, wc: { projectId: PROJECT, factory: async () => fresh } });
    await app2.boot();
    await settle();
    const r = (await app2.wallet.requests()).find((x) => x.via?.rpcId === 50);
    expect(r?.status).toBe('pending');
  });
});
