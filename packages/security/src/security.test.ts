/**
 * §11 fixture suite: malicious/spoofed, benign, unverified ABI, nested multicall, failing simulation, stale feed,
 * RPC error, reorg, provider compromise. Plus allowance scan/revoke and audit log redaction.
 */
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, erc20Abi, keccak256, pad, parseAbi, type Hex, type PublicClient } from 'viem';
import { wrapReadClient, type SimulationResult, SIMULATION_LIMITATIONS } from '@omega/chain';
import { KNOWN_ABI, MAX_UINT256, MAX_UINT160, decodeCalldata, flattenCalls, isUnlimited } from './decode.ts';
import { analyzeTransaction, analyzeTypedData, nativeAmount, VERDICT_TEXT, type AnalysisContext, type ThreatFeed } from './analyze.ts';
import { envelopeSimulation, simulationsDisagree } from './simulation.ts';
import { findLookalikes } from './poisoning.ts';
import { APPROVAL_TOPIC, APPROVAL_FOR_ALL_TOPIC, buildRevokeTx, collectApprovalHints, currentAllowancesFromLogs, hintsStillCanonical, scanAllowances } from './allowances.ts';
import { AuditLog } from './auditLog.ts';

const USER = '0x1111111111111111111111111111111111111111' as const;
const TOKEN = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as const;
const FRIEND = '0xa1b2c3d4e5f60718293a4b5c6d7e8f9012345678' as const;
const SPOOF = '0xa1b2c3000000000000000000000000000ff45678' as const; // same first 6 / last 5 as FRIEND
const ATTACKER = '0xbadbadbadbadbadbadbadbadbadbadbadbadbad0' as const;
const NOW = 1_800_000_000_000;

const book = [{ address: FRIEND, label: 'Friend', source: 'user' as const }];
const verified = (a: string) => (a === TOKEN || a === ROUTER ? { verification: 'verified' as const, name: 'x' } : undefined);

function sim(over: Partial<SimulationResult> = {}, data: Hex = '0x', to: `0x${string}` = TOKEN, value = 0n): SimulationResult {
  return { chainId: 4663, blockNumber: 100n, observedAt: NOW - 1_000, provider: 'rpc.a', status: 'success', request: { from: USER, to, value, dataHash: keccak256(data) }, returnData: '0x01', assetChanges: null, limitations: SIMULATION_LIMITATIONS, ...over };
}
const ctx = (over: Partial<AnalysisContext> = {}): AnalysisContext => ({ chainId: 4663, walletChainId: 4663, addressBook: book, contractInfo: verified, now: NOW, ...over });
const cats = (r: { findings: { category: string }[] }) => r.findings.map((f) => f.category);

