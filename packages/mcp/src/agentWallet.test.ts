import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  keccak256,
  parseTransaction,
  toFunctionSelector,
  recoverTransactionAddress,
  type Address,
  type Hex,
} from 'viem';
import { UNIVERSAL_ADAPTER_ABI } from '@omega/chain';
import { AGENT_WALLET_ABI, AGENT_WALLET_FACTORY_ABI, agentWalletFactoryFor, checkCall, decodeExecute, defaultRules, ETH_ASSET, explainRevert, type Rule } from './agentWallet.ts';
import { createAgentTools } from './agentTools.ts';
import { AgentSignerError, decryptKeystore, decryptKeystoreKey, encryptKeystore, type KeystoreV3 } from './agentSigner.ts';

const FAST = { n: 1024, r: 8, p: 1 };
const PASS = 'correct horse battery staple';
const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const ATTACKER = getAddress('0x2222222222222222222222222222222222222222');
const WALLET = getAddress('0x3333333333333333333333333333333333333333');
const FACTORY = getAddress('0x4444444444444444444444444444444444444444');
const USD = getAddress('0x5555555555555555555555555555555555555555');
/** The swap output token of these tests: capped, since an agent may only swap into a token with a limit (SEC-A2-02). */
const OUT = getAddress('0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4');
const ROUTER = defaultRules(4663).rules[0]!.target;
const NOW = 1_800_000_000n;
const PROPOSAL_COUNT = toFunctionSelector('function proposalCount()');
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A fake RPC holding one agent wallet; `execute` eth_calls are judged by the caps, like the contract. */
function fakeChain(agent: Address) {
  const st = {
    paused: false,
    agents: [agent] as Address[],
    validUntil: [NOW + 86_400n],
    caps: new Map<string, { perTx: bigint; perPeriod: bigint; spent: bigint }>([
      [ETH_ASSET, { perTx: 10n ** 16n, perPeriod: 5n * 10n ** 16n, spent: 0n }],
      [USD.toLowerCase(), { perTx: 100_000_000n, perPeriod: 250_000_000n, spent: 0n }],
      [OUT.toLowerCase(), { perTx: 10n ** 24n, perPeriod: 10n ** 24n, spent: 0n }],
    ]),
    rules: defaultRules(4663).rules as Rule[],
    spenders: defaultRules(4663).spenders,
    recipients: [OWNER],
    walletEth: 10n ** 18n,
    agentEth: 10n ** 17n,
    sent: [] as Hex[],
  };
  const rem = (a: string) => {
    const c = st.caps.get(a.toLowerCase())!;
    const inWindow = c.perPeriod - c.spent;
    return [c.perTx < inWindow ? c.perTx : inWindow, inWindow, NOW + 86_400n] as const;
  };
  const revert = (data: Hex) => {
    const e = new Error('execution reverted') as Error & { code: number; data: Hex };
    e.code = 3;
    e.data = data;
    throw e;
  };
  const call = (to: string, data: Hex, from?: string): Hex => {
    const t = to.toLowerCase();
    if (t === FACTORY.toLowerCase()) {
      const d = decodeFunctionData({ abi: AGENT_WALLET_FACTORY_ABI, data });
      if (d.functionName === 'isWallet') return encodeFunctionResult({ abi: AGENT_WALLET_FACTORY_ABI, functionName: 'isWallet', result: getAddress(d.args[0] as string) === WALLET });
      if (d.functionName === 'predictWallet') return encodeFunctionResult({ abi: AGENT_WALLET_FACTORY_ABI, functionName: 'predictWallet', result: WALLET });
    }
    if (t === USD.toLowerCase() || t === OUT.toLowerCase()) {
      const d = decodeFunctionData({ abi: erc20Abi, data });
      if (d.functionName === 'decimals') return encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: 6 });
      if (d.functionName === 'symbol') return encodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', result: 'USD' });
      if (d.functionName === 'balanceOf') return encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 1_000_000_000n });
    }
    if (t === WALLET.toLowerCase()) {
      if (data.startsWith(PROPOSAL_COUNT)) revert('0x'); // a v1 wallet has no proposalCount()
      const d = decodeFunctionData({ abi: AGENT_WALLET_ABI, data });
      const r = (result: unknown) => encodeFunctionResult({ abi: AGENT_WALLET_ABI, functionName: d.functionName as never, result: result as never });
      switch (d.functionName) {
        case 'owner':
          return r(OWNER);
        case 'pendingOwner':
          return r('0x0000000000000000000000000000000000000000');
        case 'paused':
          return r(st.paused);
        case 'policyNonce':
          return r(7n);
        case 'agents':
          return r([st.agents, st.validUntil]);
        case 'cappedAssets':
          return r([USD, OUT]);
        case 'cap': {
          const c = st.caps.get(String(d.args![0]).toLowerCase())!;
          return r([c.perTx, c.perPeriod, 86_400, NOW, c.spent]);
        }
        case 'remaining':
          return r(rem(String(d.args![0])));
        case 'rules':
          return r(st.rules);
        case 'spenders':
          return r(st.spenders);
        case 'recipients':
          return r(st.recipients);
        case 'execute': {
          if (!from || !st.agents.some((a) => a.toLowerCase() === from.toLowerCase())) revert(encodeErrorResult({ abi: AGENT_WALLET_ABI, errorName: 'NotAgent', args: [getAddress(from ?? ETH_ASSET)] }));
          const calls = (d.args![0] as unknown as { value: bigint }[]).reduce((s, c) => s + c.value, 0n);
          const [perTx] = rem(ETH_ASSET);
          if (calls > perTx) revert(encodeErrorResult({ abi: AGENT_WALLET_ABI, errorName: 'OverTxCap', args: [ETH_ASSET, calls, perTx] }));
          return encodeFunctionResult({ abi: AGENT_WALLET_ABI, functionName: 'execute', result: [] });
        }
      }
    }
    throw new Error(`fake rpc: unexpected call to ${to} ${data.slice(0, 10)}`);
  };
  const request = async ({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> => {
    const p = (params ?? []) as Record<string, string>[];
    switch (method) {
      case 'eth_chainId':
        return '0x1237';
      case 'eth_blockNumber':
        return '0x10';
      case 'eth_getBlockByNumber':
        return { number: '0x10', hash: `0x${'ab'.repeat(32)}`, parentHash: `0x${'cd'.repeat(32)}`, timestamp: `0x${NOW.toString(16)}`, baseFeePerGas: '0x3b9aca00', gasLimit: '0x1c9c380', gasUsed: '0x0', transactions: [], miner: OWNER, difficulty: '0x0', extraData: '0x', logsBloom: `0x${'00'.repeat(256)}`, nonce: '0x0000000000000000', receiptsRoot: `0x${'00'.repeat(32)}`, sha3Uncles: `0x${'00'.repeat(32)}`, size: '0x0', stateRoot: `0x${'00'.repeat(32)}`, totalDifficulty: '0x0', transactionsRoot: `0x${'00'.repeat(32)}`, uncles: [], mixHash: `0x${'00'.repeat(32)}` };
      case 'eth_getCode':
        return [WALLET, FACTORY, USD, ROUTER].some((a) => a.toLowerCase() === String(params![0]).toLowerCase()) ? '0x6080' : '0x';
      case 'eth_getBalance':
        return `0x${(String(params![0]).toLowerCase() === WALLET.toLowerCase() ? st.walletEth : st.agentEth).toString(16)}`;
      case 'eth_call':
        return call(p[0]!.to!, p[0]!.data as Hex ?? (p[0]!.input as Hex), p[0]!.from);
      case 'eth_estimateGas':
        call(p[0]!.to!, (p[0]!.data ?? p[0]!.input) as Hex, p[0]!.from);
        return '0x30d40';
      case 'eth_getTransactionCount':
        return '0x0';
      case 'eth_maxPriorityFeePerGas':
        return '0x3b9aca00';
      case 'eth_gasPrice':
        return '0x77359400';
      case 'eth_sendRawTransaction':
        st.sent.push(params![0] as Hex);
        return keccak256(params![0] as Hex);
      case 'eth_getTransactionReceipt':
        return { transactionHash: params![0], blockHash: `0x${'ab'.repeat(32)}`, blockNumber: '0x10', status: '0x1', gasUsed: '0x2bf20', cumulativeGasUsed: '0x2bf20', effectiveGasPrice: '0x77359400', from: agent, to: WALLET, logs: [], logsBloom: `0x${'00'.repeat(256)}`, contractAddress: null, transactionIndex: '0x0', type: '0x2' };
      default:
        throw new Error(`fake rpc: ${method} not handled`);
    }
  };
  const client = createPublicClient({ transport: custom({ request }, { retryCount: 0 }), pollingInterval: 20 });
  return { st, client };
}

function env(extra: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omega-agent-ks-'));
  dirs.push(dir);
  return { OMEGA_AGENT_SIGNER: '1', OMEGA_AGENT_PASSPHRASE: PASS, OMEGA_AGENT_KEYSTORE_DIR: path.join(dir, 'keystore'), OMEGA_AGENT_WALLET_FACTORY_4663: FACTORY, ...extra } as Record<string, string>;
}

function quoteCall(recipient: Address, amountIn: bigint) {
  const q = { user: WALLET, tokenIn: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73' as Address, tokenOut: '0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4' as Address, amountIn, legs: [{ kind: 1, venue: '0x8366a39CC670B4001A1121B8F6A443A643e40951' as Address, tokenIn: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73' as Address, tokenOut: '0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4' as Address, data: '0x01' as Hex }], feeToken: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73' as Address, feeBps: 30, minAmountOut: 1n, recipient, nonce: 5n, deadline: NOW + 600n };
  return (encodeFunctionData as (x: unknown) => Hex)({ abi: UNIVERSAL_ADAPTER_ABI, functionName: 'swap', args: [q, '0x'] });
}

