/**
 * LOCAL ANVIL launch rehearsal (writes only to a throwaway anvil on 127.0.0.1 that this test starts and stops).
 *
 * Deploys the real contracts (Foundry artifacts) that the launch-day indexer reads: AssetRegistry, FeeCollector,
 * RevenueRouter with its three sinks, OmegaFeeConfig (initial products = the approved starting values), an
 * OmegaFeeSink and OmegaTransferFeeRouter. Then: a fee decrease, a queued increase that is applied after the
 * timelock, a second queued increase left open, a public send that takes the Omega fee, a sink flush into the
 * FeeCollector and a 40/50/10 settlement. It writes an `omega-deployments/1` file exactly like /admin/deploy does,
 * indexes it through the same env path the production indexer uses (INDEXER_OMEGA_DEPLOYMENTS), and checks that the
 * public API returns what the contracts report (`feeBps` / `pendingFee` read back from the chain).
 *
 * Needs ~/.foundry/bin/anvil and compiled artifacts: contracts/out by default, or OMEGA_FORGE_OUT=<dir>[:<dir>…]
 * (e.g. a private `forge build --out <tmp>`). Skipped, with the reason printed, when either is missing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as netServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createPublicClient, createWalletClient, http, keccak256, parseEther, toHex, type Abi, type Address, type Hex, type PublicClient, type WalletClient } from 'viem';
import { foundry } from 'viem/chains';
import { FEE_SCHEDULE } from '@omega/domain/fees';
import { DeploymentsFileSchema } from '@omega/chain';
import { openDb, runIndexer, viemRpc, loadEnv, sourcesForRun, type Db } from '@omega/indexer';
import { createApiServer } from './server.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const ANVIL = join(homedir(), '.foundry/bin/anvil');
const OUT_DIRS = (process.env.OMEGA_FORGE_OUT ?? join(root, 'contracts/out')).split(':').filter(Boolean);
const NEEDED = ['AssetRegistry', 'FeeCollector', 'RevenueRouter', 'BuybackReserve', 'RewardDistributor', 'TeamTreasuryLedger', 'OmegaFeeConfig', 'OmegaFeeSink', 'OmegaTransferFeeRouter'];

function artifact(name: string): { abi: Abi; bytecode: Hex } | null {
  for (const d of OUT_DIRS) {
    const p = join(d, `${name}.sol`, `${name}.json`);
    if (existsSync(p)) {
      const j = JSON.parse(readFileSync(p, 'utf8'));
      return { abi: j.abi, bytecode: j.bytecode.object };
    }
  }
  return null;
}
const missing = [...(existsSync(ANVIL) ? [] : ['anvil']), ...NEEDED.filter((n) => !artifact(n))];
if (missing.length) console.warn(`launch.anvil.test: skipped, missing ${missing.join(', ')} (OMEGA_FORGE_OUT=${OUT_DIRS.join(':')})`);

/** A free local port from 8780–8899 (the ops range), never a fixed one. */
async function freePort(): Promise<number> {
  for (let p = 8780 + Math.floor(Math.random() * 100); p < 8900; p++) {
    const ok = await new Promise<boolean>((res) => {
      const s = netServer();
      s.once('error', () => res(false));
      s.listen(p, '127.0.0.1', () => s.close(() => res(true)));
    });
    if (ok) return p;
  }
  throw new Error('no free port in 8780–8899');
}

// Anvil dev account #0: a PUBLIC test account, unlocked on the local anvil only (no key is used here).
const ADMIN = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266' as Address;
const SENDER = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8' as Address;
const RECIPIENT = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc' as Address;
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' as Address;
const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const pid = (k: string) => keccak256(toHex(k));

