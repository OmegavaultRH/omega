/**
 * The multichain tools on Base against REAL Base state on a local anvil fork:
 *
 *   OMEGA_FORK=1 pnpm vitest run packages/mcp/src/multichain.fork.test.ts
 *
 * Starts its own anvil (port OMEGA_FORK_BASE_PORT, default 8748) forked from the public Base RPC (read-only upstream) at
 * the pinned Base block of tests/fork-blocks.json (73758000; OMEGA_FORK_BLOCK_8453=latest|<n> overrides; another public
 * Base RPC with OMEGA_FORK_BASE_RPC when mainnet.base.org rate-limits the fork's cold reads), moves the
 * fork's clock to now, and stops only that process. anvil's public dev account 0 is the owner (unlocked on the fork;
 * never a real key); the agent key is made by the MCP signer in a temporary keystore. Swap routes are scanned on the
 * upstream at the forked block (a scan makes many calls, too slow through a cold fork); the swap itself is built,
 * checked, simulated and sent on the fork. Nothing reaches the real network:
 * the Across API answer is made up here, at the fork's time, so the deposit runs against the real Base SpokePool.
 *
 *   1. owner: omega_swap_build on 8453 (ETH -> USDC) through the live Omega swap router; omega_send_build on 8453 (USDC); omega_bridge_build Base -> Robinhood Chain (USDC) and Base ->
 *      Ethereum (ETH) into the real Across SpokePool (FundsDeposited checked);
 *   2. agent wallet v2 on Base (real factory): omega_bridge_build with agentWallet (one execute, open fill, within the
 *      caps) signed by omega_agent_execute; omega_send_build with agentWallet; omega_analyze_transaction opens the
 *      execute and analyzes the inner approve and deposit.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, createWalletClient, custom, erc20Abi, getAddress, http as viemHttp, toHex, type Address, type Hex, type PublicClient } from 'viem';
import { base } from 'viem/chains';
import { ACROSS_SPOKE_POOLS, createReadClient, parseAcrossDeposits, wrapReadClient, type FetchLike } from '@omega/chain';
import { createTools } from './tools.ts';

const FORK = process.env.OMEGA_FORK === '1';
const PORT = Number(process.env.OMEGA_FORK_BASE_PORT ?? 8748);
const RPC = `http://127.0.0.1:${PORT}`;
const UPSTREAM = process.env.OMEGA_FORK_BASE_RPC ?? 'https://mainnet.base.org';
/** tests/fork-blocks.json: Base 73758000 (after the agent wallet v2 deployment). */
const PINNED = 73_758_000;
const BLOCK = process.env.OMEGA_FORK_BLOCK_8453 ?? String(PINNED);
const DEV = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const;
const FRIEND = getAddress('0x00000000000000000000000000000000000f2e3d');
const USDC = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const SPOKE = getAddress(ACROSS_SPOKE_POOLS[8453]!.address);
const log = (...a: unknown[]) => console.log('[base multichain fork]', ...a);

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

type Tx = { to: string; data: string; value: string; chainId: number; description?: string };

/**
 * A made-up Across /suggested-fees answer at the fork's clock (the real API answers for the real chain's time): 0.4%
 * fee, open fill, the pinned Base SpokePool. Explorer calls answer 403 like Base's Blockscout does to scripts.
 */
function fakeFetch(nowS: () => number, seen: string[]): FetchLike {
  return async (url) => {
    seen.push(url.split('?')[0]!);
    if (!url.startsWith('https://app.across.to/api/suggested-fees')) return { ok: false, status: 403, json: async () => ({}) };
    const q = new URL(url).searchParams;
    const amount = BigInt(q.get('amount')!);
    const fee = (amount * 40n) / 10_000n;
    // A little in the past: the SpokePool refuses a quote timestamp after the block it is simulated in.
    const t = nowS() - 30;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        estimatedFillTimeSec: 4,
        timestamp: String(t),
        isAmountTooLow: false,
        exclusiveRelayer: '0x0000000000000000000000000000000000000000',
        exclusivityDeadline: 0,
        spokePoolAddress: SPOKE,
        totalRelayFee: { pct: '4000000000000000', total: fee.toString() },
        relayerCapitalFee: { pct: '1000000000000000', total: (fee / 4n).toString() },
        relayerGasFee: { pct: '2000000000000000', total: (fee / 2n).toString() },
        lpFee: { pct: '1000000000000000', total: (fee / 4n).toString() },
        limits: { minDeposit: '1', maxDeposit: (10n ** 30n).toString() },
        fillDeadline: String(t + 3 * 3600),
        outputAmount: (amount - fee).toString(),
      }),
    };
  };
}