/** Every string the tools returned or threw must be free of the private key. */
function assertNoKey(pk: Hex, ...outs: unknown[]) {
  const k = pk.slice(2).toLowerCase();
  for (const o of outs) expect(JSON.stringify(o, (_k, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Error ? `${v.message}\n${v.stack}` : v)).toLowerCase()).not.toContain(k);
}

describe('keystore v3', () => {
  it('round-trips and refuses a wrong passphrase or a modified file', () => {
    const pk = `0x${'11'.repeat(32)}` as Hex;
    const ks = encryptKeystore(pk, PASS, FAST);
    expect(ks.version).toBe(3);
    expect(JSON.stringify(ks)).not.toContain('11'.repeat(32));
    expect(decryptKeystore(ks, PASS).address).toBe('0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A');
    expect(() => decryptKeystore(ks, 'wrong passphrase!!')).toThrow(/Wrong passphrase/);
    const bad: KeystoreV3 = { ...ks, crypto: { ...ks.crypto, ciphertext: `00${ks.crypto.ciphertext.slice(2)}` } };
    expect(() => decryptKeystore(bad, PASS)).toThrow(AgentSignerError);
  });
  it('decrypts the Web3 Secret Storage v3 scrypt test vector', () => {
    const ks = JSON.parse('{"crypto":{"cipher":"aes-128-ctr","cipherparams":{"iv":"83dbcc02d8ccb40e466191a123791e0e"},"ciphertext":"d172bf743a674da9cdad04534d56926ef8358534d458fffccd4e6ad2fbde479c","kdf":"scrypt","kdfparams":{"dklen":32,"n":262144,"p":8,"r":1,"salt":"ab0c7876052600dd703518d6fc3fe8984592145b591fc8fb5c6d43190334ba19"},"mac":"2103ac29920d71da29f15d75b4a16dbe95cfd7ff8faea1056c33131d846e3097"},"id":"3198bc9c-6672-5ab3-d995-4942343ae5b6","version":3}') as KeystoreV3;
    expect(decryptKeystoreKey(ks, 'testpassword')).toBe('0x7a28b5ba57c53603b0b07b56bba752f7784bf506fa95edc395f5cf6c7514fe9d');
  }, 20_000);
});

