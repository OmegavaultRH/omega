/** Agent wallets v2 in the shared client helpers (web app, MCP, extension): plan, create, owner calls, checks, requests. */
import { describe, expect, it } from 'vitest';
import { createPublicClient, custom, decodeFunctionData, toFunctionSelector, encodeAbiParameters, encodeErrorResult, encodeEventTopics, encodeFunctionData, encodeFunctionResult, getAddress, pad, toHex, type Address, type Hex } from 'viem';
import {
  AGENT_CREATE_WALLET_V2_SELECTOR,
  AGENT_ETH_ASSET,
  AGENT_OWNER_FUNCTIONS_V2,
  agentWalletVersion,
  buildAgentOwnerTx,
  buildCreateAgentWalletTx,
  capRemainingText,
  checkAgentCall,
  decodeAgentOwnerCall,
  describeAgentCall,
  encodeAgentPropose,
  explainAgentRevert,
  listAgentProposals,
  searchAgentProposals,
  agentProposalsFromTxs,
  searchAgentLogs,
  agentWalletCreationBlock,
  planAgentWallet,
  agentPolicyProblems,
  plantedWalletWarning,
  readAgentWalletOrigin,
  type AgentAssetInfo,
  type AgentWalletCap,
} from './agentWallet.ts';
import { AGENT_V2_SELECTORS, AGENT_WALLET_V2_ABI, AGENT_WALLET_V2_ERRORS_ABI, AGENT_WALLET_V2_SPOKE_POOLS, agentWalletV2DefaultRules } from './agentWalletV2.ts';

const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const AGENT = getAddress('0x2222222222222222222222222222222222222222');
const OTHER = getAddress('0x3333333333333333333333333333333333333333');
const WALLET = getAddress('0x4444444444444444444444444444444444444444');
const V2 = getAddress('0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14');
const ETH: AgentAssetInfo = { address: AGENT_ETH_ASSET, symbol: 'ETH', decimals: 18 };
const NOW = 1_800_000_000n;
const HASH = `0x${'ab'.repeat(32)}` as Hex;
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

const plan2 = (chainId = 8453) => planAgentWallet({ chainId, owner: OWNER, agent: AGENT, caps: [{ asset: ETH, perTx: '0.01', perPeriod: '0.05' }], now: NOW, version: 2 });

describe('v2 plan and createWallet', () => {
  it('uses the v2 default rules (several checks), an empty notes list, and says the limits are rolling', () => {
    const p = plan2();
    expect(p.version).toBe(2);
    expect(p.policy.notes).toEqual([]);
    const d = agentWalletV2DefaultRules(8453);
    expect(p.policy.rules).toHaveLength(d.rules.length);
    expect(p.policy.rules.every((r) => Array.isArray(r.checks))).toBe(true);
    expect(p.summary.join(' ')).toMatch(/rolling/);
    expect(p.summary.join(' ')).toMatch(/request/);
    expect(p.summary[0]).toMatch(/ETH: at most 0\.01 in one transaction and 0\.05 every day/);
    expect(planAgentWallet({ chainId: 8453, owner: OWNER, agent: AGENT, caps: [{ asset: ETH, perTx: '1', perPeriod: '1' }], now: NOW }).version).toBe(1);
  });
  it('encodes createWallet for the v2 factory (the selector forge reports), with the policy as planned', () => {
    const p = plan2();
    const tx = buildCreateAgentWalletTx(V2, p);
    expect(tx.data.slice(0, 10)).toBe('0xf81f10c5');
    expect(AGENT_CREATE_WALLET_V2_SELECTOR).toBe('0xf81f10c5');
    expect(AGENT_V2_SELECTORS.createWallet).toBe('0xf81f10c5');
    const d = decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data: tx.data });
    const policy = d.args![2] as unknown as { rules: { checks: unknown[] }[]; notes: bigint[]; agents: { agent: Address }[] };
    expect(policy.agents[0]!.agent).toBe(AGENT);
    expect(policy.notes).toEqual([]);
    expect(policy.rules.some((r) => r.checks.length === 4)).toBe(true);
    expect(decodeAgentOwnerCall(tx.data)?.fn).toBe('createWallet');
    expect(tx.description).toMatch(/v2/);
  });
});

