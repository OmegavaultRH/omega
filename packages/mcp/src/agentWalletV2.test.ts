/** MCP tools on a v2 agent wallet (fake RPC): create with the v2 factory, read the rolling window, requests, approve / reject, notes. */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicClient, custom, decodeFunctionData, encodeAbiParameters, encodeErrorResult, encodeEventTopics, encodeFunctionData, encodeFunctionResult, getAddress, keccak256, parseTransaction, toHex, type Address, type Hex } from 'viem';
import { AGENT_WALLET_ABI, AGENT_WALLET_FACTORY_ABI, AGENT_WALLET_V2_ABI, AGENT_WALLET_V2_ERRORS_ABI, agentWalletV2DefaultRules } from '@omega/chain';
import { agentWalletFactoryV2For, ETH_ASSET } from './agentWallet.ts';
import { createAgentTools } from './agentTools.ts';
import { createAgentKey } from './agentSigner.ts';
import { readProposalLog } from './agentProposalLog.ts';

const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const AGENT = getAddress('0x2222222222222222222222222222222222222222');
const WALLET = getAddress('0x3333333333333333333333333333333333333333');
const F1 = getAddress('0x4444444444444444444444444444444444444444');
const F2 = getAddress('0x6666666666666666666666666666666666666666');
// The live v2 factories (contracts/deployments/<chainId>/agentwalletv2.json, deployed 2026-12-22).
const LIVE_V2_4663 = getAddress('0x396d40bFE294d2be2002d31DC8C7bC285E4480E6');
const LIVE_V2_8453 = getAddress('0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14');
const NOW = 1_800_000_000n;
const H1 = `0x${'01'.repeat(32)}` as Hex;
const H2 = `0x${'02'.repeat(32)}` as Hex;
const ABI = [...AGENT_WALLET_V2_ABI, ...AGENT_WALLET_ABI.filter((x) => x.type === 'function' && !['cap', 'rules', 'execute', 'setRule'].includes(x.name))];