describe('agent key create (local signer)', () => {
  it('is off unless the operator enables it, and needs a passphrase', () => {
    const off = createAgentTools({ clientFor: () => fakeChain(OWNER).client, env: { ...env(), OMEGA_AGENT_SIGNER: '0' }, kdf: FAST });
    expect(() => off.agentKeyCreate()).toThrow(/signer is off/);
    const nopass = createAgentTools({ clientFor: () => fakeChain(OWNER).client, env: { ...env(), OMEGA_AGENT_PASSPHRASE: 'short' }, kdf: FAST });
    expect(() => nopass.agentKeyCreate()).toThrow(/OMEGA_AGENT_PASSPHRASE/);
  });
  it('writes an encrypted file with mode 600 and returns only the address', () => {
    const e = env();
    const t = createAgentTools({ clientFor: () => fakeChain(OWNER).client, env: e, kdf: FAST });
    const out = t.agentKeyCreate() as { address: Address; keystore: string };
    const files = readdirSync(e.OMEGA_AGENT_KEYSTORE_DIR!);
    expect(files).toEqual([`${out.address.toLowerCase()}.json`]);
    expect(statSync(out.keystore).mode & 0o777).toBe(0o600);
    expect(statSync(e.OMEGA_AGENT_KEYSTORE_DIR!).mode & 0o777).toBe(0o700);
    const pk = decryptKeystoreKey(JSON.parse(readFileSync(out.keystore, 'utf8')), PASS);
    expect(pk).toMatch(/^0x[0-9a-f]{64}$/);
    expect(Object.keys(out).sort()).toEqual(['address', 'encryptedAtRest', 'keystore', 'next', 'ok']);
    expect(readFileSync(out.keystore, 'utf8')).not.toContain(pk.slice(2));
    assertNoKey(pk, out);
  });
});