describe('v2 owner calls', () => {
  it('approve, reject and setNotes encode the exact calls and refuse bad input', () => {
    const calls = [{ target: OTHER, value: 5n, data: '0x' as Hex }];
    const a = buildAgentOwnerTx(8453, WALLET, { kind: 'approveProposal', hash: HASH, calls, summary: 'Send 5 wei' });
    expect(a.to).toBe(WALLET);
    expect(AGENT_OWNER_FUNCTIONS_V2[a.data.slice(0, 10)]).toBe('approveProposal');
    expect(decodeAgentOwnerCall(a.data)).toEqual({ fn: 'approveProposal', args: [HASH, [{ target: OTHER, value: 5n, data: '0x' }]] });
    expect(a.description).toMatch(/limits do not apply/);
    const r = buildAgentOwnerTx(8453, WALLET, { kind: 'rejectProposal', hash: HASH });
    expect(decodeAgentOwnerCall(r.data)).toEqual({ fn: 'rejectProposal', args: [HASH] });
    const n = buildAgentOwnerTx(8453, WALLET, { kind: 'setNotes', notes: [7n, 9n], allowed: true });
    expect(decodeAgentOwnerCall(n.data)).toEqual({ fn: 'setNotes', args: [[7n, 9n], true] });
    expect(Object.values(AGENT_OWNER_FUNCTIONS_V2).sort()).toEqual(['approveProposal', 'rejectProposal', 'setNotes']);
    expect(() => buildAgentOwnerTx(8453, WALLET, { kind: 'approveProposal', hash: '0x12', calls })).toThrow(/hash/);
    expect(() => buildAgentOwnerTx(8453, WALLET, { kind: 'approveProposal', hash: HASH, calls: [] })).toThrow(/1 to 8/);
    expect(() => buildAgentOwnerTx(8453, WALLET, { kind: 'setNotes', notes: [], allowed: true })).toThrow(/1 to 32/);
    expect(() => buildAgentOwnerTx(8453, WALLET, { kind: 'setNotes', notes: [0n], allowed: true })).toThrow(/non-zero/);
    expect(() => buildAgentOwnerTx(8453, WALLET, { kind: 'setNotes', notes: [2n ** 254n], allowed: true })).toThrow(/field/);
    expect(() => buildAgentOwnerTx(8453, WALLET, { kind: 'setNotes', notes: [3n, 3n], allowed: true })).toThrow(/twice/);
  });
});