describe('decoder', () => {
  it('decodes ERC-20, NFT, permits, Permit2 and router calls', () => {
    const approve = decodeCalldata(TOKEN, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROUTER, MAX_UINT256] }));
    expect([approve.kind, approve.spender, approve.amount]).toEqual(['erc20_approve', ROUTER, MAX_UINT256]);
    const p2 = decodeCalldata('0x000000000022d473030f116ddee9f6b43ac78ba3', encodeFunctionData({ abi: KNOWN_ABI, functionName: 'approve', args: [TOKEN, ROUTER, MAX_UINT160, 2 ** 47] }));
    expect(p2.kind).toBe('permit2_approve');
    expect(isUnlimited(p2.kind, p2.amount)).toBe(true);
    const saf = decodeCalldata(TOKEN, encodeFunctionData({ abi: KNOWN_ABI, functionName: 'setApprovalForAll', args: [ATTACKER, true] }));
    expect([saf.kind, saf.approved]).toEqual(['set_approval_for_all', true]);
    const permit = decodeCalldata(TOKEN, encodeFunctionData({ abi: KNOWN_ABI, functionName: 'permit', args: [USER, ROUTER, 5n, 10n, 27, pad('0x01'), pad('0x02')] }));
    expect(permit.kind).toBe('erc2612_permit');
    const swap = decodeCalldata(ROUTER, encodeFunctionData({ abi: KNOWN_ABI, functionName: 'exactInputSingle', args: [{ tokenIn: TOKEN, tokenOut: ROUTER, fee: 500, recipient: USER, amountIn: 10n, amountOutMinimum: 9n, sqrtPriceLimitX96: 0n }] }));
    expect([swap.kind, swap.recipient, swap.amountMin]).toEqual(['swap', USER, 9n]);
    expect(decodeCalldata(USER, '0x', 5n).kind).toBe('native_transfer');
    expect(decodeCalldata(TOKEN, '0xdeadbeef').kind).toBe('unknown');
  });
  it('nested multicall is flattened with a depth limit', () => {
    const inner = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ATTACKER, MAX_UINT256] });
    let data: Hex = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'multicall', args: [[inner]] });
    data = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'multicall', args: [1n, [data]] });
    const d = decodeCalldata(ROUTER, data);
    expect(flattenCalls(d).map((n) => n.kind)).toEqual(['multicall', 'multicall', 'erc20_approve']);
    let deep: Hex = inner;
    for (let i = 0; i < 6; i++) deep = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'multicall', args: [[deep]] });
    expect(flattenCalls(decodeCalldata(ROUTER, deep)).some((n) => n.error?.includes('too deep'))).toBe(true);
  });
});