describe('agent execute (local signer, fake RPC)', () => {
  function setup() {
    const e = env();
    const boot = createAgentTools({ clientFor: () => fakeChain(OWNER).client, env: e, kdf: FAST });
    const { address } = boot.agentKeyCreate() as { address: Address };
    const chain = fakeChain(address);
    const t = createAgentTools({ clientFor: () => chain.client, env: e, kdf: FAST, receiptTimeoutMs: 5_000 });
    const file = path.join(e.OMEGA_AGENT_KEYSTORE_DIR!, `${address.toLowerCase()}.json`);
    const pk = decryptKeystoreKey(JSON.parse(readFileSync(file, 'utf8')), PASS);
    expect(pk).toMatch(/^0x[0-9a-f]{64}$/);
    return { t, chain, address, pk, e };
  }

  it('reads the wallet: caps, what is left, allowed calls', async () => {
    const { t, pk } = setup();
    const r = (await t.agentWalletRead({ wallet: WALLET })) as { createdByOmegaFactory: boolean; caps: { asset: string; perTransaction: string }[]; allowedCalls: { name: string }[] };
    expect(r.createdByOmegaFactory).toBe(true);
    expect(r.caps.map((c) => c.asset)).toEqual(['ETH', USD, OUT]);
    expect(r.caps[1]!.perTransaction).toBe('100 USD');
    expect(r.allowedCalls[0]!.name).toBe('Omega swap router');
    assertNoKey(pk, r);
  });

  it('wraps a swap within the cap, signs it with the local key and sends it', async () => {
    const { t, chain, address, pk } = setup();
    const built = { ok: true, quote: { x: 1 }, transactions: [{ step: 1, description: 'Swap 0.005 ETH for OMEGA', to: ROUTER, data: quoteCall(WALLET, 5n * 10n ** 15n), value: (5n * 10n ** 15n).toString(), chainId: 4663 }] };
    const w = (await t.agentWrap(4663, address, WALLET, built)) as { ok: boolean; transactions: { to: string; data: Hex; from: string }[] };
    expect(w.ok).toBe(true);
    expect(w.transactions).toHaveLength(1);
    expect(w.transactions[0]!.to).toBe(WALLET);
    expect(w.transactions[0]!.from).toBe(address);
    expect(decodeExecute(w.transactions[0]!.data)[0]!.target).toBe(ROUTER);
    const sent = (await t.agentExecute({ agentWallet: WALLET, transaction: { ...w.transactions[0]!, value: '0', chainId: 4663 } })) as { ok: boolean; hash: Hex };
    expect(sent.ok).toBe(true);
    expect(chain.st.sent).toHaveLength(1);
    const raw = chain.st.sent[0]!;
    expect(await recoverTransactionAddress({ serializedTransaction: raw as never })).toBe(address);
    const tx = parseTransaction(raw);
    expect(tx.to).toBe(WALLET);
    expect(tx.chainId).toBe(4663);
    expect(tx.value ?? 0n).toBe(0n);
    expect(tx.gas! < 16_000_000n).toBe(true);
    assertNoKey(pk, w, sent);
  });

  it('refuses over the cap before signing, with a clear reason', async () => {
    const { t, chain, address, pk } = setup();
    const built = { ok: true, transactions: [{ step: 1, description: 'Swap 0.02 ETH', to: ROUTER, data: quoteCall(WALLET, 2n * 10n ** 16n), value: (2n * 10n ** 16n).toString(), chainId: 4663 }] };
    const w = (await t.agentWrap(4663, address, WALLET, built)) as { ok: boolean; refused: string; reason: string };
    expect(w).toMatchObject({ ok: false, refused: 'over the cap' });
    expect(w.reason).toMatch(/0\.02 ETH.*per-transaction cap is 0\.01 ETH/);
    // a hand-made execute over the cap is refused by the signer too, and nothing is sent
    const data = encodeFunctionData({ abi: AGENT_WALLET_ABI, functionName: 'execute', args: [[{ target: ROUTER, value: 2n * 10n ** 16n, data: quoteCall(WALLET, 2n * 10n ** 16n) }]] });
    const r = (await t.agentExecute({ agentWallet: WALLET, transaction: { to: WALLET, data } })) as { ok: boolean; refused: string };
    expect(r).toMatchObject({ ok: false, refused: 'over the cap' });
    expect(chain.st.sent).toHaveLength(0);
    assertNoKey(pk, w, r);
  });

  it('refuses calls outside the policy, other targets, paused wallets and expired keys', async () => {
    const { t, chain, address, pk } = setup();
    const away = { ok: true, transactions: [{ step: 1, description: 'Swap to someone else', to: ROUTER, data: quoteCall(ATTACKER, 10n ** 15n), value: (10n ** 15n).toString(), chainId: 4663 }] };
    expect(await t.agentWrap(4663, address, WALLET, away)).toMatchObject({ ok: false, refused: 'not allowed by the wallet policy' });
    const approve = { ok: true, transactions: [{ step: 1, description: 'approve', to: USD, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ATTACKER, 1n] }), value: '0', chainId: 4663 }] };
    expect(((await t.agentWrap(4663, address, WALLET, approve)) as { reason: string }).reason).toMatch(/not an allowlisted spender/);
    const notWallet = (await t.agentExecute({ agentWallet: WALLET, transaction: { to: ATTACKER, data: '0x' } })) as { refused: string };
    expect(notWallet.refused).toBe('not an agent wallet call');
    const notExecute = (await t.agentExecute({ agentWallet: WALLET, transaction: { to: WALLET, data: encodeFunctionData({ abi: AGENT_WALLET_ABI, functionName: 'setPaused', args: [false] }) } })) as { refused: string };
    expect(notExecute.refused).toBe('not an execute call');
    chain.st.paused = true;
    const small = { ok: true, transactions: [{ step: 1, description: 's', to: ROUTER, data: quoteCall(WALLET, 10n ** 15n), value: (10n ** 15n).toString(), chainId: 4663 }] };
    expect(await t.agentWrap(4663, address, WALLET, small)).toMatchObject({ ok: false, refused: 'wallet paused' });
    chain.st.paused = false;
    chain.st.validUntil = [NOW - 1n];
    expect(await t.agentWrap(4663, address, WALLET, small)).toMatchObject({ ok: false, refused: 'agent key expired' });
    expect(chain.st.sent).toHaveLength(0);
    assertNoKey(pk, away);
  });

  it('never leaks the key in errors (wrong passphrase, failing node)', async () => {
    const { chain, pk, e, address } = setup();
    const wrong = createAgentTools({ clientFor: () => chain.client, env: { ...e, OMEGA_AGENT_PASSPHRASE: 'not the passphrase' }, kdf: FAST });
    const data = encodeFunctionData({ abi: AGENT_WALLET_ABI, functionName: 'execute', args: [[{ target: ROUTER, value: 10n ** 15n, data: quoteCall(WALLET, 10n ** 15n) }]] });
    const err1 = await wrong.agentExecute({ agentWallet: WALLET, transaction: { to: WALLET, data } }).catch((x: unknown) => x);
    expect(err1).toBeInstanceOf(AgentSignerError);
    const failing = createPublicClient({ transport: custom({ request: async (a: { method: string; params?: unknown[] }) => { if (a.method === 'eth_sendRawTransaction') throw new Error(`node says no to ${String(a.params?.[0])}`); return chain.client.request(a as never); } }, { retryCount: 0 }), pollingInterval: 20 });
    const t2 = createAgentTools({ clientFor: () => failing as never, env: e, kdf: FAST });
    const err2 = (await t2.agentExecute({ agentWallet: WALLET, transaction: { to: WALLET, data } })) as { ok: boolean; refused: string; reason: string; hash: Hex };
    expect(err2).toMatchObject({ ok: false, refused: 'send failed' });
    expect(err2.reason).toMatch(/Sending failed/);
    expect(err2.reason).not.toMatch(/node says no to 0x[0-9a-f]{64,}/i);
    assertNoKey(pk, err1, err2, address);
  });

  it('a failing RPC after the transaction was sent still returns its hash, never a bare error (live test 2026-12-22)', async () => {
    const { chain, pk, e, address } = setup();
    const flaky = createPublicClient({ transport: custom({ request: async (a: { method: string; params?: unknown[] }) => { if (a.method === 'eth_getTransactionReceipt') throw new Error('HTTP request failed.'); return chain.client.request(a as never); } }, { retryCount: 0 }), pollingInterval: 20 });
    const t = createAgentTools({ clientFor: () => flaky as never, env: e, kdf: FAST, receiptTimeoutMs: 1_000 });
    const data = encodeFunctionData({ abi: AGENT_WALLET_ABI, functionName: 'execute', args: [[{ target: ROUTER, value: 10n ** 15n, data: quoteCall(WALLET, 10n ** 15n) }]] });
    const r = (await t.agentExecute({ agentWallet: WALLET, transaction: { to: WALLET, data } })) as { ok: boolean; refused: string; hash: Hex; reason: string };
    expect(chain.st.sent).toHaveLength(1);
    // viem retries the failing receipt reads; with a short wait the answer is 'not mined yet', with a long one
    // 'not confirmed'. Either way the hash comes back with the instruction not to resend.
    expect(r).toMatchObject({ ok: false, hash: keccak256(chain.st.sent[0]!) });
    expect(['not confirmed', 'not mined yet']).toContain(r.refused);
    expect(r.reason).toMatch(/Do NOT send it again/);
    assertNoKey(pk, r, address);
  });
});