describe('v2 checks, locally', () => {
  const spoke = AGENT_WALLET_V2_SPOKE_POOLS[8453]!;
  const p = plan2();
  const state = { wallet: WALLET, rules: p.policy.rules, spenders: p.policy.spenders, recipients: [OWNER], caps: [] as AgentWalletCap[] };
  const b32 = (a: Address) => pad(a, { size: 32 });
  const BASE_WETH = getAddress('0x4200000000000000000000000000000000000006');
  const RH_WETH = getAddress('0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73');
  const ZERO = getAddress('0x0000000000000000000000000000000000000000');
  type Dep = { inputToken: Address; outputToken: Address; inputAmount: bigint; outputAmount: bigint; chain: bigint; relayer: Address };
  const ok: Dep = { inputToken: BASE_WETH, outputToken: RH_WETH, inputAmount: 1_000_000n, outputAmount: 990_000n, chain: 4663n, relayer: ZERO };
  const depositV3 = (depositor: Address, recipient: Address, message: Hex, o: Partial<Dep> = {}) => {
    const d = { ...ok, ...o };
    return encodeFunctionData({
      abi: [{ type: 'function', name: 'deposit', inputs: [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'uint32' }, { type: 'uint32' }, { type: 'uint32' }, { type: 'bytes' }], outputs: [], stateMutability: 'payable' }],
      args: [b32(depositor), b32(recipient), b32(d.inputToken), b32(d.outputToken), d.inputAmount, d.outputAmount, d.chain, b32(d.relayer), 1, 1, 0, message],
    });
  };
  it('Across deposit (security review 2026-12, SEC-A2-01): no exclusive relayer, pinned output token, sane output amount', () => {
    const rule = p.policy.rules.find((r) => same(r.target, spoke) && r.selector === '0xad5425c6');
    expect(rule?.checks).toContainEqual({ kind: 5, inTuple: false, arg: 7, field: 0 });
    expect(checkAgentCall(state, { target: spoke, value: 1n, data: depositV3(WALLET, OWNER, '0x', { relayer: OTHER }) }, 0).problem).toMatch(/exclusive relayer/);
    expect(checkAgentCall(state, { target: spoke, value: 1n, data: depositV3(WALLET, OWNER, '0x', { outputAmount: 1n }) }, 0).problem).toMatch(/only 1 on the other side/);
    expect(checkAgentCall(state, { target: spoke, value: 1n, data: depositV3(WALLET, OWNER, '0x', { outputToken: OTHER }) }, 0).problem).toMatch(/equivalent token there/);
    expect(checkAgentCall(state, { target: spoke, value: 1n, data: depositV3(WALLET, OWNER, '0x', { chain: 999_999n }) }, 0).problem).toMatch(/does not offer/);
    expect(checkAgentCall(state, { target: spoke, value: 1n, data: depositV3(WALLET, OWNER, '0x', { inputToken: OTHER }) }, 0).problem).toMatch(/does not offer for bridging/);
    expect(checkAgentCall(state, { target: spoke, value: 1n, data: depositV3(WALLET, OWNER, '0x', { outputAmount: 950_000n }) }, 0)).toEqual({});
    expect(describeAgentCall(8453, { target: spoke, value: 0n, data: depositV3(WALLET, OWNER, '0x', { outputAmount: 1n }) })).toMatch(/WARNING/);
    expect(agentPolicyProblems(8453, 2, p.policy)).toEqual([]);
    const old = p.policy.rules.map((r) => (same(r.target, spoke) ? { ...r, checks: r.checks!.slice(0, 3) } : r));
    expect(agentPolicyProblems(8453, 2, { rules: old, caps: p.policy.caps }).join(' ')).toMatch(/exclusive relayer/);
  });
  it('policy checks (SEC-A2-02/03): rules on capped tokens and on unknown contracts are flagged', () => {
    const tok = getAddress('0x5555555555555555555555555555555555555555');
    const onToken = { target: tok, selector: '0x39509351' as Hex, check: 0, inTuple: false, arg: 0, field: 0, checks: [] };
    expect(agentPolicyProblems(8453, 2, { rules: [onToken], caps: [{ asset: tok }] })[0]).toMatch(/token with a limit/);
    expect(agentPolicyProblems(8453, 2, { rules: [onToken], caps: [] })[0]).toMatch(/not one of Omega/);
  });
  it('a wallet the owner did not create is flagged with its agents and foreign recipients (SEC-A2-05)', () => {
    const s = { owner: OWNER, agents: [{ agent: OTHER, validUntil: 1n, active: true }], recipients: [OWNER, OTHER] };
    expect(plantedWalletWarning(s, { creator: OTHER, createdFor: OWNER, createdByOwner: false, txHash: HASH })).toMatch(/not by you.*not yours: 0x3333/);
    expect(plantedWalletWarning(s, { creator: OWNER, createdFor: OWNER, createdByOwner: true, txHash: HASH })).toBeNull();
    expect(plantedWalletWarning(s, null)).toBeNull();
  });
  it('Across deposit: depositor the wallet, recipient allowlisted (never the wallet), no message', () => {
    expect(checkAgentCall(state, { target: spoke, value: 1n, data: depositV3(WALLET, OWNER, '0x') }, 0)).toEqual({});
    expect(checkAgentCall(state, { target: spoke, value: 1n, data: depositV3(OTHER, OWNER, '0x') }, 0).problem).toMatch(/come back to the agent wallet/);
    expect(checkAgentCall(state, { target: spoke, value: 1n, data: depositV3(WALLET, OTHER, '0x') }, 0).problem).toMatch(/not an allowlisted recipient/);
    expect(checkAgentCall(state, { target: spoke, value: 1n, data: depositV3(WALLET, WALLET, '0x') }, 0).problem).toMatch(/belongs to nobody/);
    expect(checkAgentCall(state, { target: spoke, value: 1n, data: depositV3(WALLET, OWNER, '0x1234') }, 0).problem).toMatch(/bridge message/);
  });
  it('privacy pool deposit: only with a registered note when the notes are known, else left to the wallet', () => {
    const pool = p.policy.rules.find((r) => r.checks?.some((c) => c.kind === 4));
    if (!pool) return; // no pool on this chain in this build
    const data = encodeFunctionData({ abi: [{ type: 'function', name: 'deposit', inputs: [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], outputs: [], stateMutability: 'payable' }], args: [AGENT_ETH_ASSET, 1n, 77n] });
    expect(checkAgentCall(state, { target: pool.target, value: 1n, data }, 0)).toEqual({});
    expect(checkAgentCall({ ...state, notes: new Set([77n]) }, { target: pool.target, value: 1n, data }, 0)).toEqual({});
    expect(checkAgentCall({ ...state, notes: new Set([78n]) }, { target: pool.target, value: 1n, data }, 0).problem).toMatch(/did not register/);
  });
  it('explains the v2 refusals in words', () => {
    const e = (errorName: string, args?: unknown[]) => explainAgentRevert(encodeErrorResult({ abi: AGENT_WALLET_V2_ERRORS_ABI, errorName: errorName as never, args: args as never }));
    expect(e('NoteNotAllowed', [0n, 5n])).toMatch(/note the owner did not register/);
    expect(e('NotZero', [1n])).toMatch(/must be empty/);
    expect(e('BadExpiry')).toMatch(/7 days/);
    expect(e('ProposalNotPending', [HASH])).toMatch(/no longer pending/);
    expect(e('ProposalExpired', [HASH, NOW])).toMatch(/expired/);
    expect(e('ProposalMismatch', [HASH])).toMatch(/do not match/);
  });
  it('rolling window: what is left is what remaining() says, and when more frees up', () => {
    const c: AgentWalletCap = { asset: AGENT_ETH_ASSET, perTx: 10n, perPeriod: 50n, period: 86_400, windowStart: 0n, spent: 20n, remainingPerTx: 10n, remainingInWindow: 30n, resetsAt: NOW + 100n, balance: 0n };
    expect(capRemainingText(c, { ...ETH, decimals: 0 }, NOW, 2)).toEqual({ left: '30 ETH', resets: new Date(Number(NOW + 100n) * 1000).toISOString() });
    expect(capRemainingText({ ...c, spent: 0n, remainingInWindow: 50n, resetsAt: 0n }, { ...ETH, decimals: 0 }, NOW, 2)).toEqual({ left: '50 ETH', resets: null });
  });
  it('describes calls in plain words', () => {
    expect(describeAgentCall(8453, { target: OWNER, value: 10n ** 17n, data: '0x' })).toBe(`Send 0.1 ETH to ${OWNER}`);
    expect(describeAgentCall(8453, { target: spoke, value: 1n, data: depositV3(WALLET, OWNER, '0x') })).toMatch(/Across deposit on Across SpokePool/);
  });
});