describe('analysis fixtures (§11)', () => {
  it('benign: exact transfer to a known friend, simulated → No known risk found (with caveat)', () => {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FRIEND, 1_000n] });
    const r = analyzeTransaction({ from: USER, to: TOKEN, data }, ctx({ intent: { kind: 'transfer', recipient: FRIEND }, simulation: envelopeSimulation(sim({}, data), NOW) }));
    expect(r.verdict).toBe('no_known_risk');
    expect(r.verdictText).toBe('No known risk found');
    expect(r.caveat).toMatch(/not a guarantee/);
    expect(Object.values(VERDICT_TEXT).join(' ')).not.toMatch(/\bsafe\b/i);
  });
  it('malicious: unlimited approval to unexpected spender listed in feed', () => {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ATTACKER, MAX_UINT256] });
    const feed: ThreatFeed = { source: 'test-feed', updatedAt: NOW - 1_000, malicious: new Map([[ATTACKER, 'drainer']]) };
    const r = analyzeTransaction({ from: USER, to: TOKEN, data }, ctx({ intent: { kind: 'swap', spender: ROUTER }, threatFeed: feed }));
    expect(r.verdict).toBe('high_risk');
    expect(cats(r)).toEqual(expect.arrayContaining(['unlimited_approval', 'unexpected_spender', 'known_malicious']));
    const mal = r.findings.find((f) => f.category === 'known_malicious')!;
    expect(mal.basis).toBe('evidence');
    expect(mal.safeActions).toContain('reject');
  });
  it('spoofed recipient (address poisoning lookalike)', () => {
    expect(findLookalikes(SPOOF, book)[0]?.similarTo.address).toBe(FRIEND);
    expect(findLookalikes(FRIEND, book)).toEqual([]);
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [SPOOF, 1n] });
    const r = analyzeTransaction({ from: USER, to: TOKEN, data }, ctx({ intent: { kind: 'transfer', recipient: FRIEND } }));
    expect(cats(r)).toEqual(expect.arrayContaining(['address_poisoning', 'unexpected_recipient']));
    expect(r.findings.find((f) => f.category === 'address_poisoning')!.basis).toBe('heuristic');
  });
  it('setApprovalForAll inside a nested multicall is surfaced', () => {
    const inner = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'setApprovalForAll', args: [ATTACKER, true] });
    const data = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'multicall', args: [[encodeFunctionData({ abi: KNOWN_ABI, functionName: 'multicall', args: [[inner]] })]] });
    const r = analyzeTransaction({ from: USER, to: ROUTER, data }, ctx());
    expect(cats(r)).toContain('operator_approval');
    expect(r.verdict).toBe('high_risk');
  });
  it('unverified ABI / unknown selector on unverified contract', () => {
    const r = analyzeTransaction({ from: USER, to: ATTACKER, data: '0x12345678' }, ctx({ contractInfo: () => ({ verification: 'unverified' }) }));
    expect(cats(r)).toEqual(expect.arrayContaining(['unknown_call', 'unverified_contract']));
    expect(r.findings.find((f) => f.category === 'unknown_call')!.basis).toBe('unknown');
    expect(r.verdict).toBe('review');
    const none = analyzeTransaction({ from: USER, to: ATTACKER, data: '0x12345678' }, ctx({ contractInfo: () => undefined }));
    expect(none.verdict).toBe('unable_to_analyze');
  });
  it('failing simulation (revert) and RPC error are reported, never fabricated', () => {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FRIEND, 1n] });
    const rev = analyzeTransaction({ from: USER, to: TOKEN, data }, ctx({ simulation: envelopeSimulation(sim({ status: 'reverted', revertReason: 'insufficient balance', returnData: undefined }, data), NOW) }));
    expect(cats(rev)).toContain('simulation_reverted');
    const err = envelopeSimulation(sim({ status: 'rpc_error', errorMessage: 'fetch failed', returnData: undefined }, data), NOW);
    expect(err.status === 'rpc_error' && err.assetChanges).toBeNull();
    const r = analyzeTransaction({ from: USER, to: TOKEN, data }, ctx({ simulation: err }));
    expect(r.findings.find((f) => f.category === 'simulation_unavailable')!.explanation).toContain('fetch failed');
    expect(envelopeSimulation(undefined, NOW).status).toBe('not_run');
  });
  it('simulation of a different request or stale block is flagged', () => {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FRIEND, 1n] });
    const other = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FRIEND, 2n] });
    const r = analyzeTransaction({ from: USER, to: TOKEN, data }, ctx({ simulation: envelopeSimulation(sim({}, other), NOW) }));
    expect(cats(r)).toContain('simulation_mismatch');
    const stale = analyzeTransaction({ from: USER, to: TOKEN, data }, ctx({ simulation: envelopeSimulation(sim({ observedAt: NOW - 120_000 }, data), NOW) }));
    expect(cats(stale)).toContain('simulation_stale');
  });
  it('stale threat feed is disclosed', () => {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FRIEND, 1n] });
    const r = analyzeTransaction({ from: USER, to: TOKEN, data }, ctx({ threatFeed: { source: 'feed', updatedAt: NOW - 3 * 86_400_000, malicious: new Map() } }));
    expect(cats(r)).toContain('stale_threat_feed');
  });
  it('provider compromise: two providers disagree at the same block', () => {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FRIEND, 1n] });
    const a = sim({}, data);
    const b = sim({ provider: 'rpc.b', status: 'reverted', returnData: undefined }, data);
    expect(simulationsDisagree(a, b)).toBe(true);
    expect(simulationsDisagree(a, { ...a, provider: 'rpc.b' })).toBe(false);
    const r = analyzeTransaction({ from: USER, to: TOKEN, data }, ctx({ simulation: envelopeSimulation(a, NOW), providerDisagreement: simulationsDisagree(a, b) }));
    expect(r.verdict).toBe('high_risk');
    expect(cats(r)).toContain('provider_disagreement');
  });
  it('wrong network and swap with zero minimum output', () => {
    const data = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'exactInputSingle', args: [{ tokenIn: TOKEN, tokenOut: ROUTER, fee: 500, recipient: USER, amountIn: 10n, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }] });
    const r = analyzeTransaction({ from: USER, to: ROUTER, data }, ctx({ walletChainId: 1, intent: { kind: 'swap', recipient: USER } }));
    expect(cats(r)).toEqual(expect.arrayContaining(['wrong_chain', 'zero_min_output']));
  });
  it('typed data: Permit2 PermitSingle unlimited + long expiry, and ERC-2612 permit wrong chain', () => {
    const p2 = analyzeTypedData({
      domain: { name: 'Permit2', chainId: 4663, verifyingContract: '0x000000000022D473030F116dDEE9F6B43aC78BA3' },
      primaryType: 'PermitSingle',
      types: {},
      message: { details: { token: TOKEN, amount: MAX_UINT160.toString(), expiration: String(2n ** 47n), nonce: '0' }, spender: ATTACKER, sigDeadline: String(NOW / 1000 + 600) },
    }, ctx({ intent: { kind: 'swap', spender: ROUTER } }));
    expect(cats(p2)).toEqual(expect.arrayContaining(['unlimited_approval', 'permit_signature', 'unexpected_spender', 'expired_or_long_permit']));
    const wrong = analyzeTypedData({ domain: { chainId: 1, verifyingContract: TOKEN }, primaryType: 'Permit', types: {}, message: { owner: USER, spender: ROUTER, value: '5', nonce: '0', deadline: '1' } }, ctx());
    expect(cats(wrong)).toContain('wrong_chain');
    const unk = analyzeTypedData({ domain: {}, primaryType: 'Mail', types: {}, message: {} }, ctx());
    expect(cats(unk)).toContain('unknown_call');
  });
});

