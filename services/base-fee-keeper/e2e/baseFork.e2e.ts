/**
 * Base fee keeper, end to end on a LOCAL anvil fork of Base against the REAL deployed Omega contracts
 * (contracts/deployments/8453) and the REAL Across SpokePool and API.
 *
 *   node services/base-fee-keeper/e2e/baseFork.e2e.ts      [BASE_FORK_RPC_URL=<Base RPC>, default https://mainnet.base.org]
 *
 * What it does (everything is sent to the local fork only; nothing reaches Base):
 *   1. anvil forks Base ~80 minutes in the past (so the 1 h refund window can pass while the chain clock stays at
 *      real time, which the live Across quote needs), chain id 8453, --auto-impersonate.
 *   2. Fees enter the real sinks: a synthetic user swaps ETH → USDC through the live OmegaSwapRouter (0.30% WETH fee
 *      to the payments sink), sends ETH to the payments sink, and pays USDC into the privacy sink with
 *      receivePoolFees (the sink API the privacy pools use).
 *   3. The keeper CLI runs in send mode with anvil's public dev key: pass 1 flushes the three sink balances into the
 *      FeeCollector; the receipts are then inside the refund window, so nothing is bridged.
 *   4. The fork clock moves to real time (≥ 1 h after the flushes); pass 2 gets live Across quotes and calls
 *      settleAndBridge for ETH, WETH and USDC. Checks: FundsDeposited on the real SpokePool, destination 4663,
 *      recipient = the Robinhood Chain payments sink, WETH / USDG output tokens, forwarder bounds held, FeeCollector
 *      pending back to 0.
 *   5. Pass 3 does nothing (idempotent); `status` reports zero releasable and the three bridges.
 * Starts and stops only its own anvil.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, decodeEventLog, encodeFunctionData, getAddress, http, parseEther, parseUnits, type Address, type Hex, type PublicClient } from 'viem';
import { ACROSS_SPOKE_POOL_ABI, BASE_MAINNET, bytes32ToAddress, toViemChain, UNIVERSAL_ADAPTER_ABI } from '@omega/chain';
import { FEE_COLLECTOR_ABI, FEE_SINK_ABI } from '../src/abi.ts';
import { baseFeeContracts, FEE_ASSETS, NATIVE, PINS } from '../src/config.ts';

const BASE_RPC = process.env.BASE_FORK_RPC_URL ?? 'https://mainnet.base.org';
const ANVIL = path.join(os.homedir(), '.foundry/bin/anvil');
const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// anvil's public development key #0 (prefunded on every anvil node; never used anywhere else).
const ANVIL_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ANVIL_ADDR = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address;
const USER = '0x000000000000000000000000000000000000e2b6' as Address; // synthetic, impersonated
const SWAP_ROUTER = '0x8d8C7234DCbD26C1F80730FE79EDEF5A3ee946C3' as Address;
const UNI_V3_ROUTER02 = '0x2626664c2603336E57B271c5C0b26F421741e481' as Address;
const WETH = FEE_ASSETS[1]!.address;
const USDC = FEE_ASSETS[2]!.address;
/** How far back the fork starts (the refund window is 1 h; the Across quote must be at most ~25 min older than the chain).
 * Relative to the current head on purpose, so not the pinned block of tests/fork-blocks.json. */
const FORK_BACK_SECONDS = 70 * 60;
/** Last block of the Omega core deployment on Base (contracts/deployments/8453/omega.json). */
const DEPLOYED_BY_BLOCK = 73_154_278n;
const C = baseFeeContracts();

const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => res(port));
    });
  });
}

async function rpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('refusing a non-local RPC');
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

function runCli(url: string, args: string[], env: Record<string, string>): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', BASE_RPC_URL: url, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code: code ?? 1, out, err }));
  });
}