describe.skipIf(!FORK)('multichain tools on an anvil fork of Base', () => {
  let anvil: ChildProcess | undefined;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omega-multichain-fork-'));
  const fork = createReadClient(8453, { rpcUrl: RPC, timeoutMs: 180_000 });
  const owner = createWalletClient({ account: DEV, transport: viemHttp(RPC) });
  const env: Record<string, string> = { OMEGA_AGENT_SIGNER: '1', OMEGA_AGENT_PASSPHRASE: 'fork test passphrase', OMEGA_AGENT_KEYSTORE_DIR: path.join(dir, 'keystore') };
  let clockOffset = 0;
  const nowS = () => Math.floor((Date.now() + clockOffset) / 1000);
  const seen: string[] = [];
  let tools: ReturnType<typeof createTools>;

  /** The upstream, read at the forked block ("latest" becomes that block): the same state the fork started from. */
  function upstreamAtFork(block: bigint) {
    const up = viemHttp(UPSTREAM, { timeout: 60_000, retryCount: 4 })({ chain: base });
    const tag = toHex(block);
    const transport = custom({
      async request({ method, params }: { method: string; params?: unknown[] }) {
        if (method === 'eth_blockNumber') return tag;
        const p = Array.isArray(params) ? params.map((x) => (x === 'latest' || x === 'pending' ? tag : x)) : params;
        if (method === 'eth_getBlockByNumber' && Array.isArray(p)) p[0] = tag;
        return up.request({ method, params: p } as never);
      },
    });
    return wrapReadClient(8453, createPublicClient({ chain: base, transport }) as PublicClient, 'upstream');
  }

  const send = async (txs: Tx[]) => {
    const receipts = [];
    for (const t of txs) {
      expect(t.chainId).toBe(8453);
      const hash = await owner.sendTransaction({ account: DEV, chain: null, to: t.to as Address, data: t.data as Hex, value: BigInt(t.value) });
      const r = await fork.client.waitForTransactionReceipt({ hash });
      expect(r.status).toBe('success');
      receipts.push(r);
    }
    // Balance reads ask for the block number, which viem caches for 4 s: the next build sees this batch's block.
    await new Promise((r) => setTimeout(r, 4_100));
    return receipts;
  };
  const usdcOf = (a: Address) => fork.client.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [a] });

  beforeAll(async () => {
    const at = BLOCK === 'latest' ? [] : ['--fork-block-number', BLOCK];
    if (process.env.OMEGA_FORK_EXISTING !== '1') anvil = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ['--fork-url', UPSTREAM, ...at, '--port', String(PORT), '--host', '127.0.0.1', '--silent', '--retries', '8', '--timeout', '45000'], { stdio: 'ignore' });
    for (let i = 0; i < 120; i++) {
      try {
        if ((await rpc('eth_chainId')) === '0x2105') break;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    // The fork's clock to now: built swaps and Across quotes carry real timestamps.
    // The first reads of a cold fork go to the public upstream, which drops connections under load: retried.
    let head: Awaited<ReturnType<typeof fork.client.getBlock>> | undefined;
    for (let i = 0; i < 6 && !head; i++) head = await fork.client.getBlock().catch(async () => (await new Promise((r) => setTimeout(r, 3_000)), undefined));
    if (!head) throw new Error('the fork did not answer');
    const now = Math.floor(Date.now() / 1000);
    if (Number(head.timestamp) < now) {
      await rpc('evm_setNextBlockTimestamp', [now]);
      await rpc('evm_mine');
    }
    clockOffset = (Number((await fork.client.getBlock()).timestamp) - Math.floor(Date.now() / 1000)) * 1000;
    const forkedAt = BLOCK === 'latest' ? head.number! : BigInt(BLOCK);
    const quotes = upstreamAtFork(forkedAt);
    log('forked at', BLOCK, 'head', (await fork.client.getBlockNumber()).toString());
    tools = createTools({ baseRpcUrl: RPC, remoteRpcTimeoutMs: 180_000, quoteClientFor: (id) => (id === 8453 ? quotes : undefined), env, fetchFn: fakeFetch(nowS, seen), kdf: { n: 1024, r: 8, p: 1 } });
  }, 240_000);

  afterAll(async () => {
    if (anvil?.pid && anvil.exitCode === null) {
      const exited = new Promise<void>((r) => anvil!.once('exit', () => r()));
      anvil.kill('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
      if (anvil.exitCode === null && anvil.signalCode === null) anvil.kill('SIGKILL');
    }
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it('owner: swaps ETH to USDC through the Omega router, sends USDC, bridges USDC to Robinhood Chain and ETH to Ethereum', async () => {
    // ETH -> USDC
    const buy = (await tools.swapBuild({ chainId: 8453, account: DEV, tokenIn: 'ETH', tokenOut: 'USDC', amount: '0.01', slippageBps: 100 })) as { ok: boolean; transactions: Tx[]; quote: { omegaSwapContract: string; tokenOut: { atLeast: { raw: string } } }; simulation: { status: string } };
    expect(buy.ok).toBe(true);
    expect(buy.quote.omegaSwapContract).toBe(getAddress('0x8d8C7234DCbD26C1F80730FE79EDEF5A3ee946C3'));
    expect(buy.simulation.status).toBe('success');
    expect(buy.transactions).toHaveLength(1);
    const before = await usdcOf(DEV);
    await send(buy.transactions);
    const got = (await usdcOf(DEV)) - before;
    log('bought', got, 'USDC base units, at least', buy.quote.tokenOut.atLeast.raw);
    expect(got).toBeGreaterThanOrEqual(BigInt(buy.quote.tokenOut.atLeast.raw));

    const bought = before + got;
    // send 1 USDC (the explorer answers 403: the history is reported unavailable, the send is still checked)
    const s = (await tools.sendBuild({ chainId: 8453, account: DEV, to: FRIEND, token: 'USDC', amount: '1' })) as { ok: boolean; transactions: Tx[]; recipient: { addressBook: { historySource: string } }; simulation: { status: string } };
    expect(s.ok, JSON.stringify(s).slice(0, 800)).toBe(true);
    expect(s.recipient.addressBook.historySource).toMatch(/unavailable: .*403.*OMEGA_ETHERSCAN_API_KEY/);
    expect(s.simulation.status).toBe('success');
    await send(s.transactions);
    expect(await usdcOf(FRIEND)).toBe(1_000_000n);
    log('sent 1 USDC');

    // Base -> Robinhood Chain, 2 USDC (arrives as USDG): exact approval to the SpokePool, then depositV3
    const b = (await tools.bridgeBuild({ chainId: 8453, account: DEV, destinationChainId: 4663, asset: 'USDC', amount: '2' })) as { ok: boolean; transactions: Tx[]; quote: { receive: { symbol: string; token: string }; contract: string; fees: { omegaFee: { note: string } } }; checks: { ok: boolean }[] };
    expect(b.ok).toBe(true);
    expect(b.quote.contract).toBe(SPOKE);
    expect(b.quote.receive.symbol).toBe('USDG');
    expect(b.quote.fees.omegaFee.note).toMatch(/no Omega Across contract on Base/);
    expect(b.checks.every((c) => c.ok)).toBe(true);
    const rs = await send(b.transactions);
    const dep = parseAcrossDeposits(8453, rs.at(-1)!.logs as never);
    expect(dep).toHaveLength(1);
    log('bridged 2 USDC to Robinhood Chain, gas', rs.at(-1)!.gasUsed);
    expect(dep[0]).toMatchObject({ destinationChainId: 4663n, depositor: getAddress(DEV), recipient: getAddress(DEV), inputToken: USDC, inputAmount: 2_000_000n, outputToken: getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168') });

    // Base -> Ethereum, 0.01 ETH: one payable depositV3
    const e = (await tools.bridgeBuild({ chainId: 8453, account: DEV, destinationChainId: 1, asset: 'ETH', amount: '0.01' })) as { ok: boolean; transactions: Tx[]; simulation: { status: string } };
    expect(e.ok).toBe(true);
    expect(e.transactions).toHaveLength(1);
    expect(e.simulation.status).toBe('success');
    const re = await send(e.transactions);
    expect(parseAcrossDeposits(8453, re[0]!.logs as never)[0]).toMatchObject({ destinationChainId: 1n, inputAmount: 10n ** 16n, outputToken: getAddress('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2') });
    expect(seen.filter((u) => u.includes('across')).length).toBeGreaterThanOrEqual(2);
    expect(await usdcOf(DEV)).toBe(bought - 3_000_000n);
  }, 900_000);

  it('agent wallet on Base: bridges out and sends within its caps through one execute; the analyzer opens the execute', async () => {
    const key = tools.agentKeyCreate() as { address: Address };
    const built = (await tools.agentWalletBuild({ action: 'create', chainId: 8453, owner: DEV, agent: key.address, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05', periodHours: 24 }, { asset: 'USDC', perTx: '2', perPeriod: '5', periodHours: 24 }], recipients: [DEV], fundEth: '0.02', salt: 'multichain-fork' })) as { ok: boolean; wallet: Address; transactions: Tx[]; version: number };
    expect(built.ok).toBe(true);
    await send(built.transactions);
    const wallet = built.wallet;
    log('agent wallet', wallet);
    await rpc('anvil_setBalance', [key.address, '0x2386f26fc10000']); // 0.01 ETH for gas
    // 3 USDC into the wallet (the owner bought USDC in the first test)
    const fund = await owner.writeContract({ account: DEV, chain: null, address: USDC, abi: erc20Abi, functionName: 'transfer', args: [wallet, 3_000_000n] });
    await fork.client.waitForTransactionReceipt({ hash: fund });

    // bridge 1.5 USDC to the owner on Robinhood Chain: wrapped in one execute from the agent key, open fill
    const b = (await tools.bridgeBuild({ chainId: 8453, account: key.address, agentWallet: wallet, recipient: DEV, destinationChainId: 4663, asset: 'USDC', amount: '1.5' })) as { ok: boolean; reason?: string; transactions: Tx[]; innerCalls: string[] };
    expect(b.ok, b.reason).toBe(true);
    expect(b.transactions).toHaveLength(1);
    expect(b.innerCalls).toHaveLength(2);
    const exec = b.transactions[0]!;
    expect(getAddress(exec.to)).toBe(wallet);

    // the analyzer opens it: two inner calls (exact approve to the SpokePool, the deposit), made by an Omega factory wallet
    const a = (await tools.analyzeTransaction({ chainId: 8453, from: key.address, to: wallet, data: exec.data, value: exec.value })) as { agentWallet: { function: string; madeByOmegaFactory: boolean }; innerCalls: { to: string; decoded: { kind?: string } | null }[]; verdict: string; findings: { title: string }[] };
    expect(a.agentWallet).toMatchObject({ function: 'execute', madeByOmegaFactory: true });
    expect(a.innerCalls.map((c) => getAddress(c.to))).toEqual([USDC, SPOKE]);
    expect(a.innerCalls[0]!.decoded?.kind).toBe('erc20_approve');
    expect(a.findings.map((f) => f.title)).not.toContain('Unrecognized function');
    expect(a.findings.map((f) => f.title)).not.toContain('Not an Omega agent wallet');
    log('analysis of the agent bridge', a.verdict, a.findings.map((f) => f.title));

    const sent = (await tools.agentExecute({ chainId: 8453, agentWallet: wallet, transaction: exec })) as { ok: boolean; hash: Hex; reason?: string };
    expect(sent.ok, sent.reason).toBe(true);
    const r = await fork.client.getTransactionReceipt({ hash: sent.hash });
    expect(r.status).toBe('success');
    const dep = parseAcrossDeposits(8453, r.logs as never);
    expect(dep[0]).toMatchObject({ depositor: wallet, recipient: getAddress(DEV), destinationChainId: 4663n, inputAmount: 1_500_000n });
    expect(await usdcOf(wallet)).toBe(1_500_000n);

    // over the per-transaction cap (0.015 ETH > 0.01): refused before signing; the v2 wallet offers a request instead
    const over = (await tools.bridgeBuild({ chainId: 8453, account: key.address, agentWallet: wallet, recipient: DEV, destinationChainId: 1, asset: 'ETH', amount: '0.015' })) as { ok: boolean; refused: string; proposal?: { possible: boolean } };
    expect(over).toMatchObject({ ok: false, refused: 'over the cap' });
    expect(over.proposal?.possible).toBe(true);

    // a send from the wallet to the owner (allowlisted), and one to a stranger (refused by the wallet's recipient rule)
    const s = (await tools.sendBuild({ chainId: 8453, account: key.address, agentWallet: wallet, to: DEV, token: 'ETH', amount: '0.001' })) as { ok: boolean; transactions: Tx[]; reason?: string };
    expect(s.ok, s.reason).toBe(true);
    const ss = (await tools.agentExecute({ chainId: 8453, agentWallet: wallet, transaction: s.transactions[0]! })) as { ok: boolean; reason?: string };
    expect(ss.ok, ss.reason).toBe(true);
    const bad = (await tools.sendBuild({ chainId: 8453, account: key.address, agentWallet: wallet, to: FRIEND, token: 'ETH', amount: '0.001' })) as { ok: boolean; reason?: string };
    expect(bad.ok).toBe(false);
    log('stranger refused:', bad.reason);
  }, 900_000);
});
