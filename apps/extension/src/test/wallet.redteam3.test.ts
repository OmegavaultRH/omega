/**
 * Red team round 3 (2026-12-15), extension wallet + WalletConnect. Public anvil test phrase, synthetic addresses,
 * fake RPC and a fake WalletConnect client; nothing touches a network.
 *
 *  RT3-EXT-01  A WalletConnect app's URL is only a claim. With Verify not confirming it, a sign-in (SIWE) message for
 *              the claimed site was labelled "Sign-in message for this site. It does not move funds." (info, verdict ok),
 *              so a phishing app claiming opensea.io got a login signature for opensea.io with Omega vouching for it.
 *  RT3-EXT-02  SIWE detection was anchored at the very first character: a message starting with "\r", spaces or a
 *              short prefix line skipped the domain check entirely ("plain message", verdict ok).
 *  RT3-EXT-03  The approval window's approve button was live as soon as it rendered, so a page could pop a request
 *              under the user's next click (double-click / rapid-click jacking). Now armed only after a delay, re-armed
 *              after any blur or hide.
 *  Refuted (kept as regression tests): fee-cap bypasses via gasPrice / maxFeePerGas / type / authorizationList /
 *  missing gas, WalletConnect requests for chains or accounts the session was not approved for, wallet_* methods.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { keccak256, parseTransaction, type Hex } from 'viem';
import { contentSender, makeApp, makeEnv, msg } from './fakeEnv.ts';
import { call } from './helpers.ts';
import { APPROVE_ARM_MS, armState } from '../ui/lib/armed.ts';
import type { WcClientLike, WcFactory, WcNamespaces, WcProposalEvent, WcRequestEvent, WcResponse } from '../background/wc.ts';
import type { FetchLike } from '../shared/walletRpc.ts';

const PASS = 'correct horse battery staple';
const MNEMONIC = 'test test test test test test test test test test test junk';
const ACCT0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ACCT1 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const SITE = 'https://app.example-dex.test';
const PAIR_TOPIC = 'a'.repeat(64);
const SESSION_TOPIC = 'b'.repeat(64);
const URI = `wc:${PAIR_TOPIC}@2?relay-protocol=irn&symKey=${'c'.repeat(64)}&expiryTimestamp=4102444800`;
const siwe = (domain: string, prefix = '') => `${prefix}${domain} wants you to sign in with your Ethereum account:\n${ACCT0}\n\nSign in\n\nURI: https://${domain}\nVersion: 1\nChain ID: 4663\nNonce: 32891756\nIssued At: 2026-12-15T00:00:00Z`;

class FakeWc implements WcClientLike {
  proposalCb?: (p: WcProposalEvent, v: unknown) => void;
  requestCb?: (r: WcRequestEvent, v: unknown) => void;
  responses: { topic: string; r: WcResponse }[] = [];
  live = new Set<string>();
  onProposal(cb: FakeWc['proposalCb']) { this.proposalCb = cb; }
  onRequest(cb: FakeWc['requestCb']) { this.requestCb = cb; }
  onSessionGone() {}
  async pair() {}
  async approve(_id: number, _ns: WcNamespaces) {
    this.live.add(SESSION_TOPIC);
    return { topic: SESSION_TOPIC, expiry: Math.floor(1_900_000_000_000 / 1000) + 7 * 86_400 };
  }
  async reject() {}
  async respond(topic: string, r: WcResponse) { this.responses.push({ topic, r }); }
  async disconnect() {}
  sessions() { return [...this.live].map((topic) => ({ topic, accounts: [], expiry: 0 })); }
  pendingRequests() { return []; }
}

function fakeRpc(chainId = 4663) {
  const sent: Hex[] = [];
  const fetch: FetchLike = async (_url, init) => {
    const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
    const answers: Record<string, unknown> = { eth_chainId: `0x${chainId.toString(16)}`, eth_getTransactionCount: '0x5', eth_getBlockByNumber: { baseFeePerGas: '0x3b9aca00' }, eth_maxPriorityFeePerGas: '0x5f5e100', eth_estimateGas: '0x5208' };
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

async function setupWc() {
  const fx = makeEnv();
  const wc = new FakeWc();
  const factory: WcFactory = async () => wc;
  const rpc = fakeRpc();
  const app = makeApp(fx, { wallet: { pollWaitMs: 0, fetch: rpc.fetch }, wc: { projectId: '0123456789abcdef0123456789abcdef', factory } });
  await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: MNEMONIC });
  return { fx, app, wc, rpc };
}

/** Pair with an app that CLAIMS `url`, approve the session with `verify` as the Verify context. */
async function wcConnect(s: Awaited<ReturnType<typeof setupWc>>, url: string, verify: unknown) {
  await call(s.app, 'wc.pair', { uri: URI });
  s.wc.proposalCb!({ id: 1001, pairingTopic: PAIR_TOPIC, expiryTimestamp: Math.floor(1_900_000_000_000 / 1000) + 300, proposer: { metadata: { name: 'OpenSea', url, description: '' } }, requiredNamespaces: {}, optionalNamespaces: { eip155: { chains: ['eip155:4663', 'eip155:1'], methods: ['personal_sign', 'eth_sendTransaction', 'eth_signTypedData_v4'], events: [] } } }, verify);
  await settle();
  const snap = await call(s.app, 'state.get');
  const req = snap.walletRequests.find((r: { via?: string }) => r.via === 'walletconnect');
  await call(s.app, 'walletRequest.decide', { id: req.id, approve: true, account: ACCT0 });
}