function fakeV2() {
  const st = { status: new Map<string, number>([[H1, 1]]), ids: new Map<string, bigint>([[H1, 1n], [H2, 2n]]), inWindow: 2n * 10n ** 16n, proposeOk: true, agent: AGENT as Address, sent: [] as { fn: string; args: readonly unknown[] }[], receipts: new Map<string, unknown>(), logs: true, count: 1n };
  const proposedCalls = [{ target: OWNER, value: 10n ** 17n, data: '0x' as Hex }];
  const rules = agentWalletV2DefaultRules(4663).rules;
  const revert = (data: Hex) => {
    throw Object.assign(new Error('execution reverted'), { code: 3, data });
  };
  const call = (to: string, data: Hex, from?: string): Hex => {
    if (getAddress(to) === F1 && data.startsWith('0xd5d03d52')) return encodeFunctionResult({ abi: AGENT_WALLET_FACTORY_ABI, functionName: 'predictWallet', result: WALLET });
    if (getAddress(to) === F2 || getAddress(to) === F1 || getAddress(to) === LIVE_V2_4663) {
      const d = decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data });
      if (d.functionName === 'isWallet') return encodeFunctionResult({ abi: AGENT_WALLET_V2_ABI, functionName: 'isWallet', result: (getAddress(to) === F2 || getAddress(to) === LIVE_V2_4663) && getAddress(d.args![0] as string) === WALLET });
      if (d.functionName === 'predictWallet') return encodeFunctionResult({ abi: AGENT_WALLET_V2_ABI, functionName: 'predictWallet', result: WALLET });
    }
    if (getAddress(to) === WALLET) {
      const d = decodeFunctionData({ abi: ABI, data });
      const r = (result: unknown) => encodeFunctionResult({ abi: ABI, functionName: d.functionName as never, result: result as never });
      switch (d.functionName) {
        case 'proposalCount':
          return r(st.count);
        case 'owner':
          return r(OWNER);
        case 'pendingOwner':
          return r('0x0000000000000000000000000000000000000000');
        case 'paused':
          return r(false);
        case 'policyNonce':
          return r(3n);
        case 'agents':
          return r([[st.agent], [NOW + 86_400n]]);
        case 'cappedAssets':
          return r([]);
        case 'cap':
          return r([10n ** 16n, 5n * 10n ** 16n, 86_400]);
        case 'remaining':
          return r([10n ** 16n < st.inWindow ? 10n ** 16n : st.inWindow, st.inWindow, NOW + 3600n]);
        case 'rules':
          return r(rules);
        case 'spenders':
          return r([]);
        case 'recipients':
          return r([OWNER]);
        case 'proposals': {
          const s = st.status.get(String(d.args![0]).toLowerCase()) ?? 0;
          const h = String(d.args![0]).toLowerCase();
          return r([s ? (h === H2 ? st.agent : AGENT) : '0x0000000000000000000000000000000000000000', NOW + 600n, s, s ? (st.ids.get(h) ?? 0n) : 0n]);
        }
        case 'propose':
          if (!st.proposeOk) revert(encodeErrorResult({ abi: AGENT_WALLET_V2_ERRORS_ABI, errorName: 'NoteNotAllowed', args: [0n, 5n] }));
          return r(H1);
        case 'approveProposal':
        case 'rejectProposal':
          if (from?.toLowerCase() !== OWNER.toLowerCase()) revert(encodeErrorResult({ abi: AGENT_WALLET_ABI, errorName: 'NotOwner' }));
          return '0x';
        case 'setNotes':
          return '0x';
        case 'cancelProposal':
          if (from?.toLowerCase() !== st.agent.toLowerCase()) revert(encodeErrorResult({ abi: AGENT_WALLET_ABI, errorName: 'NotAgent', args: [from as Address] }));
          return '0x';
      }
    }
    throw new Error(`fake rpc: unexpected call to ${to} ${data.slice(0, 10)}`);
  };
  const ev = AGENT_WALLET_V2_ABI.find((x) => x.type === 'event' && x.name === 'Proposed')!;
  const request = async ({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> => {
    const p = (params ?? []) as Record<string, string>[];
    switch (method) {
      case 'eth_chainId':
        return '0x1237';
      case 'eth_blockNumber':
        return '0x200000';
      case 'eth_getBlockByNumber':
        return { number: String(params![0]) === 'latest' ? '0x200000' : params![0], hash: `0x${'ab'.repeat(32)}`, timestamp: toHex(String(params![0]) === 'latest' || String(params![0]) === '0x200000' ? NOW : NOW - 100_000n), baseFeePerGas: '0x1', transactions: [], logsBloom: `0x${'00'.repeat(256)}` };
      case 'eth_getCode':
        return [WALLET, F1, F2].some((a) => a.toLowerCase() === String(params![0]).toLowerCase()) ? '0x6080' : '0x';
      case 'eth_getBalance':
        return toHex(10n ** 18n);
      case 'eth_getTransactionCount':
        return '0x0';
      case 'eth_maxPriorityFeePerGas':
        return '0x1';
      case 'eth_sendRawTransaction': {
        const tx = parseTransaction(params![0] as Hex);
        const d = decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data: tx.data! });
        st.sent.push({ fn: d.functionName, args: d.args ?? [] });
        const hash = keccak256(params![0] as Hex);
        const logs: unknown[] = [];
        if (d.functionName === 'propose') {
          st.status.set(H2, 1);
          st.count = 2n;
          logs.push({ address: WALLET, topics: encodeEventTopics({ abi: [ev], eventName: 'Proposed', args: { hash: H2, agent: st.agent } } as never), data: encodeAbiParameters([{ type: 'uint64' }, { type: 'uint64' }, { type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }] }], [2n, d.args![1] as bigint, d.args![0] as never]), blockNumber: '0x200001', transactionHash: hash, logIndex: '0x0', blockHash: `0x${'ef'.repeat(32)}`, transactionIndex: '0x0', removed: false });
        }
        if (d.functionName === 'cancelProposal') st.status.set(String(d.args![0]).toLowerCase(), 4);
        st.receipts.set(hash, { transactionHash: hash, blockHash: `0x${'ef'.repeat(32)}`, blockNumber: '0x200001', transactionIndex: '0x0', from: st.agent, to: WALLET, cumulativeGasUsed: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x1', contractAddress: null, logs, logsBloom: `0x${'00'.repeat(256)}`, status: '0x1', type: '0x2' });
        return hash;
      }
      case 'eth_getTransactionReceipt':
        return st.receipts.get(String(params![0]).toLowerCase()) ?? null;
      case 'eth_getLogs':
        if (!st.logs) throw Object.assign(new Error('request limit reached'), { code: -32011 });
        return [
          {
            address: WALLET,
            topics: encodeEventTopics({ abi: [ev], eventName: 'Proposed', args: { hash: H1, agent: AGENT } } as never),
            data: encodeAbiParameters([{ type: 'uint64' }, { type: 'uint64' }, { type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }] }], [1n, NOW + 600n, proposedCalls]),
            blockNumber: '0x1ffff0',
            transactionHash: `0x${'cd'.repeat(32)}`,
            logIndex: '0x0',
            blockHash: `0x${'ef'.repeat(32)}`,
            transactionIndex: '0x0',
            removed: false,
          },
        ];
      case 'eth_call':
        return call(p[0]!.to!, (p[0]!.data ?? p[0]!.input) as Hex, p[0]!.from);
      case 'eth_estimateGas':
        call(p[0]!.to!, (p[0]!.data ?? p[0]!.input) as Hex, p[0]!.from);
        return '0x30d40';
      default:
        throw new Error(`fake rpc: ${method} not handled`);
    }
  };
  return { st, client: createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }) };
}