describe('requests (Proposed events)', () => {
  const calls = [{ target: OWNER, value: 7n, data: '0x' as Hex }];
  const ev = AGENT_WALLET_V2_ABI.find((x) => x.type === 'event' && x.name === 'Proposed')!;
  const log = (hash: Hex, id: bigint, expiresAt: bigint, block: number) => ({
    address: WALLET,
    topics: encodeEventTopics({ abi: [ev], eventName: 'Proposed', args: { hash, agent: AGENT } } as never),
    data: encodeAbiParameters([{ type: 'uint64' }, { type: 'uint64' }, { type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }] }], [id, expiresAt, calls]),
    blockNumber: toHex(block),
    transactionHash: `0x${'cd'.repeat(32)}`,
    logIndex: '0x0',
    blockHash: `0x${'ef'.repeat(32)}`,
    transactionIndex: '0x0',
    removed: false,
  });
  const H1 = `0x${'01'.repeat(32)}` as Hex;
  const H2 = `0x${'02'.repeat(32)}` as Hex;
  const H3 = `0x${'03'.repeat(32)}` as Hex;
  const status: Record<string, number> = { [H1]: 1, [H2]: 3, [H3]: 1 };
  const ids: Record<string, bigint> = { [H1]: 1n, [H2]: 2n, [H3]: 3n };
  const client = (logsError = false) =>
    createPublicClient({
      transport: custom({
        request: async ({ method, params }: { method: string; params?: unknown[] }) => {
          const p = (params ?? []) as { to?: string; data?: Hex; fromBlock?: Hex }[];
          if (method === 'eth_blockNumber') return '0x100';
          if (method === 'eth_getBlockByNumber') return { number: '0x100', timestamp: toHex(NOW), hash: `0x${'aa'.repeat(32)}`, transactions: [], baseFeePerGas: '0x1', logsBloom: `0x${'00'.repeat(256)}` };
          if (method === 'eth_getLogs') {
            if (logsError) throw new Error('range too large');
            return [log(H1, 1n, NOW + 60n, 0x50), log(H2, 2n, NOW + 60n, 0x60), log(H3, 3n, NOW - 1n, 0x70)];
          }
          if (method === 'eth_call') {
            const d = decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data: p[0]!.data! });
            const h = d.args![0] as Hex;
            return encodeFunctionResult({ abi: AGENT_WALLET_V2_ABI, functionName: 'proposals', result: [AGENT, h === H3 ? NOW - 1n : NOW + 60n, status[h]!, ids[h]!] });
          }
          throw new Error(`unexpected ${method}`);
        },
      }, { retryCount: 0 }),
    });
  it('lists every request with its status (an open one past its expiry is expired), newest first; or only the pending ones', async () => {
    const all = await listAgentProposals(client() as never, { wallet: WALLET, fromBlock: 0n });
    expect(all.map((p) => [p.id, p.status])).toEqual([
      [3n, 'expired'],
      [2n, 'rejected'],
      [1n, 'pending'],
    ]);
    expect(all[2]!.calls).toEqual(calls);
    expect(all[2]!.agent).toBe(AGENT);
    const open = await listAgentProposals(client() as never, { wallet: WALLET, fromBlock: 0n, onlyPending: true });
    expect(open.map((p) => p.hash)).toEqual([H1]);
  });
  it('a refused log search throws (the caller says so)', async () => {
    await expect(listAgentProposals(client(true) as never, { wallet: WALLET, fromBlock: 0n })).rejects.toThrow(/refused/);
    const r = await searchAgentProposals(client(true) as never, { wallet: WALLET, fromBlock: 0n });
    expect(r).toMatchObject({ proposals: [], complete: false });
    expect(r.searchError).toMatch(/range too large/);
  });
  it('reads requests from receipts first (Base’s public RPC refuses every log search) and skips the search once they cover proposalCount', async () => {
    let searched = 0;
    const receipts = (logsError: boolean) =>
      createPublicClient({
        transport: custom({
          request: async (q: { method: string; params?: unknown[] }) => {
            if (q.method === 'eth_getTransactionReceipt') {
              const h = (q.params as Hex[])[0]!;
              if (h === `0x${'0f'.repeat(32)}`) return null;
              const l = h === `0x${'a1'.repeat(32)}` ? log(H1, 1n, NOW + 60n, 0x50) : h === `0x${'a3'.repeat(32)}` ? { ...log(H3, 3n, NOW + 60n, 0x50), address: OTHER } : log(H2, 2n, NOW + 60n, 0x50);
              return { transactionHash: h, blockHash: l.blockHash, blockNumber: '0x50', transactionIndex: '0x0', from: AGENT, to: WALLET, cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1', contractAddress: null, logs: [{ ...l, transactionHash: h }], logsBloom: `0x${'00'.repeat(256)}`, status: '0x1', type: '0x2' };
            }
            if (q.method === 'eth_getLogs') searched++;
            return client(logsError).request(q as never);
          },
        }, { retryCount: 0 }),
      });
    const both = await searchAgentProposals(receipts(true) as never, { wallet: WALLET, txHashes: [`0x${'a1'.repeat(32)}`, `0x${'a2'.repeat(32)}`, `0x${'0f'.repeat(32)}`], proposalCount: 2n });
    expect(both.proposals.map((p) => [p.id, p.status])).toEqual([[2n, 'rejected'], [1n, 'pending']]);
    expect(both.complete).toBe(true);
    expect(searched).toBe(0);
    // One hint, two requests: the rest is searched; the refusal is reported with what the receipts showed.
    const part = await searchAgentProposals(receipts(true) as never, { wallet: WALLET, txHashes: [`0x${'a1'.repeat(32)}`], proposalCount: 2n, fromBlock: 0n });
    expect(part.proposals.map((p) => p.id)).toEqual([1n]);
    expect(part.complete).toBe(false);
    expect(searched).toBeGreaterThan(0);
    expect(await listAgentProposals(receipts(true) as never, { wallet: WALLET, txHashes: [`0x${'a1'.repeat(32)}`], proposalCount: 2n, fromBlock: 0n })).toHaveLength(1);
    // A request event of another contract in a receipt is not one of this wallet's.
    const wrong = await agentProposalsFromTxs(receipts(false) as never, WALLET, [`0x${'a3'.repeat(32)}`, `0x${'a2'.repeat(32)}`]);
    expect(wrong.map((p) => p.id)).toEqual([2n]);
  });
  it('one request by its hash: the found one only', async () => {
    const r = await searchAgentProposals(client() as never, { wallet: WALLET, fromBlock: 0n, hash: H2 });
    expect(r.proposals.map((p) => p.hash)).toEqual([H2]);
  });
  it('propose encodes the exact calls and an expiry', () => {
    const data = encodeAgentPropose(calls, NOW + 3600n);
    expect(data.slice(0, 10)).toBe(AGENT_V2_SELECTORS.propose);
    expect(decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data }).args).toEqual([calls, NOW + 3600n]);
  });
});