async function wcRequest(s: Awaited<ReturnType<typeof setupWc>>, id: number, method: string, params: unknown[], verify: unknown, chain = 'eip155:4663') {
  s.wc.requestCb!({ id, topic: SESSION_TOPIC, params: { request: { method, params }, chainId: chain } }, verify);
  await settle();
  return (await s.app.wallet.requests()).find((r) => r.via?.rpcId === id);
}

const VALID = { verified: { validation: 'VALID', origin: 'https://opensea.io' } };
const UNKNOWN = { verified: { validation: 'UNKNOWN', origin: 'https://evil.example' } };

describe('RT3-EXT-01 WalletConnect: a sign-in message for the app\'s CLAIMED site is not vouched for', () => {
  it('Verify not confirming the app: SIWE for the claimed domain is high risk, never "for this site"', async () => {
    const s = await setupWc();
    await wcConnect(s, 'https://opensea.io', UNKNOWN);
    const r = await wcRequest(s, 21, 'personal_sign', [siwe('opensea.io'), ACCT0], UNKNOWN);
    expect(r?.status).toBe('pending');
    expect(r!.screening!.verdict).toBe('high');
    expect(r!.screening!.findings.map((f) => f.code)).toContain('siwe_unverified_app');
    expect(r!.screening!.findings.map((f) => f.code)).not.toContain('siwe');
    expect(JSON.stringify(r!.screening)).not.toMatch(/for this site/);
  });

  it('no Verify context at all (worker woke up, relay gave none) is treated the same way', async () => {
    const s = await setupWc();
    await wcConnect(s, 'https://opensea.io', undefined);
    const r = await wcRequest(s, 22, 'personal_sign', [siwe('opensea.io'), ACCT0], undefined);
    expect(r!.screening!.verdict).toBe('high');
    expect(r!.screening!.findings.map((f) => f.code)).toContain('siwe_unverified_app');
  });

  it('Verify confirmed the app: SIWE for its own domain stays an ordinary sign-in (no false alarm)', async () => {
    const s = await setupWc();
    await wcConnect(s, 'https://opensea.io', VALID);
    const r = await wcRequest(s, 23, 'personal_sign', [siwe('opensea.io'), ACCT0], VALID);
    expect(r!.screening!.verdict).toBe('ok');
    expect(r!.screening!.findings.map((f) => f.code)).toContain('siwe');
  });

  it('Verify confirmed, but SIWE for another domain: still a domain mismatch', async () => {
    const s = await setupWc();
    await wcConnect(s, 'https://opensea.io', VALID);
    const r = await wcRequest(s, 24, 'personal_sign', [siwe('app.uniswap.org'), ACCT0], VALID);
    expect(r!.screening!.findings.map((f) => f.code)).toContain('siwe_domain_mismatch');
  });
});

describe('RT3-EXT-02 SIWE detection is not fooled by a leading \\r, spaces or a prefix line', () => {
  const setupSite = async () => {
    const fx = makeEnv();
    const rpc = fakeRpc();
    const app = makeApp(fx, { wallet: { pollWaitMs: 0, fetch: rpc.fetch } });
    fx.origins.add(`${SITE}/*`);
    await app.grants.grant(SITE);
    await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: MNEMONIC });
    const c = (await app.handle(msg('dapp.rpc', { method: 'eth_requestAccounts' }), contentSender(SITE), 'content')) as { ok: true; data: { pending: string } };
    await call(app, 'walletRequest.decide', { id: c.data.pending, approve: true, account: ACCT0 });
    return { fx, app };
  };
  for (const [name, prefix] of [['carriage return', '\r'], ['leading spaces', '   '], ['a prefix line', 'Welcome!\n']] as const) {
    it(`${name}: SIWE for another site from ${SITE} is a high-risk domain mismatch`, async () => {
      const { app } = await setupSite();
      const r = (await app.handle(msg('dapp.rpc', { method: 'personal_sign', params: [siwe('opensea.io', prefix), ACCT0] }), contentSender(SITE), 'content')) as { ok: true; data: { pending: string } };
      const v = await call(app, 'walletRequest.get', { id: r.data.pending });
      expect(v.screening.verdict).toBe('high');
      expect(v.screening.findings.map((f: { code: string }) => f.code)).toContain('siwe_domain_mismatch');
    });
  }
  it('the site\'s own sign-in message is still an ordinary sign-in', async () => {
    const { app } = await setupSite();
    const r = (await app.handle(msg('dapp.rpc', { method: 'personal_sign', params: [siwe('app.example-dex.test'), ACCT0] }), contentSender(SITE), 'content')) as { ok: true; data: { pending: string } };
    const v = await call(app, 'walletRequest.get', { id: r.data.pending });
    expect(v.screening).toMatchObject({ verdict: 'ok', findings: [{ code: 'siwe' }] });
  });
});