const tools = (chain = fakeV2(), extra: Record<string, string> = {}) => createAgentTools({ clientFor: () => chain.client, env: { OMEGA_AGENT_WALLET_FACTORY_4663: F1, OMEGA_AGENT_WALLET_FACTORY_V2_4663: F2, ...extra } });

describe('the v2 factory', () => {
  it('comes from the environment override, else the deployments file (not deployed: undefined)', () => {
    expect(agentWalletFactoryV2For(4663, { OMEGA_AGENT_WALLET_FACTORY_V2_4663: F2 })).toBe(F2);
    expect(agentWalletFactoryV2For(4663, {})).toBe(LIVE_V2_4663);
    expect(agentWalletFactoryV2For(8453, {})).toBe(LIVE_V2_8453);
    expect(agentWalletFactoryV2For(8453, { OMEGA_AGENT_WALLET_FACTORY_V2_8453: F2 })).toBe(F2);
    // Arbitrum One: v2 at Base's address (2026-12-22); OP Mainnet: not deployed.
    expect(agentWalletFactoryV2For(42161, {})).toBe('0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14');
    expect(agentWalletFactoryV2For(42161, { OMEGA_AGENT_WALLET_FACTORY_V2_42161: F2 })).toBe(F2);
    expect(agentWalletFactoryV2For(10, {})).toBeUndefined();
    expect(agentWalletFactoryV2For(10, { OMEGA_AGENT_WALLET_FACTORY_V2_10: F2 })).toBe(F2);
  });
});