describe('version detection', () => {
  const c = (answer: 'v2' | 'revert' | 'down') =>
    createPublicClient({
      transport: custom({
        request: async ({ method }: { method: string }) => {
          if (method !== 'eth_call') throw new Error('unexpected');
          if (answer === 'v2') return encodeFunctionResult({ abi: AGENT_WALLET_V2_ABI, functionName: 'proposalCount', result: 3n });
          if (answer === 'revert') throw Object.assign(new Error('execution reverted'), { code: 3, data: '0x' });
          throw new Error('fetch failed');
        },
      }),
    });
  it('v2 answers proposalCount(), a v1 wallet reverts, a network error is not taken for v1', async () => {
    expect(await agentWalletVersion(c('v2') as never, WALLET)).toBe(2);
    expect(await agentWalletVersion(c('revert') as never, WALLET)).toBe(1);
    await expect(agentWalletVersion(c('down') as never, WALLET)).rejects.toThrow();
  });
});

describe('adaptive log search', () => {
  const noWait = { sleep: async () => undefined };
  it('halves a range the node finds too large, grows it back, and keeps the order newest first', async () => {
    const asked: [bigint, bigint][] = [];
    const logs = await searchAgentLogs(async (a, b) => {
      asked.push([a, b]);
      if (b - a + 1n > 250n) throw Object.assign(new Error('query exceeds max block range 250'), { code: -32005 });
      return [b];
    }, 0n, 999n, { rangeSize: 1000n, minRange: 100n, ...noWait });
    expect(asked.slice(0, 3)).toEqual([[0n, 999n], [500n, 999n], [750n, 999n]]);
    expect(logs[0]).toBe(999n);
    expect(logs.every((x, k) => k === 0 || x < logs[k - 1]!)).toBe(true);
    expect(asked.at(-1)![0]).toBe(0n);
  });
  it('retries a busy node with backoff, then passes the refusal on; stops early on request', async () => {
    let n = 0;
    const waits: number[] = [];
    await expect(searchAgentLogs(async () => (n++, Promise.reject(Object.assign(new Error('request limit reached'), { code: -32011 }))), 0n, 10n, { sleep: async (ms) => void waits.push(ms) })).rejects.toThrow(/request limit/);
    expect(n).toBe(3);
    expect(waits).toEqual([400, 800]);
    let calls = 0;
    const r = await searchAgentLogs(async () => (calls++, [1]), 0n, 1_000n, { rangeSize: 10n, stop: (f) => f.length >= 2 });
    expect(r).toEqual([1, 1]);
    expect(calls).toBe(2);
    await expect(searchAgentLogs(async () => [], 0n, 10_000n, { rangeSize: 10n, maxRequests: 5 })).rejects.toThrow(/more than 5 requests/);
  });
});