// ---------- allowance scan (fake RPC) ----------
const topic = (a: string) => pad(a as Hex, { size: 32 });
function approvalLog(token: string, spender: string, block: bigint, value: bigint, blockHash: Hex = `0x${'aa'.repeat(32)}`, li = 0) {
  return { address: token, topics: [APPROVAL_TOPIC, topic(USER), topic(spender)], data: encodeAbiParameters([{ type: 'uint256' }], [value]), blockNumber: `0x${block.toString(16)}`, transactionHash: `0x${'bb'.repeat(32)}`, blockHash, logIndex: `0x${li.toString(16)}` };
}

function fakeRpc(opts: { logs: ReturnType<typeof approvalLog>[]; allowances: Record<string, bigint>; failFrom?: bigint; finalized?: bigint; canonicalHash?: Hex }): PublicClient {
  const allowanceAbi = parseAbi(['function allowance(address,address) view returns (uint256)']);
  return {
    getBlock: async ({ blockTag, blockNumber }: { blockTag?: string; blockNumber?: bigint }) => ({ number: blockTag === 'finalized' ? (opts.finalized ?? 1_000n) : (blockNumber ?? 0n), hash: opts.canonicalHash ?? `0x${'aa'.repeat(32)}`, timestamp: 0n }),
    getBlockNumber: async () => 2_000n,
    request: async ({ params }: { params: [{ fromBlock: Hex; toBlock: Hex }] }) => {
      const from = BigInt(params[0].fromBlock);
      const to = BigInt(params[0].toBlock);
      if (opts.failFrom !== undefined && from >= opts.failFrom) throw new Error('query returned more than 10000 results');
      return opts.logs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to);
    },
    readContract: async ({ address, args, functionName }: { address: string; args: string[]; functionName: string }) => {
      void allowanceAbi;
      if (functionName === 'isApprovedForAll') return false;
      return opts.allowances[`${address.toLowerCase()}|${args[1]!.toLowerCase()}`] ?? 0n;
    },
  } as unknown as PublicClient;
}

describe('funds that can never be moved again', () => {
  const titles = (r: ReturnType<typeof analyzeTransaction>) => r.findings.map((f) => f.title);
  it('flags ETH and tokens sent to a burn address, and tokens sent to their own contract, as high risk', () => {
    const toDead = analyzeTransaction({ from: USER, to: '0x000000000000000000000000000000000000dEaD', value: 10n ** 15n, data: '0x' }, ctx());
    expect(titles(toDead)).toContain('Sends to a burn address');
    expect(toDead.verdict).toBe('high_risk');
    const tokenToZero = analyzeTransaction({ from: USER, to: TOKEN, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: ['0x0000000000000000000000000000000000000000', 1n] }) }, ctx());
    expect(titles(tokenToZero)).toContain('Sends to a burn address');
    const toItself = analyzeTransaction({ from: USER, to: TOKEN, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [TOKEN, 10_000n] }) }, ctx());
    expect(titles(toItself)).toContain('Sends tokens to the token contract itself');
    expect(toItself.verdict).toBe('high_risk');
    // an ordinary transfer to a known friend stays clean
    const ok = analyzeTransaction({ from: USER, to: TOKEN, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FRIEND, 10_000n] }) }, ctx());
    expect(titles(ok)).not.toContain('Sends to a burn address');
    expect(titles(ok)).not.toContain('Sends tokens to the token contract itself');
  });
});