async function main() {
  let anvil: ChildProcess | undefined;
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'base-fee-keeper-e2e-'));
  try {
    const remote = createPublicClient({ transport: http(BASE_RPC, { retryCount: 5, retryDelay: 1500 }) });
    const headBlock = await remote.getBlock();
    const head = headBlock.number;
    const sample = await remote.getBlock({ blockNumber: head - 20_000n });
    const blockTime = Number(headBlock.timestamp - sample.timestamp) / 20_000; // Base: 0.2 s today
    let forkBlock = head - BigInt(Math.ceil(FORK_BACK_SECONDS / blockTime));
    if (forkBlock <= DEPLOYED_BY_BLOCK) forkBlock = DEPLOYED_BY_BLOCK + 1n;
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    anvil = spawn(ANVIL, ['--fork-url', BASE_RPC, '--fork-block-number', String(forkBlock), '--chain-id', '8453', '--port', String(port), '--host', '127.0.0.1', '--auto-impersonate', '--silent', '--fork-retry-backoff', '2000', '--retries', '10'], { stdio: 'ignore' });
    for (let i = 0; i < 200; i++) {
      try {
        if ((await rpc(url, 'eth_chainId')) === '0x2105') break;
      } catch {
        await new Promise((r) => setTimeout(r, 300));
      }
      if (anvil.exitCode !== null) throw new Error('anvil exited (is the Base RPC reachable?)');
    }
    console.log(`anvil pid ${anvil.pid} on ${url}, Base fork at block ${forkBlock} (head ${head})`);
    const chain = toViemChain(BASE_MAINNET);
    const client = createPublicClient({ chain, transport: http(url) }) as PublicClient;
    const user = createWalletClient({ account: USER, chain, transport: http(url) });
    await rpc(url, 'anvil_setBalance', [USER, '0x' + parseEther('100').toString(16)]);
    const forkTs = Number((await client.getBlock()).timestamp);
    check('fork clock is in the past (or the deployment is younger than the window)', Math.floor(Date.now() / 1000) - forkTs > 2_400, `${Math.floor(Date.now() / 1000) - forkTs}s behind real time`);
    const code = await client.getCode({ address: C.feeForwarder });
    check('real forwarder deployed at the fork block', !!code && code.length > 2);

    // ---- 2. fees into the real sinks
    const [, feeToken] = (await client.readContract({ address: SWAP_ROUTER, abi: UNIVERSAL_ADAPTER_ABI, functionName: 'feeSideFor', args: [WETH, '0x0000000000000000000000000000000000000000', USDC] })) as readonly [number, Address];
    const feeBps = (await client.readContract({ address: SWAP_ROUTER, abi: UNIVERSAL_ADAPTER_ABI, functionName: 'currentFeeBps', args: [WETH, USDC] })) as number;
    const swapIn = parseEther('5');
    const q = { user: USER, tokenIn: WETH, tokenOut: USDC, amountIn: swapIn, legs: [{ kind: 0, venue: UNI_V3_ROUTER02, tokenIn: WETH, tokenOut: USDC, data: (WETH + '0001f4' + USDC.slice(2)) as Hex }], feeToken, feeBps, minAmountOut: 1n, recipient: USER, nonce: BigInt(Date.now()), deadline: BigInt(forkTs + 600) };
    const sh = await user.sendTransaction({ to: SWAP_ROUTER, value: swapIn, data: encodeFunctionData({ abi: UNIVERSAL_ADAPTER_ABI, functionName: 'swap', args: [q, '0x'] }) });
    const sr = await client.waitForTransactionReceipt({ hash: sh });
    const wethFee = (swapIn * BigInt(feeBps)) / 10_000n;
    const bal = (t: Address, who: Address) => client.readContract({ address: t, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }] as const, functionName: 'balanceOf', args: [who] });
    check('swap ETH→USDC through the live OmegaSwapRouter', sr.status === 'success', `fee ${feeBps} bps in ${feeToken === WETH ? 'WETH' : feeToken}`);
    check('0.30% WETH fee landed in the real payments sink', (await bal(WETH, C.sinks[0]!.address)) >= wethFee, `${wethFee} wei`);
    const ethFee = parseEther('0.02');
    await client.waitForTransactionReceipt({ hash: await user.sendTransaction({ to: C.sinks[0]!.address, value: ethFee }) });
    const usdcFee = parseUnits('50', 6);
    check('user holds USDC from the swap', (await bal(USDC, USER)) > usdcFee);
    await client.waitForTransactionReceipt({ hash: await user.sendTransaction({ to: USDC, data: encodeFunctionData({ abi: [{ type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const, functionName: 'transfer', args: [C.sinks[1]!.address, usdcFee] }) }) });
    await client.waitForTransactionReceipt({ hash: await user.sendTransaction({ to: C.sinks[1]!.address, data: encodeFunctionData({ abi: FEE_SINK_ABI, functionName: 'receivePoolFees', args: [USDC, usdcFee] }) }) });
    const pendingBefore = await Promise.all(FEE_ASSETS.map((a) => client.readContract({ address: C.feeCollector, abi: FEE_COLLECTOR_ABI, functionName: 'totals', args: [a.address] })));

    // ---- 3. keeper pass 1: flush
    const keeperEnv = { KEEPER_MODE: 'send', KEEPER_PRIVATE_KEY: ANVIL_KEY, KEEPER_STATE_PATH: path.join(tmp, 'state.json'), KEEPER_SCAN_FROM_BLOCK: String(forkBlock), KEEPER_LOG_CHUNK: '5000', KEEPER_MAX_GAS_GWEI: '5' }; // anvil's fork base fee is ~1 gwei; Base itself runs far lower
    const p1 = await runCli(url, ['run'], keeperEnv);
    const r1 = JSON.parse(p1.out) as { actions: { step: string; asset: string; result: string; gasUsed?: string; costWei?: string; reason?: string; hash?: Hex; deposit?: unknown; quote?: { feeBps: number; outputAmount: string } }[]; waiting: { asset: string; reason: string }[]; from: string };
    check('pass 1 exits 0', p1.code === 0, p1.err.trim().split('\n').slice(-1)[0] ?? '');
    check('pass 1 signs with the anvil key (any funded account)', getAddress(r1.from) === ANVIL_ADDR);
    const flushes = r1.actions.filter((a) => a.step === 'flush' && a.result === 'mined');
    check('pass 1 flushed payments ETH, payments WETH and privacy USDC', flushes.length === 3, flushes.map((f) => f.asset).join(','));
    check('pass 1 bridged nothing (receipts in the 1 h refund window)', !r1.actions.some((a) => a.step === 'settleAndBridge'), r1.waiting.map((w) => `${w.asset}: ${w.reason.slice(0, 60)}`).join(' | '));
    for (const a of FEE_ASSETS) check(`sinks empty of ${a.symbol}`, (a.address === NATIVE ? await client.getBalance({ address: C.sinks[0]!.address }) : (await bal(a.address, C.sinks[0]!.address)) + (await bal(a.address, C.sinks[1]!.address))) === 0n);

    // ---- 4. move the fork clock to real time (≥ 1 h after the flushes), pass 2: settle and bridge
    const lastFlushTs = Number((await client.getBlock()).timestamp);
    const target = Math.max(Math.floor(Date.now() / 1000), lastFlushTs + 3_700);
    await rpc(url, 'evm_setNextBlockTimestamp', [target]);
    await rpc(url, 'evm_mine');
    const p2 = await runCli(url, ['run'], keeperEnv);
    const r2 = JSON.parse(p2.out) as typeof r1;
    check('pass 2 exits 0', p2.code === 0, p2.err.trim().split('\n').slice(-1)[0] ?? '');
    const settles = r2.actions.filter((a) => a.step === 'settleAndBridge');
    for (const s of settles) console.log(`      ${s.asset}: ${s.result} fee ${s.quote?.feeBps} bps, gas ${s.gasUsed}, cost ${s.costWei} wei ${s.reason ?? ''}`);
    check('pass 2 settled and bridged ETH, WETH and USDC', settles.length === 3 && settles.every((s) => s.result === 'mined'), settles.map((s) => `${s.asset}:${s.result}`).join(','));

    const expectedOut: Record<string, Address> = Object.fromEntries(FEE_ASSETS.map((a) => [a.symbol, getAddress(a.outputToken)]));
    const expectedIn: Record<string, Address> = { ETH: WETH, WETH, USDC };
    const expectedAmt: Record<string, bigint> = { ETH: pendingBefore[0]!.pending + ethFee, WETH: pendingBefore[1]!.pending + wethFee, USDC: pendingBefore[2]!.pending + usdcFee };
    for (const s of settles) {
      if (!s.hash) continue;
      const rc = await client.getTransactionReceipt({ hash: s.hash });
      const deps = rc.logs.filter((l) => l.address.toLowerCase() === PINS.acrossSpokePoolBase.toLowerCase()).flatMap((l) => {
        try {
          return [decodeEventLog({ abi: ACROSS_SPOKE_POOL_ABI, eventName: 'FundsDeposited', topics: l.topics as [Hex, ...Hex[]], data: l.data }).args];
        } catch {
          return [];
        }
      });
      const d = deps[0];
      check(`${s.asset}: FundsDeposited on the real Across SpokePool`, deps.length === 1, d ? `depositId ${d.depositId}` : 'none');
      if (!d) continue;
      check(`${s.asset}: destination chain 4663`, d.destinationChainId === 4663n);
      check(`${s.asset}: recipient = Robinhood Chain payments sink`, bytes32ToAddress(d.recipient) === PINS.robinhoodPaymentsSink, String(bytes32ToAddress(d.recipient)));
      check(`${s.asset}: depositor = forwarder (refunds return to it)`, bytes32ToAddress(d.depositor) === C.feeForwarder);
      check(`${s.asset}: input ${expectedIn[s.asset]} → output ${expectedOut[s.asset]}`, bytes32ToAddress(d.inputToken) === expectedIn[s.asset] && bytes32ToAddress(d.outputToken) === expectedOut[s.asset]);
      check(`${s.asset}: whole pending amount bridged`, d.inputAmount === expectedAmt[s.asset], `${d.inputAmount}`);
      check(`${s.asset}: Across keeps ≤ 0.5% (forwarder) and ≤ keeper ceiling`, d.outputAmount * 10_000n >= d.inputAmount * 9_970n, `${d.inputAmount - d.outputAmount} = ${s.quote?.feeBps} bps`);
    }
    for (const a of FEE_ASSETS) {
      const t = await client.readContract({ address: C.feeCollector, abi: FEE_COLLECTOR_ABI, functionName: 'totals', args: [a.address] });
      check(`FeeCollector ${a.symbol} pending back to 0`, t.pending === 0n, `settled ${t.settled}`);
    }

    // ---- 5. idempotent + status
    const p3 = await runCli(url, ['run'], keeperEnv);
    const r3 = JSON.parse(p3.out) as typeof r1;
    check('pass 3 does nothing (idempotent)', p3.code === 0 && r3.actions.length === 0, JSON.stringify(r3.actions).slice(0, 120));
    const st = await runCli(url, ['status'], { KEEPER_STATE_PATH: keeperEnv.KEEPER_STATE_PATH, KEEPER_SCAN_FROM_BLOCK: String(forkBlock) });
    const s = JSON.parse(st.out) as { assets: { asset: string; releasableNow: string; collectorPending: string }[]; lastBridges: { asset: string; status: string; txHash: string }[] };
    check('status: nothing pending or releasable', s.assets.every((a) => a.releasableNow === '0' && a.collectorPending === '0'));
    check('status: lists the three bridges', s.lastBridges.length >= 3, s.lastBridges.map((b) => `${b.asset}:${b.status}`).join(', '));
    const gas = [...r1.actions, ...r2.actions].filter((a) => a.gasUsed);
    console.log('gas used:', gas.map((a) => `${a.step} ${a.asset} ${a.gasUsed}`).join('; '));
  } finally {
    if (anvil && anvil.exitCode === null) anvil.kill('SIGTERM');
    rmSync(tmp, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks PASS`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