describe('MCP on a v2 agent wallet (fake RPC)', () => {
  it('create: a v2 wallet where the v2 factory exists, v1 when forced or when it does not', async () => {
    const r = (await tools().agentWalletBuild({ action: 'create', owner: OWNER, agent: AGENT, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }] })) as { version: number; factory: string; transactions: { to: string; data: string }[]; allowedCalls: { checks: string[] }[] };
    expect(r.version).toBe(2);
    expect(r.factory).toBe(F2);
    expect(r.transactions[0]!.to).toBe(F2);
    expect(r.transactions[0]!.data.slice(0, 10)).toBe('0xf81f10c5');
    expect(r.allowedCalls.some((c) => c.checks.includes('a privacy note the owner registered'))).toBe(true);
    const v1 = (await tools().agentWalletBuild({ action: 'create', owner: OWNER, agent: AGENT, version: 1, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }] })) as { version: number; transactions: { to: string }[] };
    expect(v1.version).toBe(1);
    expect(v1.transactions[0]!.to).toBe(F1);
    // No v2 override on Robinhood Chain: the live v2 factory from the deployments file.
    const live = createAgentTools({ clientFor: () => fakeV2().client, env: { OMEGA_AGENT_WALLET_FACTORY_4663: F1 } });
    const lv = (await live.agentWalletBuild({ action: 'create', owner: OWNER, agent: AGENT, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }] })) as { version: number; factory: string; transactions: { to: string }[] };
    expect([lv.version, lv.factory, lv.transactions[0]!.to]).toEqual([2, LIVE_V2_4663, LIVE_V2_4663]);
    // A chain with a v1 factory and no v2 factory (OP Mainnet, v1 by override): v1, and v2 on request is refused.
    const noV2 = createAgentTools({ clientFor: () => fakeV2().client, env: { OMEGA_AGENT_WALLET_FACTORY_10: F1 } });
    expect(((await noV2.agentWalletBuild({ action: 'create', chainId: 10, owner: OWNER, agent: AGENT, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }] })) as { version: number }).version).toBe(1);
    await expect(noV2.agentWalletBuild({ action: 'create', chainId: 10, owner: OWNER, agent: AGENT, version: 2, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }] })).rejects.toThrow(/v2 is not deployed/);
  });

  it('read: version 2, rolling window, what is counted and when more frees up, rules with several checks', async () => {
    const r = (await tools().agentWalletRead({ wallet: WALLET })) as { version: number; createdByOmegaFactory: boolean; limits: string; caps: { countedInWindow: string; moreFreesUpAt: string }[]; allowedCalls: { checks?: string[] }[] };
    expect(r.version).toBe(2);
    expect(r.createdByOmegaFactory).toBe(true);
    expect(r.limits).toMatch(/rolling/);
    expect(r.caps[0]!.countedInWindow).toBe('0.03 ETH');
    expect(r.caps[0]!.moreFreesUpAt).toBe(new Date(Number(NOW + 3600n) * 1000).toISOString());
    expect(r.allowedCalls.some((c) => (c.checks?.length ?? 0) >= 3)).toBe(true);
  });

  it('proposals: the open request with its calls in words and what leaves', async () => {
    const r = (await tools().agentWalletProposals({ wallet: WALLET })) as { ok: boolean; proposals: { hash: string; status: string; calls: { inWords: string }[]; expectedOutflow: string[] }[] };
    expect(r.ok).toBe(true);
    expect(r.proposals).toHaveLength(1);
    expect(r.proposals[0]).toMatchObject({ hash: H1, status: 'pending', expectedOutflow: ['0.1 ETH'] });
    expect(r.proposals[0]!.calls[0]!.inWords).toBe(`Send 0.1 ETH to ${OWNER}`);
    const chain = fakeV2();
    chain.st.status.set(H1, 3);
    expect(((await tools(chain).agentWalletProposals({ wallet: WALLET })) as { proposals: unknown[] }).proposals).toHaveLength(0);
    expect(((await tools(chain).agentWalletProposals({ wallet: WALLET, includeClosed: true })) as { proposals: { status: string }[] }).proposals[0]!.status).toBe('rejected');
  });

  it('approve / reject: unsigned, for the owner only, only while pending, simulated from the owner', async () => {
    const a = (await tools().agentProposalBuild({ action: 'approve', owner: OWNER, wallet: WALLET, hash: H1 })) as { ok: boolean; transactions: { to: string; data: Hex }[]; calls: string[] };
    expect(a.ok).toBe(true);
    expect(a.transactions[0]!.to).toBe(WALLET);
    expect(decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data: a.transactions[0]!.data }).args).toEqual([H1, [{ target: OWNER, value: 10n ** 17n, data: '0x' }]]);
    expect(a.calls).toEqual([`Send 0.1 ETH to ${OWNER}`]);
    const rj = (await tools().agentProposalBuild({ action: 'reject', owner: OWNER, wallet: WALLET, hash: H1 })) as { ok: boolean; transactions: { data: Hex }[] };
    expect(decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data: rj.transactions[0]!.data }).functionName).toBe('rejectProposal');
    expect(await tools().agentProposalBuild({ action: 'approve', owner: AGENT, wallet: WALLET, hash: H1 })).toMatchObject({ ok: false, refused: 'not the owner' });
    expect(await tools().agentProposalBuild({ action: 'approve', owner: OWNER, wallet: WALLET, hash: `0x${'09'.repeat(32)}` })).toMatchObject({ ok: false, refused: 'not pending' });
    await expect(tools().agentProposalBuild({ action: 'approve', owner: OWNER, wallet: WALLET, hash: '0x12' })).rejects.toThrow(/hash/);
  });

  it('setNotes: only on a v2 wallet, decimal or hex precommitments', async () => {
    const r = (await tools().agentWalletBuild({ action: 'setNotes', owner: OWNER, wallet: WALLET, notes: ['123', '0x7b0'] })) as { ok: boolean; transactions: { data: Hex }[] };
    expect(r.ok).toBe(true);
    expect(decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data: r.transactions[0]!.data }).args).toEqual([[123n, 0x7b0n], true]);
    await expect(tools().agentWalletBuild({ action: 'setNotes', owner: OWNER, wallet: WALLET, notes: ['nope'] })).rejects.toThrow(/not a number/);
  });

  it('over the cap: refused, with an unsigned propose transaction for the agent instead', async () => {
    const built = { ok: true, transactions: [{ step: 1, description: 'Send 0.1 ETH', to: OWNER, data: '0x', value: (10n ** 17n).toString(), chainId: 4663 }] };
    const r = (await tools().agentWrap(4663, AGENT, WALLET, built)) as { ok: boolean; refused: string; proposal: { possible: boolean; transaction: { to: string; data: Hex; from: string } } };
    expect(r).toMatchObject({ ok: false, refused: 'over the cap' });
    expect(r.proposal.possible).toBe(true);
    expect(r.proposal.transaction.to).toBe(WALLET);
    expect(r.proposal.transaction.from).toBe(AGENT);
    const d = decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data: r.proposal.transaction.data });
    expect(d.functionName).toBe('propose');
    expect((d.args![0] as unknown[]).length).toBe(1);
    const chain = fakeV2();
    chain.st.proposeOk = false;
    const r2 = (await tools(chain).agentWrap(4663, AGENT, WALLET, built)) as { proposal: { possible: boolean; reason: string } };
    expect(r2.proposal).toMatchObject({ possible: false });
    expect(r2.proposal.reason).toMatch(/note/);
    expect(ETH_ASSET).toBe('0x0000000000000000000000000000000000000000');
  });
});

