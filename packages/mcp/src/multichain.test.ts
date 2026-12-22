/**
 * The tools on more than one chain (no network): which chains each tool offers, the tokens a symbol may name there,
 * the explorer API order, the bridge routes from Base, Ethereum and Robinhood Chain, and the agent wallet envelopes the
 * analyzer opens.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { encodeFunctionData, erc20Abi, getAddress, maxUint256, type Address, type Hex } from 'viem';
import { AGENT_WALLET_V2_ABI, ACROSS_SPOKE_POOLS, STEALTH_DEPLOYMENTS, type FetchLike } from '@omega/chain';
import { analyzeTransaction } from '@omega/security';
import { bridgeDestinations, bridgeOriginIds, chainInfo, explorerApi, pickChain, swapChainIds, toolChainIds } from './toolChains.ts';
import { createTools, pinnedTokens } from './tools.ts';
import { explorerApprovalLogs, knownContractName, recentCounterparties, scanSpan } from './actions.ts';
import { analyzeAgentEnvelope, decodeAgentEnvelope } from './agentAnalyze.ts';
import { OMEGA_TOOL_DEFINITIONS } from './definitions.ts';
import { ToolError } from './errors.ts';

const W = getAddress('0x00000000000000000000000000000000000a11e7');
const OWNER = getAddress('0x90a302FC727CFf38a2E108A2b6A593E9519e71b5');
const USDC_BASE = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const SPOKE_BASE = getAddress('0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64');
const DEAD = getAddress('0x000000000000000000000000000000000000dEaD');
const calls = (xs: { target: Address; value: bigint; data: Hex }[]) => xs;

describe('chains', () => {
  it('offers Robinhood Chain, Base and Arbitrum One today; the next chains only once their deployments file has Omega', () => {
    expect(toolChainIds()).toEqual([4663, 8453, 42161]);
    expect(swapChainIds()).toEqual([4663, 8453, 42161]);
    expect(bridgeOriginIds()).toEqual([4663, 1, 8453, 42161]);
    expect(() => pickChain(10, swapChainIds(), 'Omega swaps')).toThrow(/OP Mainnet \(10\): not available yet.*Robinhood Chain \(4663\), Base \(8453\), Arbitrum One \(42161\)/);
    expect(chainInfo(42161)).toMatchObject({ name: 'Arbitrum One', stable: { symbol: 'USDC', address: getAddress('0xaf88d065e77c8cC2239327C5EDb3A432268e5831') } });
    expect(() => pickChain(999_999, toolChainIds(), 'Sends')).toThrow(ToolError);
    expect(pickChain(undefined, toolChainIds(), 'Sends').chainId).toBe(4663);
    expect(chainInfo(8453)).toMatchObject({ name: 'Base', stable: { symbol: 'USDC', address: USDC_BASE }, blockSeconds: 2 });
  });

  it('pins ETH, WETH and USDC on Base (USDG and OMEGA only on Robinhood Chain)', () => {
    expect(pinnedTokens(8453).map((p) => p.symbol)).toEqual(['ETH', 'WETH', 'USDC']);
    expect(pinnedTokens(8453)[2]!.address).toBe(USDC_BASE);
    expect(pinnedTokens(4663).map((p) => p.symbol)).toEqual(expect.arrayContaining(['ETH', 'WETH', 'USDG']));
    expect(pinnedTokens(31337)).toEqual([]);
  });

  it('every chain-aware tool takes chainId, listed as an enum of the chains where it works', () => {
    const byName = Object.fromEntries(OMEGA_TOOL_DEFINITIONS.map((d) => [d.name, d]));
    const enumOf = (n: string) => (z.toJSONSchema(z.object(byName[n]!.inputSchema), { io: 'input' }) as unknown as { properties: { chainId: { anyOf?: { const: number }[]; const?: number } } }).properties.chainId;
    for (const n of ['omega_swap_quote', 'omega_swap_build', 'omega_send_build', 'omega_token_info', 'omega_token_risk', 'omega_balances', 'omega_approvals_scan', 'omega_revoke_build', 'omega_stealth_send_build']) {
      expect(enumOf(n).anyOf!.map((x) => x.const), n).toEqual([4663, 8453, 42161]);
    }
    expect(enumOf('omega_bridge_build').anyOf!.map((x) => x.const)).toEqual([4663, 1, 8453, 42161]);
    expect(enumOf('omega_analyze_transaction').anyOf!.map((x) => x.const)).toEqual(expect.arrayContaining([4663, 8453, 1]));
  });

  it('names Base contracts and pins the Base Across SpokePool and stealth singletons', () => {
    expect(ACROSS_SPOKE_POOLS[8453]!.address).toBe(SPOKE_BASE);
    expect(knownContractName(SPOKE_BASE, 8453)).toBe('Across SpokePool');
    expect(knownContractName('0x8d8C7234DCbD26C1F80730FE79EDEF5A3ee946C3', 8453)).toMatch(/Omega/);
    expect(knownContractName(USDC_BASE, 8453)).toBe('USDC token');
    expect(STEALTH_DEPLOYMENTS[8453]?.announcer).toBe('0x55649E01B5Df198D18D95b5cc5051630cfD45564');
    expect(scanSpan(250_000, 2)).toBe('about 6 days');
    expect(scanSpan(250_000)).toBe('about 7 hours');
  });
});

describe('explorer API', () => {
  it('uses OMEGA_EXPLORER_API_<id>, then an Etherscan key, then the keyless Blockscout; the label never has the key', () => {
    expect(explorerApi(8453, {})!.url({ module: 'account' })).toBe('https://base.blockscout.com/api?module=account');
    const k = explorerApi(8453, { OMEGA_ETHERSCAN_API_KEY: 'ABCDEF0123456789' })!;
    expect(k.url({ module: 'logs' })).toBe('https://api.etherscan.io/v2/api?chainid=8453&module=logs&apikey=ABCDEF0123456789');
    expect(k.label).not.toContain('ABCDEF');
    const own = explorerApi(8453, { OMEGA_EXPLORER_API_8453: 'https://explorer.example/api?key=x', OMEGA_ETHERSCAN_API_KEY: 'ABCDEF0123456789' })!;
    expect(own.url({ module: 'logs' })).toBe('https://explorer.example/api?key=x&module=logs');
    expect(own.label).not.toContain('key=x');
    expect(explorerApi(4663, {})!.label).toBe('https://robinhoodchain.blockscout.com');
    // Etherscan does not serve Robinhood Chain: its key is not used there.
    expect(explorerApi(4663, { OMEGA_ETHERSCAN_API_KEY: 'ABCDEF0123456789' })!.label).toBe('https://robinhoodchain.blockscout.com');
  });

  it('an explorer error answer is an error, an empty history is empty', async () => {
    const answer = (j: unknown): FetchLike => async () => ({ ok: true, status: 200, json: async () => j });
    await expect(explorerApprovalLogs(answer({ status: '0', message: 'NOTOK', result: 'Invalid API Key' }), OWNER, { chainId: 8453, env: { OMEGA_ETHERSCAN_API_KEY: 'ABCDEF0123456789' } })).rejects.toThrow(/refused: NOTOK/);
    expect(await explorerApprovalLogs(answer({ status: '0', message: 'No records found', result: [] }), OWNER, { chainId: 8453 })).toMatchObject({ logs: [], complete: true, source: 'https://base.blockscout.com' });
    const h = await recentCounterparties(async () => ({ ok: false, status: 403, json: async () => ({}) }), OWNER, 10, { chainId: 8453 });
    expect(h).toMatchObject({ ok: false, book: [] });
    expect(h.error).toMatch(/403/);
  });
});

describe('bridges from Base, Ethereum and Robinhood Chain', () => {
  const routes = (o: number) => bridgeDestinations(o).map((d) => d.chainId);
  it('goes from Base to Robinhood Chain and Ethereum, from Ethereum to Base and Robinhood Chain, never to itself', () => {
    expect(routes(8453)).toEqual(expect.arrayContaining([4663, 1]));
    expect(routes(1)).toEqual(expect.arrayContaining([4663, 8453]));
    expect(routes(4663)).toEqual(expect.arrayContaining([1, 8453, 42161]));
    for (const o of [4663, 1, 8453]) expect(routes(o)).not.toContain(o);
  });

  // An Across answer at the real clock for whatever was asked: 0.4% fee, open fill, the pinned SpokePool of the origin.
  const seen: string[] = [];
  const across: FetchLike = async (url) => {
    seen.push(url);
    const q = new URL(url).searchParams;
    const amount = BigInt(q.get('amount')!);
    const t = Math.floor(Date.now() / 1000);
    return { ok: true, status: 200, json: async () => ({ estimatedFillTimeSec: 3, timestamp: String(t), isAmountTooLow: false, exclusiveRelayer: '0x0000000000000000000000000000000000000000', exclusivityDeadline: 0, spokePoolAddress: ACROSS_SPOKE_POOLS[Number(q.get('originChainId'))]!.address, totalRelayFee: { pct: '1', total: ((amount * 40n) / 10_000n).toString() }, limits: { minDeposit: '1', maxDeposit: (10n ** 30n).toString() }, fillDeadline: String(t + 3600), outputAmount: (amount - (amount * 40n) / 10_000n).toString() }) };
  };
  const t = createTools({ env: {}, fetchFn: across });

  it('quotes Base -> Robinhood Chain in USDC (arrives as USDG), straight into the Base SpokePool with no Omega fee', async () => {
    const q = (await t.bridgeQuote({ chainId: 8453, account: OWNER, destinationChainId: 4663, asset: 'USDC', amount: '2' })) as { from: { chainId: number }; receive: { symbol: string; token: string; expected: { raw: string } }; contract: string; fees: { omegaFee: { bps: number; note: string } } };
    expect(q.from.chainId).toBe(8453);
    expect(q.receive).toMatchObject({ symbol: 'USDG', token: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', expected: { raw: '1992000' } });
    expect(q.contract).toBe(SPOKE_BASE);
    expect(q.fees.omegaFee).toMatchObject({ bps: 0, note: expect.stringMatching(/no Omega Across contract on Base/) });
    const u = new URL(seen.at(-1)!).searchParams;
    expect([u.get('originChainId'), u.get('destinationChainId'), u.get('inputToken'), u.get('outputToken')]).toEqual(['8453', '4663', USDC_BASE, '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168']);
  });

  it('refuses a dollar token the origin does not have, an unknown destination and a chain without Omega', async () => {
    await expect(t.bridgeQuote({ chainId: 8453, account: OWNER, destinationChainId: 4663, asset: 'USDG', amount: '2' })).rejects.toThrow(/From Base to Robinhood Chain Across takes ETH, WETH, USDC/);
    await expect(t.bridgeQuote({ chainId: 8453, account: OWNER, destinationChainId: 8453, asset: 'ETH', amount: '1' })).rejects.toThrow(/Chain 8453 is not one of them/);
    await expect(t.bridgeQuote({ chainId: 10, account: OWNER, destinationChainId: 1, asset: 'ETH', amount: '1' })).rejects.toThrow(/Across bridging on OP Mainnet \(10\): not available yet/);
    await expect(t.bridgeQuote({ chainId: 8453, account: OWNER, destinationChainId: 4663, asset: 'ETH', amount: '0.01', recipient: DEAD })).rejects.toThrow(/burn address/);
  });
});

describe('agent wallet envelopes in omega_analyze_transaction', () => {
  const approveMax = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [getAddress('0x00000000000000000000000000000000000bad00'), maxUint256] });
  const toDead = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [DEAD, 5n] });
  const inner = calls([
    { target: USDC_BASE, value: 0n, data: approveMax },
    { target: USDC_BASE, value: 0n, data: toDead },
  ]);
  const outer = (data: Hex) => analyzeTransaction({ from: OWNER.toLowerCase() as Address, to: W.toLowerCase() as Address, data }, { chainId: 8453, now: Date.now() });

  it('decodes execute, propose, approveProposal and authorizePayment (v1 and v2 share execute)', () => {
    const ex = encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'execute', args: [inner] });
    expect(decodeAgentEnvelope(ex)).toMatchObject({ fn: 'execute', calls: inner });
    const pr = encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'propose', args: [inner, 1_900_000_000n] });
    expect(decodeAgentEnvelope(pr)).toMatchObject({ fn: 'propose', expiresAt: 1_900_000_000n, calls: inner });
    const h = `0x${'ab'.repeat(32)}` as Hex;
    const ap = encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'approveProposal', args: [h, inner] });
    expect(decodeAgentEnvelope(ap)).toMatchObject({ fn: 'approveProposal', hash: h, calls: inner });
    const pay = encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'authorizePayment', args: [USDC_BASE, OWNER, 10_000n, 0n, 1_900_000_000n, `0x${'01'.repeat(32)}`] });
    const d = decodeAgentEnvelope(pay)!;
    expect(d.fn).toBe('authorizePayment');
    expect(d.calls).toEqual([{ target: USDC_BASE, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [OWNER, 10_000n] }) }]);
    expect(decodeAgentEnvelope('0x')).toBeNull();
    expect(decodeAgentEnvelope(approveMax)).toBeNull();
  });

  it('flags the inner unlimited approval and the burn transfer; drops "Unrecognized function"', () => {
    const data = encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'execute', args: [inner] });
    const a = analyzeAgentEnvelope({ chainId: 8453, wallet: W, outer: outer(data), envelope: decodeAgentEnvelope(data)!, madeByOmegaFactory: true, now: Date.now() });
    expect(a.verdict).toBe('high_risk');
    expect(a.innerCalls).toHaveLength(2);
    expect(a.innerCalls[0]!.decoded).toMatchObject({ kind: 'erc20_approve' });
    const titles = a.findings.map((f) => f.title);
    expect(titles.some((x) => /^Call 1: .*nlimited/i.test(x))).toBe(true);
    expect(titles).toContain('Call 2: Sends to a burn address');
    expect(titles).not.toContain('Unrecognized function');
    expect(a.agentWallet).toMatchObject({ address: W, function: 'execute', madeByOmegaFactory: true });
  });

  it('a clean batch reads as no known risk; a wallet no Omega factory made is high risk', () => {
    const ok = calls([{ target: USDC_BASE, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [OWNER, 5n] }) }]);
    const data = encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'execute', args: [ok] });
    const env = decodeAgentEnvelope(data)!;
    expect(analyzeAgentEnvelope({ chainId: 8453, wallet: W, outer: outer(data), envelope: env, madeByOmegaFactory: true, now: Date.now() }).verdict).toBe('no_known_risk');
    const fake = analyzeAgentEnvelope({ chainId: 8453, wallet: W, outer: outer(data), envelope: env, madeByOmegaFactory: false, now: Date.now() });
    expect(fake.verdict).toBe('high_risk');
    expect(fake.findings[0]!.title).toBe('Not an Omega agent wallet');
  });

  it('approveProposal and authorizePayment carry their own warnings', () => {
    const ok = calls([{ target: USDC_BASE, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [OWNER, 5n] }) }]);
    const ap = encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'approveProposal', args: [`0x${'cd'.repeat(32)}`, ok] });
    const a = analyzeAgentEnvelope({ chainId: 8453, wallet: W, outer: outer(ap), envelope: decodeAgentEnvelope(ap)!, madeByOmegaFactory: true, now: Date.now() });
    expect(a.verdict).toBe('review');
    expect(a.findings.map((f) => f.title)).toContain('Runs above the caps');
    const pay = encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'authorizePayment', args: [USDC_BASE, DEAD, 10_000n, 0n, 1_900_000_000n, `0x${'01'.repeat(32)}`] });
    const p = analyzeAgentEnvelope({ chainId: 8453, wallet: W, outer: outer(pay), envelope: decodeAgentEnvelope(pay)!, madeByOmegaFactory: true, now: Date.now() });
    expect(p.verdict).toBe('high_risk');
    expect(p.agentWallet.payment).toMatchObject({ token: USDC_BASE, to: DEAD, amount: '10000' });
    expect(p.findings.map((f) => f.title)).toEqual(expect.arrayContaining(['Signed payment', 'Call 1: Sends to a burn address']));
  });
});