describe('RT3-EXT-03 approval window: the approve button arms only after a delay, and re-arms after blur/hide', () => {
  it('pure arming rule', () => {
    expect(APPROVE_ARM_MS).toBeGreaterThanOrEqual(500);
    // not shown yet / hidden / not focused → never armed
    expect(armState({ shownAt: null, focused: true, hidden: false }, 10_000).armed).toBe(false);
    expect(armState({ shownAt: 0, focused: true, hidden: true }, 10_000).armed).toBe(false);
    expect(armState({ shownAt: 0, focused: false, hidden: false }, 10_000).armed).toBe(false);
    // shown and focused: armed only after the delay
    expect(armState({ shownAt: 1_000, focused: true, hidden: false }, 1_000 + 100).armed).toBe(false);
    expect(armState({ shownAt: 1_000, focused: true, hidden: false }, 1_000 + 100).waitMs).toBe(APPROVE_ARM_MS - 100);
    expect(armState({ shownAt: 1_000, focused: true, hidden: false }, 1_000 + APPROVE_ARM_MS).armed).toBe(true);
    // a clock that moved backwards never arms early
    expect(armState({ shownAt: 5_000, focused: true, hidden: false }, 1_000).armed).toBe(false);
  });

  it('the Approve screen gates its approve button on the arming hook (source check)', () => {
    const src = readFileSync(resolve(__dirname, '../ui/screens/Wallet.tsx'), 'utf8');
    const approve = src.slice(src.indexOf('export function Approve('), src.indexOf('function ApproveSkeleton('));
    expect(approve).toMatch(/const armed = useArmed\(/);
    const button = approve.slice(approve.indexOf('data-testid="w-approve-go"') - 400, approve.indexOf('data-testid="w-approve-go"'));
    expect(button).toMatch(/!armed/);
  });
});

// ------------------------------------------------------------------ refuted attacks (regression)
describe('refuted: fee-cap and transaction-shape bypasses on the built-in wallet', () => {
  const setupSite = async () => {
    const fx = makeEnv();
    const rpc = fakeRpc();
    const app = makeApp(fx, { wallet: { pollWaitMs: 0, fetch: rpc.fetch } });
    fx.origins.add(`${SITE}/*`);
    await app.grants.grant(SITE);
    await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: MNEMONIC });
    const c = (await app.handle(msg('dapp.rpc', { method: 'eth_requestAccounts' }), contentSender(SITE), 'content')) as { ok: true; data: { pending: string } };
    await call(app, 'walletRequest.decide', { id: c.data.pending, approve: true, account: ACCT0 });
    return { fx, app, rpc };
  };

  it('gasPrice, maxFeePerGas, maxPriorityFeePerGas, type 0/4 and authorizationList from the site are ignored: an EIP-1559 tx with the wallet\'s own fees, no authorization list', async () => {
    const { app, rpc } = await setupSite();
    const tx = { from: ACCT0, to: '0x00000000000000000000000000000000000b0b0b', value: '0x1', gasPrice: '0xffffffffffff', maxFeePerGas: '0xffffffffffffff', maxPriorityFeePerGas: '0xffffffffffffff', type: '0x4', authorizationList: [{ chainId: '0x1237', address: '0x00000000000000000000000000000000000bad01', nonce: '0x0', r: '0x1', s: '0x1', yParity: '0x0' }] };
    const r = (await app.handle(msg('dapp.rpc', { method: 'eth_sendTransaction', params: [tx] }), contentSender(SITE), 'content')) as { ok: true; data: { pending: string } };
    const q = await call(app, 'wallet.feeQuote', { requestId: r.data.pending });
    await call(app, 'walletRequest.decide', { id: r.data.pending, approve: true, maxFeeWei: q.maxFeeWei });
    expect(rpc.sent).toHaveLength(1);
    const p = parseTransaction(rpc.sent[0]!);
    expect(p.type).toBe('eip1559');
    expect((p as { authorizationList?: unknown }).authorizationList).toBeUndefined();
    expect(p.maxFeePerGas! * p.gas!).toBeLessThanOrEqual(BigInt(q.maxFeeWei));
    expect(p.maxPriorityFeePerGas).toBe(100_000_000n);
  });

  it('a site-supplied gas limit counts against the approved cap: one wei less than gas × maxFee refuses', async () => {
    const { app, rpc } = await setupSite();
    const r = (await app.handle(msg('dapp.rpc', { method: 'eth_sendTransaction', params: [{ from: ACCT0, to: '0x00000000000000000000000000000000000b0b0b', gas: '0x1c9c380' }] }), contentSender(SITE), 'content')) as { ok: true; data: { pending: string } };
    const q = await call(app, 'wallet.feeQuote', { requestId: r.data.pending });
    expect(BigInt(q.gas)).toBe(30_000_000n);
    await expect(call(app, 'walletRequest.decide', { id: r.data.pending, approve: true, maxFeeWei: (BigInt(q.maxFeeWei) - 1n).toString() })).rejects.toMatchObject({ code: 'conflict' });
    expect(rpc.sent).toHaveLength(0);
  });

  it('a gas limit above 30M, a contract deployment and a chainId for another network are refused before any window', async () => {
    const { app } = await setupSite();
    const send = (t: Record<string, unknown>) => app.handle(msg('dapp.rpc', { method: 'eth_sendTransaction', params: [t] }), contentSender(SITE), 'content') as Promise<{ ok: true; data: { rpcError?: { code: number }; pending?: string } }>;
    const big = await send({ from: ACCT0, to: '0x00000000000000000000000000000000000b0b0b', gas: '0x1c9c381' });
    // accepted for review, but the fee quote (and so signing) refuses it
    await expect(call(app, 'wallet.feeQuote', { requestId: big.data.pending })).rejects.toMatchObject({ code: 'invalid_payload' });
    expect((await send({ from: ACCT0, data: '0x6000' })).data.rpcError?.code).toBe(-32602);
    expect((await send({ from: ACCT0, to: '0x00000000000000000000000000000000000b0b0b', chainId: '0x1' })).data.rpcError?.code).toBe(-32602);
  });

  it('wallet_addEthereumChain, wallet_requestPermissions, eth_sign and wallet_sendCalls are unsupported (4200)', async () => {
    const { app } = await setupSite();
    for (const m of ['wallet_addEthereumChain', 'wallet_requestPermissions', 'eth_sign', 'wallet_sendCalls', 'eth_signTransaction', 'wallet_grantPermissions']) {
      expect(await app.handle(msg('dapp.rpc', { method: m, params: [{}] }), contentSender(SITE), 'content')).toMatchObject({ ok: true, data: { rpcError: { code: 4200 } } });
    }
  });
});

