/**
 * Launch readiness: the indexer picks Omega's own contracts from a deployments file (format omega-deployments/1, the
 * file the founder downloads from /admin/deploy), discovers vaults from the factory, and the public API serves the
 * fee table, activity and registry from those events. Before any deployment every endpoint answers with an honest
 * empty state. (Real contracts on a local anvil: launch.anvil.test.ts.)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { keccak256, toHex, type Abi, type Hex } from 'viem';
import { FEE_SCHEDULE } from '@omega/domain/fees';
import {
  openDb,
  runIndexer,
  FakeChain,
  loadEnv,
  sourcesForRun,
  omegaSources,
  omegaDeploymentFor,
  economicsDeploymentFrom,
  deploymentStartBlock,
  ECONOMICS_ABIS,
  type Db,
} from '@omega/indexer';
import type { DeploymentsFile } from '@omega/chain';
import { createApiServer } from './server.ts';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Hex;
const h32 = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const pid = (k: string) => keccak256(toHex(k));
const A = (x: unknown) => x as Abi;
const USDC = addr(0xd0);
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' as Hex;
const C = {
  feeConfig: addr(0xc1),
  feeCollector: addr(0xc2),
  revenueRouter: addr(0xc3),
  universalSwapAdapter: addr(0xc4),
  swapFeeAdapter: addr(0xc5),
  acrossFeeWrapper: addr(0xc6),
  transferFeeRouter: addr(0xc7),
  vaultFactory: addr(0xc8),
  paymentsFeeSink: addr(0xc9),
  mldsaVerifier: addr(0xca),
};
const VAULT = addr(0x7a017);

function deployments(chainId: number, startBlock: number): DeploymentsFile {
  return {
    format: 'omega-deployments/1',
    chainId,
    deployer: addr(0xde9),
    planHash: h32(0x91a),
    configSha256: h32(0xc0f),
    deployedAt: '2026-12-20T00:00:00Z',
    contracts: { ...C, eligibilityAdapter: '0x0000000000000000000000000000000000000000' },
    transactions: [
      { step: 0, nonce: 0, hash: h32(1), block: startBlock + 1, label: 'deploy', contractAddress: C.feeConfig },
      { step: 1, nonce: 1, hash: h32(2), block: startBlock, label: 'deploy', contractAddress: C.feeCollector },
    ],
  };
}

describe('deployments file → indexer sources', () => {
  it('maps every indexed key, skips zero addresses and non-indexed keys, starts at the first deployment block', () => {
    const f = deployments(31337, 7);
    const s = omegaSources(f);
    expect(deploymentStartBlock(f)).toBe(7n);
    expect(s.map((x) => x.contract).sort()).toEqual(
      ['FeeCollector', 'OmegaAcrossFeeWrapper', 'OmegaFeeConfig', 'OmegaFeeSink', 'OmegaSwapFeeAdapter', 'OmegaTransferFeeRouter', 'OmegaUniversalSwapAdapter', 'OmegaVaultFactory', 'RevenueRouter'].sort(),
    );
    expect(s.every((x) => x.startBlock === 7n && x.kind === 'economics' && x.address === x.address.toLowerCase())).toBe(true);
    expect(s.some((x) => x.address === C.mldsaVerifier)).toBe(false);
    expect(economicsDeploymentFrom(f).contracts).toEqual({ FeeCollector: C.feeCollector, RevenueRouter: C.revenueRouter });
  });

  it("'auto' uses the generated loader: the live 4663 deployment, every indexed key from the first deploy block; 'off' disables", () => {
    const live = omegaDeploymentFor({ INDEXER_OMEGA_DEPLOYMENTS: 'auto' }, 4663);
    expect(live?.planHash).toBe('0xe5ce27c7853d8604256c63ce885e3f6264ed5379b3997e123ae96f2e0d6ea1e9');
    expect(omegaDeploymentFor({ INDEXER_OMEGA_DEPLOYMENTS: 'off' }, 4663)).toBeNull();
    // No other public chain has a deployment.
    expect(omegaDeploymentFor({ INDEXER_OMEGA_DEPLOYMENTS: 'auto' }, 46630)).toBeNull();
    const env = loadEnv({ INDEXER_CHAIN_ID: '4663' });
    const srcs = sourcesForRun(env, null);
    expect(srcs[0]!.contract).toBe('RobinhoodLocker');
    const omega = srcs.filter((x) => x.kind === 'economics');
    // 19 core contracts minus the 3 that emit nothing the API reads (ML-DSA verifier, Pons venue, pool registry), plus the swap router add-on, the second vault factory, the Relay fee wrapper and the buyback executor and burn checker.
    expect(omega).toHaveLength(21);
    expect(omega.find((x) => x.address === "0x87fac6d157bbbfa79ff2eaa1e09122e4cbb1058b")?.contract).toBe("OmegaUniversalSwapAdapter");
    expect(omega.every((x) => x.startBlock === 138842158n && x.chainId === 4663)).toBe(true);
    expect(omega.find((x) => x.contract === 'OmegaFeeConfig')?.address).toBe('0x63380b032f05cfe174beb0e70c843870c8f67ad2');
    expect(omega.find((x) => x.contract === 'FeeCollector')?.address).toBe('0x94a4c869f80da278305d91d6d46985e10a89cd82');
    expect(omega.find((x) => x.contract === 'OmegaVaultFactory')?.address).toBe('0x7f9886a33174c28678ada1aac27cb648c80aa331');
    expect(omega.filter((x) => x.contract === 'OmegaFeeSink')).toHaveLength(3);
    // The buyback add-on is indexed; the rewards eligibility adapter (Plan B) is not deployed yet and never becomes a source.
    for (const c of ['BuybackExecutor', 'BurnVerifier']) expect(omega.some((x) => x.contract === c)).toBe(true);
    expect(omega.some((x) => (x.contract as string) === 'HoodLockEligibilityAdapter')).toBe(false);
    expect(sourcesForRun(loadEnv({ INDEXER_CHAIN_ID: '4663', INDEXER_OMEGA_DEPLOYMENTS: 'off' }), null).map((x) => x.contract)).toEqual(['RobinhoodLocker']);
  });

  it('refuses a deployments file for another chain', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omega-dep-'));
    const p = join(dir, 'omega.json');
    writeFileSync(p, JSON.stringify(deployments(4663, 1)));
    expect(() => omegaDeploymentFor({ INDEXER_OMEGA_DEPLOYMENTS: p }, 31337)).toThrow(/chain 4663/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('before deployment: honest empty states (chain 46630, which has no deployment)', () => {
  let db: Db;
  let server: Server;
  let base: string;
  beforeAll(async () => {
    db = openDb(':memory:');
    server = createApiServer(db, { defaultChainId: 46630, chains: [46630, 4663], rateLimitRps: 1000, rateLimitBurst: 1000, log: () => {} });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;

  it('/v1/fees: approved starting values, labelled, nothing charged', async () => {
    const f = await get('/v1/fees?chain=46630');
    expect(f.source).toBe('approved-defaults');
    expect(f.charged).toBe(false);
    expect(f.address).toBeNull();
    expect(f.rows.map((r: any) => [r.key, r.bps])).toEqual(FEE_SCHEDULE.map((e) => [e.key, e.startingBps]));
    expect(f.rows.every((r: any) => r.pending === null)).toBe(true);
  });

  it('/v1/activity, /v1/revenue/summary, /v1/contracts, /v1/status: empty, not deployed, no lag claimed', async () => {
    const a = await get('/v1/activity?chain=46630');
    expect(a.deployed).toBe(false);
    expect(a.swaps.universal.count).toBe(0);
    expect(a.vaults.created).toBe(0);
    expect((await get('/v1/revenue/summary?chain=46630')).byAsset).toEqual([]);
    const c = await get('/v1/contracts');
    expect(c.items.filter((i: any) => i.chainId === 46630 && i.owner === 'Omega').length).toBeGreaterThan(0);
    expect(c.items.filter((i: any) => i.chainId === 46630 && i.owner === 'Omega').every((i: any) => i.status === 'not deployed' && i.address === null)).toBe(true);
    const s = await get('/v1/status?chain=46630');
    expect(s.chains[0].lagBlocks).toBeNull();
  });
});

describe('live 4663 deployment, before the indexer has read it: deployed, charging, nothing invented', () => {
  let db: Db;
  let server: Server;
  let base: string;
  beforeAll(async () => {
    db = openDb(':memory:');
    server = createApiServer(db, { defaultChainId: 4663, rateLimitRps: 1000, rateLimitBurst: 1000, log: () => {} });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;

  it('/v1/fees: the deployed contract and the rates it was deployed with; add-ons are not listed', async () => {
    const f = await get('/v1/fees?chain=4663');
    expect(f.source).toBe('deployment-start');
    expect(f.charged).toBe(true);
    expect(f.address).toBe('0x63380b032f05cfe174beb0e70c843870c8f67ad2');
    expect(f.note).not.toMatch(/not deployed/i);
    const core = FEE_SCHEDULE.filter((e) => !e.addOn);
    expect(f.rows.map((r: any) => [r.key, r.bps])).toEqual(core.map((e) => [e.key, e.startingBps]));
    expect(f.rows.some((r: any) => r.key === 'BRIDGE_XCHAIN')).toBe(false);
  });

  it('/v1/contracts lists the 51 deployed addresses (no zero addresses), /v1/activity says deployed, revenue empty, no lag claimed', async () => {
    const c = await get('/v1/contracts');
    expect(c.note).toMatch(/deployed on chain 4663/);
    const mine = c.items.filter((i: any) => i.chainId === 4663 && i.owner === 'Omega');
    expect(mine).toHaveLength(51); // agent wallet factory v1 + v2 + 1 rewards + 19 core + 3 swap router + 17 privacy add-on + 2 second vault factory + 4 Relay fee + 3 buyback
    expect(mine.every((i: any) => i.status === 'deployed' && /^0x[0-9a-f]{40}$/.test(i.address) && i.address !== '0x0000000000000000000000000000000000000000')).toBe(true);
    expect(mine.every((i: any) => i.planHash === '0xe5ce27c7853d8604256c63ce885e3f6264ed5379b3997e123ae96f2e0d6ea1e9')).toBe(true);
    expect(mine.find((i: any) => i.key === 'feeCollector').address).toBe('0x94a4c869f80da278305d91d6d46985e10a89cd82');
    expect(mine.find((i: any) => i.key === 'buybackExecutor').address).toBe('0xaa22377df1b3d715721e63a7213876ac79917af6');
    expect(mine.find((i: any) => i.key === 'eligibilityAdapter').address).toBe('0x7bef6f9788d7a5c14b8c03c09d3b4dfea30aca05');
    expect(mine.find((i: any) => i.key === 'privacyPoolRegistry').address).toBe('0x45febfae74530c2ac1bf13e59e1dd10de5e22622');
    const a = await get('/v1/activity?chain=4663');
    expect(a.deployed).toBe(true);
    expect(a.swaps.universal.count).toBe(0);
    expect((await get('/v1/revenue/summary?chain=4663')).byAsset).toEqual([]);
    expect((await get('/v1/status?chain=4663')).chains[0].lagBlocks).toBeNull();
  });
});

describe('after deployment: fee table, activity, vault discovery from indexed events', () => {
  let db: Db;
  let server: Server;
  let base: string;
  let dir: string;
  const chain = new FakeChain(31337, 1_800_000_000n, 2n);
  const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;

  beforeAll(async () => {
    db = openDb(':memory:');
    dir = mkdtempSync(join(tmpdir(), 'omega-dep-'));
    const file = join(dir, 'omega.json');
    chain.mine(4);
    writeFileSync(file, JSON.stringify(deployments(31337, 5)));
    const env = loadEnv({ INDEXER_CHAIN_ID: '31337', INDEXER_OMEGA_DEPLOYMENTS: file, OMEGA_DB_PATH: ':memory:' });
    const fc = A(ECONOMICS_ABIS.OmegaFeeConfig);
    // Constructor: one FeeSet per initial product (OmegaFeeConfig.sol), timelock 48 h.
    chain.mineWithLogs([
      { address: C.feeConfig, abi: fc, eventName: 'TimelockSet', args: { oldDelay: 0n, newDelay: 172_800n } },
      ...FEE_SCHEDULE.map((e) => ({ address: C.feeConfig, abi: fc, eventName: 'FeeSet', args: { product: pid(e.key), oldBps: 0, newBps: e.startingBps } })),
      { address: C.feeConfig, abi: fc, eventName: 'StableAdded', args: { token: USDC } },
    ]);
    const t0 = chain.blocks[chain.blocks.length - 1]!.timestamp;
    chain.mineWithLogs([
      { address: C.feeConfig, abi: fc, eventName: 'FeeSet', args: { product: pid('SWAP_STANDARD'), oldBps: 30, newBps: 25 } },
      { address: C.feeConfig, abi: fc, eventName: 'FeeIncreaseQueued', args: { product: pid('PUBLIC_SEND'), currentBps: 0, newBps: 20, eta: t0 + 172_800n } },
      { address: C.feeConfig, abi: fc, eventName: 'FeeIncreaseQueued', args: { product: pid('VAULT_CREATE'), currentBps: 0, newBps: 5, eta: t0 + 172_800n } },
      { address: C.feeConfig, abi: fc, eventName: 'FeeIncreaseQueued', args: { product: pid('HOODLOCK_LOCK'), currentBps: 10, newBps: 40, eta: t0 + 172_800n } },
    ]);
    chain.mineWithLogs(
      [
        { address: C.feeConfig, abi: fc, eventName: 'FeeSet', args: { product: pid('PUBLIC_SEND'), oldBps: 0, newBps: 20 } },
        { address: C.feeConfig, abi: fc, eventName: 'FeeChangeCancelled', args: { product: pid('VAULT_CREATE'), bps: 5, eta: t0 + 172_800n } },
      ],
      t0 + 172_900n,
    );
    chain.mineWithLogs([
      { address: C.universalSwapAdapter, abi: A(ECONOMICS_ABIS.OmegaUniversalSwapAdapter), eventName: 'UniversalSwapExecuted', args: { quoteHash: h32(0x51), receiptId: h32(0x52), user: addr(0xa1), tokenIn: NATIVE, tokenOut: USDC, amountIn: 10n ** 18n, feeToken: USDC, feeAmount: 7_500n, amountOut: 2_500_000_000n, recipient: addr(0xa1) } },
      { address: C.swapFeeAdapter, abi: A(ECONOMICS_ABIS.OmegaSwapFeeAdapter), eventName: 'SwapExecuted', args: { quoteHash: h32(0x53), receiptId: h32(0x54), router: addr(0x99), tokenIn: USDC, tokenOut: NATIVE, amountIn: 1_000_000n, feeAmount: 2_500n, amountOut: 10n ** 15n, recipient: addr(0xa2) } },
      { address: C.transferFeeRouter, abi: A(ECONOMICS_ABIS.OmegaTransferFeeRouter), eventName: 'OmegaFeeTaken', args: { product: pid('PUBLIC_SEND'), payer: addr(0xa3), asset: NATIVE, grossAmount: 10n ** 18n, fee: 2n * 10n ** 15n, bps: 20 } },
      { address: C.acrossFeeWrapper, abi: A(ECONOMICS_ABIS.OmegaAcrossFeeWrapper), eventName: 'OmegaFeeTaken', args: { product: pid('BRIDGE_ACROSS'), payer: addr(0xa4), asset: USDC, grossAmount: 5_000_000n, fee: 5_000n, bps: 10 } },
      { address: C.paymentsFeeSink, abi: A(ECONOMICS_ABIS.OmegaFeeSink), eventName: 'Flushed', args: { asset: NATIVE, amount: 2n * 10n ** 15n, receiptId: h32(0x55), key: h32(0x56) } },
      { address: C.vaultFactory, abi: A(ECONOMICS_ABIS.OmegaVaultFactory), eventName: 'VaultCreated', args: { vault: VAULT, deviceKeyHash: h32(0x57), recoveryKeyHash: h32(0x58), recoveryDelay: 604_800n } },
    ]);
    // The vault's own events, in a later block: only indexed once the vault is discovered.
    chain.mineWithLogs([{ address: VAULT, abi: A(ECONOMICS_ABIS.OmegaVault), eventName: 'Deposited', args: { from: addr(0xa5), asset: NATIVE, amountSent: 10n ** 17n, amountReceived: 10n ** 17n } }]);
    chain.mine(2);

    const run = () => runIndexer({ db, rpc: chain, chainId: 31337, sources: sourcesForRun(env, db), cutoff: 'latest' });
    await run();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM events WHERE contract = 'OmegaVault'`).get()).toEqual({ n: 0 });
    await run(); // discovers the vault from VaultCreated and backfills it from its creation block
    server = createApiServer(db, { defaultChainId: 31337, rateLimitRps: 1000, rateLimitBurst: 1000, log: () => {} });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('/v1/fees replays OmegaFeeConfig: decrease at once, applied increase, cancelled increase, open increase', async () => {
    const f = await get('/v1/fees?chain=31337');
    expect(f.source).toBe('onchain-events');
    expect(f.charged).toBe(true);
    expect(f.address).toBe(C.feeConfig);
    expect(f.timelockSeconds).toBe(172_800);
    expect(f.stables).toEqual([USDC]);
    const row = (k: string) => f.rows.find((r: any) => r.key === k);
    expect(row('SWAP_STANDARD')).toMatchObject({ bps: 25, pending: null });
    expect(row('PUBLIC_SEND')).toMatchObject({ bps: 20, pending: null });
    expect(row('VAULT_CREATE')).toMatchObject({ bps: 0, pending: null });
    expect(row('HOODLOCK_LOCK').bps).toBe(10);
    expect(row('HOODLOCK_LOCK').pending.bps).toBe(40);
    expect(f.rows).toHaveLength(FEE_SCHEDULE.length);
    expect(f.lastChange.txHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('/v1/activity aggregates swaps, fee wrappers, sink flushes and vaults without listing users', async () => {
    const a = await get('/v1/activity?chain=31337');
    expect(a.deployed).toBe(true);
    expect(a.swaps.universal.count).toBe(1);
    expect(a.swaps.universal.byAsset[0]).toMatchObject({ amount: '7500', count: 1 });
    expect(a.swaps.v3.byAsset[0].amount).toBe('2500');
    expect(a.feeWrappers.map((w: any) => [w.key, w.count])).toEqual(
      [
        ['PUBLIC_SEND', 1],
        ['BRIDGE_ACROSS', 1],
      ].sort((x, y) => (pid(x[0] as string) < pid(y[0] as string) ? -1 : 1)),
    );
    expect(a.feeSinks.flushes.count).toBe(1);
    expect(a.vaults).toEqual({ created: 1, deposits: 1, authorizedActions: 0, recoveriesFinalized: 0 });
    const text = JSON.stringify(a);
    for (const user of [addr(0xa1), addr(0xa2), addr(0xa3), addr(0xa4), addr(0xa5)]) expect(text).not.toContain(user);
  });

  it('/v1/contracts lists the indexed sources; vaults are not listed one by one', async () => {
    const c = await get('/v1/contracts');
    const local = c.items.filter((i: any) => i.chainId === 31337);
    expect(local.map((i: any) => i.name)).toContain('OmegaFeeConfig');
    expect(local.some((i: any) => i.name === 'OmegaVault')).toBe(false);
    expect(local.every((i: any) => i.indexed === true)).toBe(true);
  });
});