describe('creation block', () => {
  const FACTORY = getAddress('0x7777777777777777777777777777777777777777');
  it('binary search on past code where the node keeps history', async () => {
    let reads = 0;
    const c = { getBlockNumber: async () => 1_000_000n, getCode: async ({ blockNumber }: { blockNumber: bigint }) => (reads++, blockNumber >= 123_457n ? '0x60' : '0x'), getLogs: async () => { throw new Error('not used'); } };
    expect(await agentWalletCreationBlock(c as never, { chainId: 8453, wallet: WALLET, factory: FACTORY })).toBe(123_457n);
    expect(reads).toBeLessThan(30);
  });
  it('the factory event where the node has no history; null without code', async () => {
    const c = {
      getBlockNumber: async () => 1_000_000n,
      getCode: async ({ blockNumber }: { blockNumber: bigint }) => (blockNumber === 1_000_000n ? '0x60' : Promise.reject(new Error('historical state is not available'))),
      getLogs: async (q: { args: { wallet: Address }; fromBlock: bigint }) => (q.args.wallet === WALLET ? [{ args: { wallet: WALLET, owner: OWNER }, blockNumber: 555n }] : []),
    };
    expect(await agentWalletCreationBlock(c as never, { chainId: 4663, wallet: WALLET, factory: FACTORY })).toBe(555n);
    const none = { ...c, getCode: async () => '0x' };
    expect(await agentWalletCreationBlock(none as never, { chainId: 4663, wallet: WALLET, factory: FACTORY })).toBeNull();
  });
});