describe('refuted: WalletConnect requests outside what the session was approved for', () => {
  it('a chain the session did not approve, an account it did not approve and unsupported methods are answered with errors and open no window', async () => {
    const s = await setupWc();
    await wcConnect(s, 'https://opensea.io', VALID);
    expect(await wcRequest(s, 31, 'personal_sign', ['0x6869', ACCT0], VALID, 'eip155:137')).toBeUndefined();
    expect(await wcRequest(s, 32, 'personal_sign', ['0x6869', ACCT1], VALID)).toBeUndefined();
    expect(await wcRequest(s, 33, 'eth_sendTransaction', [{ from: ACCT1, to: ACCT0 }], VALID)).toBeUndefined();
    expect(await wcRequest(s, 34, 'eth_sign', [ACCT0, '0x' + '11'.repeat(32)], VALID)).toBeUndefined();
    expect(await wcRequest(s, 35, 'wallet_switchEthereumChain', [{ chainId: '0x89' }], VALID)).toBeUndefined();
    expect(await wcRequest(s, 36, 'eth_signTypedData_v4', [ACCT0, JSON.stringify({ domain: { chainId: 1 }, types: { EIP712Domain: [], M: [{ name: 'a', type: 'uint256' }] }, primaryType: 'M', message: { a: '1' } })], VALID)).toBeUndefined();
    const codes = Object.fromEntries(s.wc.responses.map((x) => [(x.r as { id: number }).id, 'error' in x.r ? x.r.error.code : 'ok']));
    expect(codes).toMatchObject({ 31: 4901, 32: 4100, 33: 4100, 34: 4200, 35: 4902, 36: -32602 });
  });
});