describe('native value wording', () => {
  it('prints the formatted amount with its symbol; exact wei is secondary evidence', () => {
    const r = analyzeTransaction({ from: USER, to: ROUTER, value: 1_000_000_000_000_000n, data: '0x12345678' }, ctx());
    const f = r.findings.find((x) => x.category === 'native_value')!;
    expect(f.explanation).toBe('This call also sends 0.001 ETH to the contract.');
    expect(f.explanation).not.toMatch(/wei/);
    expect(f.evidence).toEqual({ amount: '0.001 ETH', valueWei: '1000000000000000 wei' });
  });
  it('keeps every digit (no rounding) and falls back to wei on an unknown chain', () => {
    expect(nativeAmount(1_234_567_891_234_567_891n, 4663)).toBe('1.234567891234567891 ETH');
    expect(nativeAmount(1n, 46630)).toBe('0.000000000000000001 ETH');
    expect(nativeAmount(5n, 999_999)).toBe('5 wei (native currency of unknown chain 999999)');
  });
});

describe('allowance scanner + revoke builder', () => {
  it('uses logs as hints and current allowance() as truth, within finalized cutoff', async () => {
    const logs = [approvalLog(TOKEN, ROUTER, 10n, MAX_UINT256), approvalLog(TOKEN, ROUTER, 20n, 5n), approvalLog(TOKEN, ATTACKER, 30n, MAX_UINT256), approvalLog(TOKEN, FRIEND, 1_500n, 7n)];
    const rc = wrapReadClient(4663, fakeRpc({ logs, allowances: { [`${TOKEN}|${ROUTER}`]: 5n, [`${TOKEN}|${ATTACKER}`]: MAX_UINT256 } }), 'fake');
    const s = await scanAllowances(rc, USER, { fromBlock: 0n, pageSize: 400n });
    expect(s.scannedTo).toBe(1_000n);
    expect(s.complete).toBe(true);
    expect(s.cutoffSource).toBe('finalized_tag');
    expect(s.entries.map((e) => [e.spender, e.current, e.unlimited])).toEqual([[ATTACKER, MAX_UINT256, true], [ROUTER, 5n, false]]);
    expect(s.entries.find((e) => e.spender === ROUTER)!.lastApproval.block).toBe(20n);
  });
  it('RPC error mid-scan yields an honest partial result', async () => {
    const rc = wrapReadClient(4663, fakeRpc({ logs: [approvalLog(TOKEN, ROUTER, 10n, 1n)], allowances: { [`${TOKEN}|${ROUTER}`]: 1n }, failFrom: 500n }), 'fake');
    const s = await scanAllowances(rc, USER, { fromBlock: 0n, pageSize: 250n });
    expect(s.complete).toBe(false);
    expect(s.scannedTo).toBe(499n);
    expect(s.errors[0]).toMatch(/more than 10000/);
    expect(s.entries).toHaveLength(1);
  });
  it('halves the page size when the provider rejects the span (public RPC 30k limit)', async () => {
    const base = fakeRpc({ logs: [approvalLog(TOKEN, ROUTER, 70_000n, 1n)], allowances: { [`${TOKEN}|${ROUTER}`]: 1n }, finalized: 100_000n });
    const spans: bigint[] = [];
    const limited = { ...base, request: async (args: { params: [{ fromBlock: Hex; toBlock: Hex }] }) => {
      const span = BigInt(args.params[0].toBlock) - BigInt(args.params[0].fromBlock) + 1n;
      spans.push(span);
      if (span > 30_000n) throw new Error('query spans 49983 blocks, but only 30000 are allowed for this request');
      return (base as unknown as { request: (a: unknown) => Promise<unknown> }).request(args);
    } } as unknown as PublicClient;
    const s = await scanAllowances(wrapReadClient(4663, limited), USER, { fromBlock: 1n, pageSize: 50_000n });
    expect(s.complete).toBe(true);
    expect(s.entries).toHaveLength(1);
    expect(spans[0]).toBe(50_000n);
    expect(spans[1]).toBe(25_000n);
  });
  it('reads today\'s allowance when the RPC keeps no state at the scan block (public RPC)', async () => {
    const base = fakeRpc({ logs: [approvalLog(TOKEN, ATTACKER, 10n, MAX_UINT256)], allowances: { [`${TOKEN}|${ATTACKER}`]: MAX_UINT256 } });
    const at: (bigint | undefined)[] = [];
    const pruned = { ...base, readContract: async (args: { blockNumber?: bigint }) => {
      at.push(args.blockNumber);
      if (args.blockNumber !== undefined) throw new Error('historical state 1cfd678a is not available');
      return (base as unknown as { readContract: (a: unknown) => Promise<unknown> }).readContract(args);
    } } as unknown as PublicClient;
    const s = await scanAllowances(wrapReadClient(4663, pruned), USER, { fromBlock: 0n, pageSize: 400n });
    expect(s.errors).toEqual([]);
    expect(s.complete).toBe(true);
    expect(s.entries.map((e) => [e.spender, e.unlimited])).toEqual([[ATTACKER, true]]);
    expect(at).toEqual([1_000n, undefined]);
  });
  it('explorer logs are hints only: today\'s allowance() decides, forged or zeroed pairs are dropped', async () => {
    const own = pad(USER, { size: 32 });
    const sp = (a: string) => pad(a as Hex, { size: 32 });
    const log = (spender: string, block: bigint, li = 0, owner: Hex = own) => ({ address: TOKEN, topics: [APPROVAL_TOPIC, owner, sp(spender), null], blockNumber: block, transactionHash: `0x${'ab'.repeat(32)}`, logIndex: li });
    const rc = wrapReadClient(4663, fakeRpc({ logs: [], allowances: { [`${TOKEN}|${ATTACKER}`]: MAX_UINT256, [`${TOKEN}|${ROUTER}`]: 5n } }), 'fake');
    const s = await currentAllowancesFromLogs(rc, USER, [
      log(ATTACKER, 10n),
      log(ROUTER, 20n),
      log(ROUTER, 30n, 1), // latest approval for the pair wins
      log(FRIEND, 40n), // the chain says 0 now: dropped
      log(FRIEND, 50n, 0, pad(FRIEND, { size: 32 })), // someone else's approval: ignored
    ], { retryPauseMs: 1 });
    expect(s.complete).toBe(true);
    expect(s.entries.map((e) => [e.spender, e.current, e.unlimited])).toEqual([[ATTACKER, MAX_UINT256, true], [ROUTER, 5n, false]]);
    expect(s.entries.find((e) => e.spender === ROUTER)!.lastApproval.block).toBe(30n);
    expect(s.stateBlock).toBe(2_000n);
  });
  it('explorer check: a partial log list is never reported as complete', async () => {
    const rc = wrapReadClient(4663, fakeRpc({ logs: [], allowances: {} }), 'fake');
    const s = await currentAllowancesFromLogs(rc, USER, [], { complete: false, errors: ['explorer: 429'] });
    expect(s.complete).toBe(false);
    expect(s.errors).toEqual(['explorer: 429']);
  });
  it('reorg: cached hints whose block hash changed are invalidated', async () => {
    const hints = collectApprovalHints([{ ...approvalLog(TOKEN, ROUTER, 10n, 1n), blockNumber: 10n, logIndex: 0 } as never]);
    expect(hints).toHaveLength(1);
    const same = await hintsStillCanonical(wrapReadClient(4663, fakeRpc({ logs: [], allowances: {} })), hints);
    expect(same.ok).toBe(true);
    const re = await hintsStillCanonical(wrapReadClient(4663, fakeRpc({ logs: [], allowances: {}, canonicalHash: `0x${'cc'.repeat(32)}` })), hints);
    expect(re.ok).toBe(false);
  });
  it('ignores ERC-721 Approval (4 topics) and handles ApprovalForAll', () => {
    const nft = { address: TOKEN, topics: [APPROVAL_TOPIC, topic(USER), topic(ROUTER), topic('0x01')], blockNumber: 1n, transactionHash: `0x${'bb'.repeat(32)}` as Hex, blockHash: `0x${'aa'.repeat(32)}` as Hex, logIndex: 0 };
    const all = { ...nft, topics: [APPROVAL_FOR_ALL_TOPIC, topic(USER), topic(ATTACKER)] };
    expect(collectApprovalHints([nft, all]).map((h) => h.kind)).toEqual(['operator']);
  });
  it('builds real approve(spender, 0) / setApprovalForAll(false) calldata', () => {
    const tx = buildRevokeTx(4663, { token: TOKEN, spender: ROUTER, kind: 'erc20' });
    const d = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    expect(d.functionName).toBe('approve');
    expect([String(d.args[0]).toLowerCase(), d.args[1]]).toEqual([ROUTER, 0n]);
    expect(tx.to).toBe(TOKEN);
    expect(tx.value).toBe(0n);
    expect(tx.data.slice(0, 10)).toBe('0x095ea7b3');
    const op = buildRevokeTx(4663, { token: TOKEN, spender: ATTACKER, kind: 'operator' });
    expect(op.data.slice(0, 10)).toBe('0xa22cb465');
    // and the analyzer recognizes a revoke as informational
    const r = analyzeTransaction({ from: USER, to: TOKEN, data: tx.data }, ctx({ intent: { kind: 'revoke' } }));
    expect(r.findings.find((f) => f.category === 'approval')?.title).toBe('Revokes an approval');
  });
});