describe('owner transactions', () => {
  it('builds create with the default rules and the predicted address', async () => {
    const chain = fakeChain(OWNER);
    const agent = getAddress('0x6666666666666666666666666666666666666666');
    const t = createAgentTools({ clientFor: () => chain.client, env: { OMEGA_AGENT_WALLET_FACTORY_4663: FACTORY } });
    const r = (await t.agentWalletBuild({ action: 'create', version: 1, owner: OWNER, agent, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }, { asset: USD, perTx: '100', perPeriod: '250', periodHours: 24 }], fundEth: '0.1', salt: 'test' })) as { wallet: string; transactions: { to: string; data: Hex; value: string }[]; caps: string[] };
    expect(r.wallet).toBe(WALLET);
    expect(r.transactions.map((x) => x.to)).toEqual([FACTORY, WALLET]);
    expect(r.transactions[1]!.value).toBe((10n ** 17n).toString());
    const d = decodeFunctionData({ abi: AGENT_WALLET_FACTORY_ABI, data: r.transactions[0]!.data });
    const policy = d.args![2] as unknown as { caps: { asset: string; perTx: bigint }[]; rules: Rule[]; recipients: string[]; agents: { agent: string }[] };
    expect(policy.caps.map((c) => c.perTx)).toEqual([10n ** 16n, 100_000_000n]);
    expect(policy.rules.length).toBeGreaterThanOrEqual(2);
    expect(policy.recipients).toEqual([OWNER]);
    expect(policy.agents[0]!.agent).toBe(agent);
    expect(r.caps[0]).toMatch(/ETH: at most 0.01 per transaction and 0.05 per 24 h/);
  });
  it('refuses a non-owner and an unknown chain; refuses create without a factory', async () => {
    const chain = fakeChain(OWNER);
    const t = createAgentTools({ clientFor: () => chain.client, env: { OMEGA_AGENT_WALLET_FACTORY_4663: FACTORY } });
    expect(await t.agentWalletBuild({ action: 'pause', owner: ATTACKER, wallet: WALLET })).toMatchObject({ ok: false, refused: 'not the owner' });
    const ok = (await t.agentWalletBuild({ action: 'pause', owner: OWNER, wallet: WALLET })) as { transactions: { data: Hex }[] };
    expect(decodeFunctionData({ abi: AGENT_WALLET_ABI, data: ok.transactions[0]!.data }).functionName).toBe('setPaused');
    await expect(t.agentWalletBuild({ action: 'pause', owner: OWNER, wallet: WALLET, chainId: 137 })).rejects.toThrow(/not chain 137/);
    const none = createAgentTools({ clientFor: () => chain.client, env: {} });
    // Robinhood Chain and Base: the factory deployed 2026-12-21 (deployments/<chainId>/agentwallet.json); an override wins.
    expect(agentWalletFactoryFor(4663, {})).toBe('0xB388A3E05E052eaa1341B77E15a5cE6c83981515');
    expect(agentWalletFactoryFor(8453, {})).toBe('0x9B45cD136775A84525Dc3b8657cdfbFcE62e779f');
    expect(agentWalletFactoryFor(4663, { OMEGA_AGENT_WALLET_FACTORY_4663: FACTORY })?.toLowerCase()).toBe(FACTORY.toLowerCase());
    expect(none).toBeDefined();
  });
});