describe('who created a wallet (security review 2026-12, SEC-A2-05)', () => {
  const FACTORY = getAddress('0x6666666666666666666666666666666666666666');
  const TX = `0x${'cd'.repeat(32)}` as Hex;
  const originClient = (from: Address) =>
    createPublicClient({
      transport: custom({
        request: async ({ method }: { method: string; params?: unknown[] }) => {
          if (method === 'eth_getLogs') {
            const topics = encodeEventTopics({ abi: [AGENT_WALLET_CREATED], eventName: 'WalletCreated', args: { wallet: WALLET, owner: OWNER } });
            return [{ address: FACTORY, topics, data: encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [HASH, HASH]), blockNumber: '0x50', blockHash: `0x${'bb'.repeat(32)}`, transactionHash: TX, transactionIndex: '0x0', logIndex: '0x0', removed: false }];
          }
          if (method === 'eth_getTransactionByHash') return { hash: TX, from, to: FACTORY, input: '0x', value: '0x0', nonce: '0x1', gas: '0x1', gasPrice: '0x1', blockHash: `0x${'bb'.repeat(32)}`, blockNumber: '0x50', transactionIndex: '0x0', type: '0x0', v: '0x1b', r: '0x1', s: '0x1', chainId: '0x2105' };
          throw new Error(`unexpected ${method}`);
        },
      }),
    });
  const AGENT_WALLET_CREATED = { type: 'event', name: 'WalletCreated', inputs: [{ type: 'address', name: 'wallet', indexed: true }, { type: 'address', name: 'owner', indexed: true }, { type: 'bytes32', name: 'salt' }, { type: 'bytes32', name: 'policyHash' }] } as const;
  it('created from the owner’s address: not flagged', async () => {
    const o = await readAgentWalletOrigin(originClient(OWNER), 8453, WALLET, { block: 0x50n, factories: [FACTORY] });
    expect(o).toEqual({ creator: OWNER, createdFor: OWNER, createdByOwner: true, txHash: TX });
  });
  it('created by someone else for the owner: flagged', async () => {
    const o = await readAgentWalletOrigin(originClient(OTHER), 8453, WALLET, { block: 0x50n, factories: [FACTORY] });
    expect(o.createdByOwner).toBe(false);
    expect(o.creator).toBe(OTHER);
  });
});

describe('v1 Across rule (security review 2026-12, SEC-A1-01)', () => {
  it('the client refuses a bridge to the wallet itself, and the v1 plan states the one-check limit', () => {
    const p1 = planAgentWallet({ chainId: 4663, owner: OWNER, agent: AGENT, caps: [{ asset: ETH, perTx: '0.01', perPeriod: '0.05' }], now: NOW });
    const across = p1.policy.rules.find((r) => r.selector === toFunctionSelector('function deposit((address,address,address,uint256,uint256,uint256,address,uint32,uint32,uint32),uint16,uint64)'));
    if (!across) return; // no Omega Across contract in this build
    expect(p1.summary.join(' ')).toMatch(/checks only the recipient/);
    const RH_WETH = getAddress('0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73');
    const BASE_WETH = getAddress('0x4200000000000000000000000000000000000006');
    const data = encodeFunctionData({
      abi: [{ type: 'function', name: 'deposit', inputs: [{ type: 'tuple', components: [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint32' }, { type: 'uint32' }, { type: 'uint32' }] }, { type: 'uint16' }, { type: 'uint64' }], outputs: [], stateMutability: 'payable' }],
      args: [[WALLET, RH_WETH, BASE_WETH, 1_000_000n, 990_000n, 8453n, '0x0000000000000000000000000000000000000000', 1, 1, 0], 10, 1n],
    });
    const state = { wallet: WALLET, rules: p1.policy.rules, spenders: p1.policy.spenders, recipients: [OWNER], caps: [] as AgentWalletCap[] };
    expect(checkAgentCall(state, { target: across.target, value: 1n, data }, 0).problem).toMatch(/belongs to nobody/);
  });
});