describe('audit log', () => {
  it('redacts, masks addresses, and is hash-chained', () => {
    const log = new AuditLog();
    log.append('analysis', `analyzed tx to ${ATTACKER}`, { verdict: 'high_risk', privateKey: '0x' + '11'.repeat(32), spender: ATTACKER, calldata: '0x' + 'ab'.repeat(200) }, NOW);
    log.append('user_decision', 'rejected', { decision: 'reject' }, NOW + 1);
    const e = log.list()[0]!;
    expect(JSON.stringify(e)).not.toContain('11'.repeat(32));
    expect(e.summary).toContain('0xbadb…bad0');
    expect((e.details as Record<string, string>).privateKey).toBe('[REDACTED]');
    expect((e.details as Record<string, string>).calldata).toMatch(/REDACTED hex/);
    expect(log.verify()).toBe(true);
    (log.list()[0] as { summary: string }).summary = 'tampered';
    expect(log.verify()).toBe(false);
  });
});

describe('EXT-T1 typed data without a chain', () => {
  it('a contract-bound domain without chainId is flagged as valid on every network', () => {
    const C = '0x1111111111111111111111111111111111111111';
    const t = { domain: { name: 'X', version: '1', verifyingContract: C }, types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'verifyingContract', type: 'address' }], Order: [{ name: 'amount', type: 'uint256' }] }, primaryType: 'Order', message: { amount: '1' } };
    const r = analyzeTypedData(t as never, { chainId: 4663, now: Date.now() } as never);
    expect(r.findings.some((f) => f.category === 'wrong_chain' && f.title === 'Signature is valid on every network')).toBe(true);
    const withChain = analyzeTypedData({ ...t, domain: { ...t.domain, chainId: 4663 } } as never, { chainId: 4663, now: Date.now() } as never);
    expect(withChain.findings.some((f) => f.category === 'wrong_chain')).toBe(false);
  });
});