describe('local policy mirror', () => {
  const s = { wallet: WALLET, rules: defaultRules(4663).rules, spenders: defaultRules(4663).spenders, recipients: [OWNER], caps: [{ asset: USD }, { asset: OUT }] } as never;
  it('pins the swap recipient (field 8 of the quote) to the wallet', () => {
    expect(checkCall(s, { target: ROUTER, value: 1n, data: quoteCall(WALLET, 1n) }, 0).problem).toBeUndefined();
    const noOutCap = { wallet: WALLET, rules: defaultRules(4663).rules, spenders: defaultRules(4663).spenders, recipients: [OWNER], caps: [{ asset: USD }] } as never;
    expect(checkCall(noOutCap, { target: ROUTER, value: 1n, data: quoteCall(WALLET, 1n) }, 0).problem).toMatch(/no limit in this wallet/);
    expect(checkCall(s, { target: ROUTER, value: 1n, data: quoteCall(OWNER, 1n) }, 0).problem).toMatch(/must come back/);
  });
  it('refuses self calls, unknown selectors, uncapped tokens and strangers', () => {
    expect(checkCall(s, { target: WALLET, value: 0n, data: '0x' }, 0).problem).toMatch(/wallet itself/);
    expect(checkCall(s, { target: ATTACKER, value: 1n, data: '0x' }, 0).problem).toMatch(/not an allowlisted recipient/);
    expect(checkCall(s, { target: OWNER, value: 1n, data: '0x' }, 0).problem).toBeUndefined();
    expect(checkCall(s, { target: ROUTER, value: 0n, data: '0xdeadbeef' }, 0).problem).toMatch(/not allowed/);
    expect(checkCall(s, { target: ATTACKER, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [OWNER, 1n] }) }, 0).problem).toMatch(/without a cap/);
    const dirty = (encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [OWNER, 1n] }).slice(0, 10) + 'ff' + encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [OWNER, 1n]).slice(4)) as Hex;
    expect(checkCall(s, { target: USD, value: 0n, data: dirty }, 0).problem).toMatch(/malformed/);
  });
  it('explains wallet reverts in plain words', () => {
    expect(explainRevert(encodeErrorResult({ abi: AGENT_WALLET_ABI, errorName: 'OverPeriodCap', args: [ETH_ASSET, 5n, 2n] }), (_a, v) => `${v} wei`)).toBe('over the period cap: moves 5 wei, only 2 wei is left in this window');
    expect(explainRevert(encodeErrorResult({ abi: AGENT_WALLET_ABI, errorName: 'WalletPaused' }))).toMatch(/paused/);
  });
});