describe('the local signer on a v2 wallet: requests above the caps', () => {
  const setup = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'omega-v2-signer-'));
    const env = { OMEGA_AGENT_SIGNER: '1', OMEGA_AGENT_PASSPHRASE: 'a long test passphrase', OMEGA_AGENT_KEYSTORE_DIR: path.join(dir, 'keystore'), OMEGA_AGENT_PROPOSALS_FILE: path.join(dir, 'proposals.json'), OMEGA_AGENT_WALLET_FACTORY_4663: F1, OMEGA_AGENT_WALLET_FACTORY_V2_4663: F2 };
    const kdf = { n: 16, r: 8, p: 1 };
    const key = createAgentKey(env, kdf);
    const chain = fakeV2();
    chain.st.agent = key.address;
    return { env, chain, key, t: createAgentTools({ clientFor: () => chain.client, env, kdf, receiptTimeoutMs: 2_000 }) };
  };
  const over = [{ target: OWNER, value: 10n ** 17n, data: '0x' as Hex }];
  const exec = (calls = over) => ({ to: WALLET, data: encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'execute', args: [calls] }), value: '0', chainId: 4663 });

  it('execute over the cap is refused and points to omega_agent_propose; propose sends it, records it, and the status reads it back without any event search', async () => {
    const { t, chain, env, key } = setup();
    const e = (await t.agentExecute({ agentWallet: WALLET, transaction: exec() })) as { ok: boolean; refused: string; next: string };
    expect(e).toMatchObject({ ok: false, refused: 'over the cap' });
    expect(e.next).toMatch(/omega_agent_propose/);
    const p = (await t.agentPropose({ agentWallet: WALLET, transaction: exec(), expiresInHours: 2 })) as { ok: boolean; txHash: Hex; request: { hash: string; id: bigint; calls: string[] } };
    expect(p.ok).toBe(true);
    expect(chain.st.sent.map((x) => x.fn)).toEqual(['propose']);
    expect(chain.st.sent[0]!.args[1]).toBe(NOW + 7200n);
    expect(p.request.hash).toBe(H2);
    expect(p.request.calls).toEqual([`Send 0.1 ETH to ${OWNER}`]);
    expect(readProposalLog(env)).toMatchObject([{ chainId: 4663, wallet: WALLET, hash: H2, txHash: p.txHash, agent: key.address }]);
    // Base's public RPC refuses event searches: the agent's own requests are still found, from their receipts.
    chain.st.logs = false;
    const s = (await t.agentProposalStatus({ wallet: WALLET, hash: H2 })) as { ok: boolean; status: string; calls: string[]; meaning: string };
    expect(s).toMatchObject({ ok: true, status: 'pending', calls: [`Send 0.1 ETH to ${OWNER}`] });
    const byTx = (await t.agentProposalStatus({ wallet: WALLET, txHash: p.txHash })) as { hash: string };
    expect(byTx.hash).toBe(H2);
    const list = (await t.agentWalletProposals({ wallet: WALLET })) as { ok: boolean; complete: boolean; proposals: { hash: string }[]; note: string };
    expect(list.ok).toBe(true);
    expect(list.complete).toBe(false);
    expect(list.proposals.map((x) => x.hash)).toEqual([H2]);
    expect(list.note).toMatch(/refused/);
    // The owner's build finds the calls from the request's transaction too.
    const a = (await t.agentProposalBuild({ action: 'approve', owner: OWNER, wallet: WALLET, hash: H2, txHash: p.txHash })) as { ok: boolean; calls: string[] };
    expect(a).toMatchObject({ ok: true, calls: [`Send 0.1 ETH to ${OWNER}`] });
    // Executed after the owner's approval: nothing left for the agent to send.
    chain.st.status.set(H2, 2);
    const done = (await t.agentProposalStatus({ wallet: WALLET, hash: H2 })) as { status: string; meaning: string };
    expect(done.status).toBe('executed');
    expect(done.meaning).toMatch(/Nothing is left to send/);
  });

  it('propose refuses what execute would refuse, a batch within the caps, and a bad expiry; the wallet is checked before anything is signed', async () => {
    const { t, chain } = setup();
    const within = [{ target: OWNER, value: 10n ** 15n, data: '0x' as Hex }];
    expect(await t.agentPropose({ agentWallet: WALLET, transaction: exec(within) })).toMatchObject({ ok: false, refused: 'within the caps' });
    const stranger = getAddress('0x9999999999999999999999999999999999999999');
    expect(await t.agentPropose({ agentWallet: WALLET, transaction: exec([{ target: stranger, value: 10n ** 17n, data: '0x' }]) })).toMatchObject({ ok: false, refused: 'not allowed by the wallet policy' });
    expect(await t.agentPropose({ agentWallet: WALLET, transaction: { ...exec(), to: OWNER } })).toMatchObject({ ok: false, refused: 'not an agent wallet call' });
    expect(await t.agentPropose({ agentWallet: WALLET, transaction: { ...exec(), value: '1' } })).toMatchObject({ ok: false, refused: 'value not allowed' });
    const tooLate = { to: WALLET, data: encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'propose', args: [over, NOW + 8n * 86_400n] }) };
    expect(await t.agentPropose({ agentWallet: WALLET, transaction: tooLate })).toMatchObject({ ok: false, refused: 'bad expiry' });
    chain.st.proposeOk = false;
    expect(await t.agentPropose({ agentWallet: WALLET, transaction: exec() })).toMatchObject({ ok: false, refused: 'simulation reverted' });
    expect(chain.st.sent).toHaveLength(0);
    const off = createAgentTools({ clientFor: () => chain.client, env: { OMEGA_AGENT_WALLET_FACTORY_V2_4663: F2 } });
    await expect(off.agentPropose({ agentWallet: WALLET, transaction: exec() })).rejects.toThrow(/signer is off/);
  });

  it('cancel: only this agent’s own open request', async () => {
    const { t, chain } = setup();
    await t.agentPropose({ agentWallet: WALLET, transaction: exec() });
    expect(await t.agentProposalCancel({ agentWallet: WALLET, hash: H1 })).toMatchObject({ ok: false, refused: 'not this agent' });
    const c = (await t.agentProposalCancel({ agentWallet: WALLET, hash: H2 })) as { ok: boolean };
    expect(c.ok).toBe(true);
    expect(chain.st.sent.map((x) => x.fn)).toEqual(['propose', 'cancelProposal']);
    expect(await t.agentProposalCancel({ agentWallet: WALLET, hash: H2 })).toMatchObject({ ok: false, refused: 'not pending' });
  });
});