describe.skipIf(missing.length > 0)('launch rehearsal on a local anvil: deployments file → indexer → API', () => {
  let anvil: ChildProcess;
  let pub: PublicClient;
  let wallet: WalletClient;
  let db: Db;
  let server: Server;
  let base: string;
  let dir: string;
  const c: Record<string, Address> = {};
  const txs: { step: number; nonce: number; hash: Hex; block: number; label: string; contractAddress: Address | null }[] = [];
  const abi = (n: string) => artifact(n)!.abi;

  async function send(hash: Hex, label: string) {
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`${label} reverted`);
    return r;
  }
  async function deploy(key: string, name: string, args: unknown[]) {
    const a = artifact(name)!;
    const tx = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args, account: ADMIN, chain: foundry });
    const r = await send(tx, `deploy ${name}`);
    c[key] = r.contractAddress!;
    txs.push({ step: txs.length, nonce: txs.length, hash: tx, block: Number(r.blockNumber), label: `deploy ${name}`, contractAddress: r.contractAddress! });
  }
  async function call(to: Address, name: string, fn: string, args: unknown[] = [], from: Address = ADMIN, value = 0n) {
    // Simulate first so a revert names its custom error instead of "reverted".
    await pub.simulateContract({ address: to, abi: abi(name), functionName: fn, args, account: from, value } as never);
    const tx = await wallet.writeContract({ address: to, abi: abi(name), functionName: fn, args, account: from, chain: foundry, value } as never);
    return send(tx, `${name}.${fn}`);
  }
  const read = <T>(to: Address, name: string, fn: string, args: unknown[] = []) => pub.readContract({ address: to, abi: abi(name), functionName: fn, args }) as Promise<T>;
  const rpc = (method: string, params: unknown[]) => pub.request({ method: method as never, params: params as never });

  beforeAll(async () => {
    const port = await freePort();
    anvil = spawn(ANVIL, ['--port', String(port), '--host', '127.0.0.1', '--silent'], { stdio: 'ignore' });
    const url = `http://127.0.0.1:${port}`;
    pub = createPublicClient({ chain: foundry, transport: http(url) }) as PublicClient;
    wallet = createWalletClient({ chain: foundry, transport: http(url) });
    for (let i = 0; i < 100; i++) {
      try {
        if ((await pub.getChainId()) === 31337) break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    expect(await pub.getChainId()).toBe(31337);

    // ---- deploy (same constructor shapes as contracts/script/DeployEconomicsLocal.s.sol + OmegaDeployBase)
    await deploy('assetRegistry', 'AssetRegistry', [ADMIN]);
    await deploy('feeCollector', 'FeeCollector', [ADMIN, c.assetRegistry]);
    await deploy('buybackReserve', 'BuybackReserve', [ADMIN]);
    await deploy('rewardDistributor', 'RewardDistributor', [ADMIN, 2n * 86_400n, 345_600n, 7n * 86_400n, 0n]);
    await deploy('teamTreasuryLedger', 'TeamTreasuryLedger', [ADMIN, 7n * 86_400n]);
    await deploy('revenueRouter', 'RevenueRouter', [c.feeCollector, c.buybackReserve, c.rewardDistributor, c.teamTreasuryLedger, 3600n]);
    await deploy('feeConfig', 'OmegaFeeConfig', [ADMIN, ZERO, ZERO, FEE_SCHEDULE.map((e) => pid(e.key)), FEE_SCHEDULE.map((e) => e.startingBps), []]);
    const payPid = keccak256(toHex('OMEGA_PAYMENTS_FEES'));
    await deploy('paymentsFeeSink', 'OmegaFeeSink', [c.feeCollector, payPid]);
    // Any contract with code stands in for the ERC-5564 announcer (public sends never call it).
    await deploy('transferFeeRouter', 'OmegaTransferFeeRouter', [c.feeConfig, c.paymentsFeeSink, c.assetRegistry]);
    // Not indexed (no public events the API reads): must be ignored by the loader.
    c.mldsaVerifier = c.assetRegistry!;

    for (const k of ['feeCollector', 'buybackReserve', 'rewardDistributor', 'teamTreasuryLedger'] as const) await call(c[k]!, k === 'feeCollector' ? 'FeeCollector' : k === 'buybackReserve' ? 'BuybackReserve' : k === 'rewardDistributor' ? 'RewardDistributor' : 'TeamTreasuryLedger', 'bindRouter', [c.revenueRouter]);
    // The buyback part ($LOCK market) is out of scope here (covered by pnpm e2e:economics): the reserve only
    // needs a bound executor to accept credits, so a stand-in address is bound.
    await call(c.buybackReserve!, 'BuybackReserve', 'bindExecutor', [RECIPIENT]);
    await call(c.assetRegistry!, 'AssetRegistry', 'grantRole', [await read(c.assetRegistry!, 'AssetRegistry', 'ASSET_MANAGER_ROLE'), ADMIN]);
    await call(c.assetRegistry!, 'AssetRegistry', 'listAsset', [NATIVE, 1, 7]);
    await call(c.feeCollector!, 'FeeCollector', 'grantRole', [await read(c.feeCollector!, 'FeeCollector', 'PRODUCT_MANAGER_ROLE'), ADMIN]);
    await call(c.feeCollector!, 'FeeCollector', 'registerProduct', [payPid, c.paymentsFeeSink, keccak256(toHex('payments'))]);

    // ---- fee governance: decrease (immediate), increase queued + applied, increase left open
    await call(c.feeConfig!, 'OmegaFeeConfig', 'setFee', [pid('SWAP_STANDARD'), 25]);
    await call(c.feeConfig!, 'OmegaFeeConfig', 'setFee', [pid('PUBLIC_SEND'), 20]);
    await rpc('evm_increaseTime', [48 * 3600 + 1]);
    await rpc('evm_mine', []);
    await call(c.feeConfig!, 'OmegaFeeConfig', 'applyFee', [pid('PUBLIC_SEND')], SENDER);
    await call(c.feeConfig!, 'OmegaFeeConfig', 'setFee', [pid('HOODLOCK_LOCK'), 40]);

    // ---- usage: a public send through Omega (0.20 % of 1 ETH), flush the sink, settle 40/50/10
    const now = (await pub.getBlock()).timestamp;
    await call(c.transferFeeRouter!, 'OmegaTransferFeeRouter', 'send', [ZERO, parseEther('1'), RECIPIENT, 20, now + 3600n], SENDER, parseEther('1'));
    const flush = await call(c.paymentsFeeSink!, 'OmegaFeeSink', 'flush', [NATIVE], SENDER);
    const received = flush.logs.find((l) => l.address.toLowerCase() === c.feeCollector!.toLowerCase());
    expect(received).toBeDefined();
    const key = received!.topics[1]! as Hex;
    await rpc('evm_increaseTime', [3601]);
    await rpc('evm_mine', []);
    await call(c.revenueRouter!, 'RevenueRouter', 'settle', [NATIVE, [key]], SENDER);
    await rpc('anvil_mine', ['0x50']); // anvil's finalized tag trails latest by 64 blocks

    // ---- the deployments file the founder downloads from /admin/deploy
    dir = mkdtempSync(join(tmpdir(), 'omega-launch-'));
    const file = join(dir, 'omega.json');
    const dep = DeploymentsFileSchema.parse({ format: 'omega-deployments/1', chainId: 31337, deployer: ADMIN, planHash: keccak256(toHex('local rehearsal')), configSha256: keccak256(toHex('cfg')), deployedAt: new Date().toISOString(), contracts: c, transactions: txs });
    writeFileSync(file, JSON.stringify(dep));

    db = openDb(':memory:');
    const env = loadEnv({ INDEXER_CHAIN_ID: '31337', INDEXER_OMEGA_DEPLOYMENTS: file });
    const res = await runIndexer({ db, rpc: viemRpc(pub), chainId: 31337, sources: sourcesForRun(env, db), cutoff: 'finalized' });
    expect(res.undecoded).toBe(0);
    server = createApiServer(db, { defaultChainId: 31337, rateLimitRps: 1000, rateLimitBurst: 1000, log: () => {} });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    if (server) await new Promise<void>((r) => server.close(() => r()));
    anvil?.kill('SIGTERM');
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;

  it('/v1/fees equals OmegaFeeConfig.feeBps / pendingFee read from the chain, row by row', async () => {
    const f = await get('/v1/fees?chain=31337');
    expect(f.source).toBe('onchain-events');
    expect(f.address).toBe(c.feeConfig!.toLowerCase());
    expect(f.rows).toHaveLength(FEE_SCHEDULE.length);
    for (const e of FEE_SCHEDULE) {
      const row = f.rows.find((r: any) => r.key === e.key);
      const bps = await read<number>(c.feeConfig!, 'OmegaFeeConfig', 'feeBps', [pid(e.key)]);
      const [pb, eta] = await read<readonly [number, bigint]>(c.feeConfig!, 'OmegaFeeConfig', 'pendingFee', [pid(e.key)]);
      expect([e.key, row.bps]).toEqual([e.key, Number(bps)]);
      expect([e.key, row.pending]).toEqual([e.key, eta === 0n ? null : { bps: Number(pb), eta: Number(eta) }]);
    }
    expect(f.rows.find((r: any) => r.key === 'SWAP_STANDARD').bps).toBe(25);
    expect(f.rows.find((r: any) => r.key === 'PUBLIC_SEND').bps).toBe(20);
    expect(f.rows.find((r: any) => r.key === 'HOODLOCK_LOCK').pending.bps).toBe(40);
    expect(f.timelockSeconds).toBe(Number(await read<bigint>(c.feeConfig!, 'OmegaFeeConfig', 'timelock')));
  });

  it('the fee taken by the send becomes a receipt and a 40/50/10 settlement in /v1/revenue/summary', async () => {
    const fee = (parseEther('1') * 20n) / 10_000n;
    const s = await get('/v1/revenue/summary?chain=31337');
    const eth = s.byAsset.find((a: any) => a.asset.assetId === `31337:${NATIVE}`);
    expect(eth.received).toBe(fee.toString());
    expect(eth.realized).toBe(fee.toString());
    expect(eth.pending).toBe('0');
    const split = BigInt(eth.allocated.hoodlock) + BigInt(eth.allocated.lockers) + BigInt(eth.allocated.team) + BigInt(eth.allocated.dust);
    expect(split).toBe(fee);
    expect(eth.allocated.hoodlock).toBe(((fee * 4000n) / 10_000n).toString());
    const r = await get('/v1/revenue/receipts?chain=31337');
    expect(r.items).toHaveLength(1);
    expect(r.items[0].status).toBe('settled');
    expect((await get('/v1/allocations?chain=31337')).items).toHaveLength(1);
  });

  it('/v1/activity and /v1/contracts reflect the deployment; the verifier key is not indexed', async () => {
    const a = await get('/v1/activity?chain=31337');
    expect(a.deployed).toBe(true);
    expect(a.feeWrappers).toEqual([{ productId: pid('PUBLIC_SEND'), key: 'PUBLIC_SEND', count: 1, fees: [{ asset: expect.objectContaining({ assetId: `31337:${NATIVE}` }), amount: ((parseEther('1') * 20n) / 10_000n).toString() }] }]);
    expect(a.feeSinks.flushes.count).toBe(1);
    const reg = await get('/v1/contracts');
    const names = reg.items.filter((i: any) => i.chainId === 31337).map((i: any) => i.name);
    expect(names).toEqual(expect.arrayContaining(['FeeCollector', 'RevenueRouter', 'OmegaFeeConfig', 'OmegaFeeSink', 'OmegaTransferFeeRouter', 'AssetRegistry']));
    const st = await get('/v1/status?chain=31337');
    expect(st.chains[0].lagBlocks).toBe('0');
  });
});
