/**
 * LOCAL ANVIL END-TO-END (writes only to a throwaway anvil on 127.0.0.1; refuses anything else).
 *
 *   node services/settlement/e2e/economics.e2e.ts        (or: pnpm e2e:economics)
 *
 * 1. start ~/.foundry/bin/anvil on a random port
 * 2. deploy economics + RobinhoodLocker copy with contracts/script/DeployEconomicsLocal.s.sol (forge script --broadcast,
 *    anvil default dev key #0 — a publicly known test key, LOCAL ONLY)
 * 3. generate HoodLock locks (incl. ownership transfer, extend, non-OMEGA lock) and fees (ERC-20 + native, refund,
 *    settlement into 40/50/10)
 * 4. index everything (finalized cutoff), reconcile contract views vs indexed events (expect 0 discrepancies), and show
 *    that a tampered index is detected
 * 5. compute the epoch snapshot, check every leaf against RewardDistributor.leafHash onchain, proposeRoot, wait the
 *    challenge window, claim with proof (succeeds), claim again (fails: AlreadyClaimed), claim a wrong amount (fails:
 *    InvalidProof); re-index + reconcile again
 * 6. buyback with the delayed configuration (red-team RT-06/RT-07): the deploy script only SCHEDULES the market (with a
 *    reference v3 pool), the batch cap and the keeper grant; executing them before the 2-day delay fails (NotReady);
 *    after the delay they execute, a 1-wei keeper quote reverts on the TWAP floor (BelowTwapFloor) and an honest
 *    quote buys $LOCK into the BurnVerifier. Reconciliation then covers the reserve release and the purchase.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, getContractAddress, parseEther, keccak256, toHex, type Hex, type PublicClient, type Abi } from 'viem';
import { foundry } from 'viem/chains';
import { HOODLOCK_ABI } from '@omega/chain';
import {
  openDb,
  runIndexer,
  viemRpc,
  economicsSources,
  hoodlockSource,
  EconomicsDeployment,
  queryEvents,
  FeeCollector_ABI,
  RevenueRouter_ABI,
  RewardDistributor_ABI,
  AssetRegistry_ABI,
  jsonReplacer,
} from '@omega/indexer';
import { computeEpoch, runReconciliation, epochAt, epochStart, epochEnd, verifyProof, NATIVE, DEFAULT_EPOCH_ORIGIN, DEFAULT_EPOCH_LENGTH, type SettlementConfig } from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../../..');
const FOUNDRY = join(homedir(), '.foundry/bin');
// Anvil's default dev account #0 — public test key, valid ONLY on a local anvil.
const ANVIL_KEY0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ACCTS = ['0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266', '0x70997970c51812dc3a010c7d01b50e0d17dc79c8', '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc', '0x90f79bf6eb2c4f870365e785982e1f101e93b906', '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65', '0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc'] as const;
const [ADMIN, ADAPTER, PUBLISHER, U1, U2, U3] = ACCTS as unknown as [Hex, Hex, Hex, Hex, Hex, Hex];

const results: { step: string; ok: boolean; detail?: unknown }[] = [];
function check(step: string, ok: boolean, detail?: unknown) {
  results.push({ step, ok, ...(detail !== undefined ? { detail } : {}) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${step}${detail !== undefined ? '  ' + JSON.stringify(detail, jsonReplacer) : ''}`);
  if (!ok) throw new Error(`e2e check failed: ${step}`);
}

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });
}

const artifact = (name: string) => JSON.parse(readFileSync(join(root, 'contracts/out', `${name}.sol`, `${name}.json`), 'utf8')).abi as Abi;

async function main() {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  let anvil: ChildProcess | undefined;
  const broadcastDir = join(root, 'contracts/broadcast');
  const hadBroadcast = existsSync(broadcastDir);
  const tmp = mkdtempSync(join(tmpdir(), 'omega-e2e-'));
  try {
    anvil = spawn(join(FOUNDRY, 'anvil'), ['--port', String(port), '--host', '127.0.0.1', '--silent', '--chain-id', '31337'], { stdio: 'ignore' });
    const pc = createPublicClient({ chain: foundry, transport: http(url) }) as PublicClient;
    for (let i = 0; ; i++) {
      try {
        if ((await pc.getChainId()) === 31337) break;
      } catch {
        if (i > 100) throw new Error('anvil did not start');
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    check('anvil started on random port, chain 31337, 127.0.0.1 only', true, { port });
    const rpc = (method: string, params: unknown[] = []) => pc.request({ method: method as never, params: params as never });
    const wc = createWalletClient({ chain: foundry, transport: http(url) });
    const send = async (from: Hex, address: Hex, abi: Abi, functionName: string, args: unknown[] = [], value?: bigint) => {
      const hash = await wc.writeContract({ account: from, address, abi, functionName, args, ...(value !== undefined ? { value } : {}), chain: foundry } as never);
      const r = await pc.waitForTransactionReceipt({ hash });
      if (r.status !== 'success') throw new Error(`${functionName} reverted`);
      return r;
    };
    const at = async (t: bigint) => {
      await rpc('evm_setNextBlockTimestamp', [Number(t)]);
    };

    // ---- deploy (forge script, anvil key #0)
    const out = execFileSync(join(FOUNDRY, 'forge'), ['script', 'script/DeployEconomicsLocal.s.sol', '--broadcast', '--rpc-url', url, '--private-key', ANVIL_KEY0], { cwd: join(root, 'contracts'), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const logged = Object.fromEntries([...out.matchAll(/^\s+(\w+) (0x[0-9a-fA-F]{40})$/gm)].map((m) => [m[1]!, m[2]!.toLowerCase() as Hex]));
    // Nonce order in DeployEconomicsLocal: usdc, lock, omega, market, locker, registry, collector, reserve, distributor,
    // team, router, burnVerifier, executor, eligibility, buyback reference pool (MockV3OraclePool).
    const order = ['MockUSDC', 'MockLOCK', 'TestOMEGA', 'MockMarketAdapter', 'RobinhoodLocker', 'AssetRegistry', 'FeeCollector', 'BuybackReserve', 'RewardDistributor', 'TeamTreasuryLedger', 'RevenueRouter', 'BurnVerifier', 'BuybackExecutor', 'HoodLockEligibilityAdapter', 'MockV3OraclePool'];
    const A = Object.fromEntries(order.map((n, i) => [n, getContractAddress({ from: ADMIN, nonce: BigInt(i) }).toLowerCase() as Hex])) as Record<string, Hex>;
    const mismatch = ['AssetRegistry', 'FeeCollector', 'RevenueRouter', 'BuybackReserve', 'BuybackExecutor', 'BurnVerifier', 'RewardDistributor', 'TeamTreasuryLedger', 'HoodLockEligibilityAdapter', 'MockV3OraclePool'].filter((n) => logged[n] !== A[n]);
    check('forge script deployed economics + RobinhoodLocker copy; addresses match logged output', mismatch.length === 0, { FeeCollector: A.FeeCollector, RewardDistributor: A.RewardDistributor, RobinhoodLocker: A.RobinhoodLocker });

    const erc20 = artifact('MockERC20');
    const locker = artifact('RobinhoodLocker');
    const bxAbi = artifact('BuybackExecutor');
    // Anvil default dev account #8 (public test key, LOCAL ONLY): the keeper scheduled by the deploy script.
    const KEEPER = '0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f' as Hex;
    const TWAP_WINDOW = 1800;
    const BATCH_CAP = 1_000_000_000n; // 1,000 tUSDC, as scheduled by the deploy script
    const revertName = (e: Error) => (e.message.match(/(NotReady|BelowTwapFloor|MarketNotApproved|NotScheduled|MissingRole|KeeperGrantIsDelayed)/)?.[1] ?? e.message.slice(0, 160));
    const marketArgs = [A.MockMarketAdapter, A.MockUSDC, A.MockV3OraclePool, TWAP_WINDOW] as const;
    const mOp = (await pc.readContract({ address: A.BuybackExecutor!, abi: bxAbi, functionName: 'marketOpId', args: [...marketArgs] })) as Hex;
    const readyAt = (await pc.readContract({ address: A.BuybackExecutor!, abi: bxAbi, functionName: 'opReadyAt', args: [mOp] })) as bigint;
    const early = await pc.simulateContract({ account: ADMIN, address: A.BuybackExecutor!, abi: bxAbi, functionName: 'executeMarket', args: [...marketArgs] }).then(
      () => 'succeeded',
      (e: Error) => revertName(e),
    );
    const instantKeeper = await pc.simulateContract({ account: ADMIN, address: A.BuybackExecutor!, abi: bxAbi, functionName: 'grantRole', args: [keccak256(toHex('KEEPER_ROLE')), KEEPER] }).then(
      () => 'succeeded',
      (e: Error) => revertName(e),
    );
    check('buyback market only scheduled at deploy: execute before the delay fails (NotReady), instant keeper grant fails', readyAt > 0n && early === 'NotReady' && instantKeeper === 'KeeperGrantIsDelayed', { readyAt, early, instantKeeper });
    const usdc = A.MockUSDC!;
    const omega = A.TestOMEGA!;

    // ---- roles: product manager (admin), product adapter (acct1), root publisher (acct2)
    const fcAbi = FeeCollector_ABI as unknown as Abi;
    const rdAbi = RewardDistributor_ABI as unknown as Abi;
    await send(ADMIN, A.FeeCollector!, fcAbi, 'grantRole', [keccak256(toHex('PRODUCT_MANAGER_ROLE')), ADMIN]);
    const PRODUCT = keccak256(toHex('omega.swap.v0'));
    await send(ADMIN, A.FeeCollector!, fcAbi, 'registerProduct', [PRODUCT, ADAPTER, keccak256(toHex('methodology v0 (test)'))]);
    await send(ADMIN, A.RewardDistributor!, rdAbi, 'grantRole', [keccak256(toHex('ROOT_PUBLISHER_ROLE')), PUBLISHER]);
    // proposeRoot requires at least one guardian. Anvil dev account #6:
    // it only holds the role here and never sends a transaction.
    await send(ADMIN, A.RewardDistributor!, rdAbi, 'grantRole', [keccak256(toHex('ROOT_GUARDIAN_ROLE')), '0x976ea74026e726554db657fa54763abd0c3a0aa9']);
    const isFee = await pc.readContract({ address: A.AssetRegistry!, abi: AssetRegistry_ABI as unknown as Abi, functionName: 'isFeeAsset', args: [usdc] });
    check('roles granted; product registered; tUSDC listed as fee asset', isFee === true);

    // ---- epoch timeline: start of the next epoch
    const policy = { epochOrigin: DEFAULT_EPOCH_ORIGIN, epochLength: DEFAULT_EPOCH_LENGTH };
    const now = (await pc.getBlock()).timestamp;
    const E = epochAt(policy, now) + 1n;
    const S = epochStart(policy, E);
    const END = epochEnd(policy, E);
    const DAY = 86_400n;

    // ---- HoodLock activity (local copy)
    for (const u of [U1, U2, U3]) {
      await send(ADMIN, omega, erc20, 'mint', [u, 10n ** 24n]);
      await send(u, omega, erc20, 'approve', [A.RobinhoodLocker, 2n ** 255n]);
    }
    await send(ADMIN, usdc, erc20, 'mint', [U3, 10n ** 12n]);
    await send(U3, usdc, erc20, 'approve', [A.RobinhoodLocker, 2n ** 255n]);
    const FEE = parseEther('0.005');
    await at(S + 60n);
    await send(U1, A.RobinhoodLocker!, locker, 'lock', [omega, 1000n * 10n ** 18n, END + 30n * DAY], FEE); // id 0
    await at(S + 120n);
    await send(U2, A.RobinhoodLocker!, locker, 'lock', [omega, 3000n * 10n ** 18n, END + 60n * DAY], FEE); // id 1
    await at(S + 180n);
    await send(U3, A.RobinhoodLocker!, locker, 'lock', [usdc, 5n * 10n ** 6n, END + 60n * DAY], FEE); // id 2 (not $OMEGA → ineligible)
    await at(S + 3n * DAY);
    await send(U2, A.RobinhoodLocker!, locker, 'transferLockOwnership', [1n, U3]); // mid-epoch transfer
    await at(S + 4n * DAY);
    await send(U1, A.RobinhoodLocker!, locker, 'extend', [0n, END + 90n * DAY]); // prospective, no effect this epoch

    // ---- fees (adapter = acct1): 3 × tUSDC + 1 native, refund one, settle after delay
    await send(ADMIN, usdc, erc20, 'mint', [ADAPTER, 10n ** 12n]);
    await send(ADAPTER, usdc, erc20, 'approve', [A.FeeCollector, 2n ** 255n]);
    const keys: Hex[] = [];
    let t = S + 4n * DAY;
    for (const [i, amt] of [1_000_001n, 2_000_000n, 333_333n].entries()) {
      await at((t += 600n));
      const rid = keccak256(toHex(`receipt-${i}`));
      await send(ADAPTER, A.FeeCollector!, fcAbi, 'collect', [PRODUCT, rid, usdc, amt]);
      keys.push(keccak256(`0x${PRODUCT.slice(2)}${rid.slice(2)}` as Hex));
    }
    await at((t += 600n));
    await send(ADAPTER, A.FeeCollector!, fcAbi, 'collect', [PRODUCT, keccak256(toHex('receipt-dup')), usdc, 5n]);
    await send(ADAPTER, A.FeeCollector!, fcAbi, 'collect', [PRODUCT, keccak256(toHex('receipt-dup')), usdc, 5n]); // idempotent retry
    const nativeRid = keccak256(toHex('receipt-native'));
    await send(ADAPTER, A.FeeCollector!, fcAbi, 'collect', [PRODUCT, nativeRid, NATIVE, parseEther('0.01')], parseEther('0.01'));
    const refundKey = keccak256(`0x${PRODUCT.slice(2)}${keccak256(toHex('receipt-dup')).slice(2)}` as Hex);
    await send(ADAPTER, A.FeeCollector!, fcAbi, 'refund', [refundKey, ADAPTER]);
    await at((t += 2n * 3600n)); // past SETTLEMENT_DELAY (1 h)
    await send(U1, A.RevenueRouter!, RevenueRouter_ABI as unknown as Abi, 'settle', [usdc, keys]); // permissionless
    await send(U1, A.RevenueRouter!, RevenueRouter_ABI as unknown as Abi, 'settle', [NATIVE, [keccak256(`0x${PRODUCT.slice(2)}${nativeRid.slice(2)}` as Hex)]]);
    const funded = (await pc.readContract({ address: A.RewardDistributor!, abi: rdAbi, functionName: 'funding', args: [E, usdc] })) as bigint;
    check('fees collected, duplicate ignored, refund, settled 40/50/10 into epoch E', funded === ((1_000_001n + 2_000_000n + 333_333n) * 5000n) / 10000n, { epoch: E, rewardsFundingUsdc: funded });

    // ---- buyback after the configuration delay (RT-06/RT-07)
    if ((await pc.getBlock()).timestamp < readyAt) await at(readyAt);
    await send(ADMIN, A.BuybackExecutor!, bxAbi, 'executeMarket', [...marketArgs]);
    await send(ADMIN, A.BuybackExecutor!, bxAbi, 'executeBatchCapIncrease', [usdc, BATCH_CAP]);
    await send(ADMIN, A.BuybackExecutor!, bxAbi, 'executeKeeperGrant', [KEEPER]);
    const nowTs = (await pc.getBlock()).timestamp;
    const amountIn = 100_000n;
    const quote = (quotedOut: bigint, minOut: bigint) => ({ adapter: A.MockMarketAdapter!, assetIn: usdc, amountIn, quotedOut, minOut, issuedAt: nowTs, expiry: nowTs + 300n });
    const [twapOut, twapFloor] = (await pc.readContract({ address: A.BuybackExecutor!, abi: bxAbi, functionName: 'twapFloor', args: [A.MockMarketAdapter, usdc, amountIn] })) as [bigint, bigint];
    const fake = await pc.simulateContract({ account: KEEPER, address: A.BuybackExecutor!, abi: bxAbi, functionName: 'executeBuyback', args: [quote(1n, 1n)] }).then(
      () => 'succeeded',
      (e: Error) => revertName(e),
    );
    check('delayed config executed; a 1-wei keeper quote reverts on the TWAP floor', fake === 'BelowTwapFloor', { twapOut, twapFloor, fake });
    await send(KEEPER, A.BuybackExecutor!, bxAbi, 'executeBuyback', [quote(amountIn, amountIn)]);
    const purchased = (await pc.readContract({ address: A.BuybackExecutor!, abi: bxAbi, functionName: 'totalLockPurchased' })) as bigint;
    check('honest buyback above the TWAP floor buys $LOCK into the BurnVerifier', purchased === amountIn && purchased >= twapFloor, { purchased });

    // ---- close the epoch, make it final
    await at(END + 2n * 3600n);
    await rpc('anvil_mine', [toHex(80)]);

    // ---- index (finalized cutoff)
    const deployment = EconomicsDeployment.parse({
      chainId: 31337,
      startBlock: 0,
      contracts: { AssetRegistry: A.AssetRegistry, FeeCollector: A.FeeCollector, RevenueRouter: A.RevenueRouter, BuybackReserve: A.BuybackReserve, BuybackExecutor: A.BuybackExecutor, BurnVerifier: A.BurnVerifier, RewardDistributor: A.RewardDistributor, TeamTreasuryLedger: A.TeamTreasuryLedger },
    });
    writeFileSync(join(tmp, 'economics.json'), JSON.stringify(deployment, jsonReplacer, 2));
    const db = openDb(join(tmp, 'omega.sqlite'));
    const sources = [hoodlockSource(31337, A.RobinhoodLocker!, 0n), ...economicsSources(deployment)];
    const ir = await runIndexer({ db, rpc: viemRpc(pc), chainId: 31337, sources, cutoff: 'finalized', pageSize: 50n });
    const fin = (await pc.getBlock({ blockTag: 'finalized' })).number;
    check('indexed to the finalized block', ir.complete && ir.scannedTo === fin, { head: ir.head, inserted: ir.inserted, pages: ir.pages, finalized: fin, latest: await pc.getBlockNumber() });
    const locks = queryEvents(db, { chainId: 31337, contract: 'RobinhoodLocker' }).map((e) => e.name);
    check('HoodLock events indexed (3 Locked, 1 transfer, 1 extend)', locks.filter((n) => n === 'Locked').length === 3 && locks.includes('LockOwnershipTransferred') && locks.includes('Extended'), locks);
    const dup = queryEvents(db, { chainId: 31337, contract: 'FeeCollector', names: ['DuplicateReceiptIgnored'] }).length;
    check('duplicate receipt recorded as DuplicateReceiptIgnored (never double counted)', dup === 1);
    const again = await runIndexer({ db, rpc: viemRpc(pc), chainId: 31337, sources, cutoff: 'finalized' });
    check('re-run is idempotent (0 new rows)', again.inserted === 0);

    // ---- reconciliation
    const d1 = await runReconciliation(db, pc, deployment, fin);
    check('reconciliation: contract liabilities == indexed records (0 discrepancies)', d1.length === 0, d1.length ? d1 : undefined);
    const tamperedDb = openDb(join(tmp, 'tampered.sqlite'));
    await runIndexer({ db: tamperedDb, rpc: viemRpc(pc), chainId: 31337, sources, cutoff: 'finalized' });
    tamperedDb.prepare(`DELETE FROM events WHERE rowid IN (SELECT rowid FROM events WHERE name = 'FeeReceived' LIMIT 1)`).run();
    const dT = await runReconciliation(tamperedDb, pc, deployment, fin);
    check('reconciliation detects a tampered/missing indexed event', dT.some((x) => x.check === '9_indexed_received'), dT.map((x) => x.check));

    // ---- settlement snapshot + onchain root + claims
    const cfg: SettlementConfig = { chainId: 31337, locker: A.RobinhoodLocker!, distributor: A.RewardDistributor!, omegaToken: omega, ...policy };
    const res = computeEpoch(db, cfg, E);
    if (res.status === 'not_final') throw new Error(res.reason);
    const snap = res.snapshot;
    const w = Object.fromEntries(snap.weights.map((x) => [x.account, x.weight]));
    const expectedU1 = 1000n * 10n ** 18n * (END - (S + 60n));
    const expectedU2 = 3000n * 10n ** 18n * (S + 3n * DAY - (S + 120n));
    const expectedU3 = 3000n * 10n ** 18n * (END - (S + 3n * DAY));
    check('time-weighted weights: mid-epoch locks, transfer split, non-OMEGA excluded', w[U1] === expectedU1 && w[U2] === expectedU2 && w[U3] === expectedU3, { weights: snap.weights.length });
    for (const l of snap.leaves) {
      const onchain = await pc.readContract({ address: A.RewardDistributor!, abi: rdAbi, functionName: 'leafHash', args: [E, l.account, l.asset, l.amount] });
      if (onchain !== l.leaf) check(`leaf encoding matches RewardDistributor.leafHash for ${l.account}`, false);
    }
    check('every leaf equals RewardDistributor.leafHash onchain', true, { leaves: snap.leaves.length, root: snap.root });
    await send(PUBLISHER, A.RewardDistributor!, rdAbi, 'proposeRoot', [E, snap.proposal.root, snap.proposal.totalEligibleWeight, snap.proposal.snapshotHash]);
    const cw = (await pc.readContract({ address: A.RewardDistributor!, abi: rdAbi, functionName: 'CHALLENGE_WINDOW' })) as bigint;
    await rpc('evm_increaseTime', [Number(cw) + 1]);
    await rpc('anvil_mine', [toHex(1)]);
    const active = await pc.readContract({ address: A.RewardDistributor!, abi: rdAbi, functionName: 'isRootActive', args: [E] });
    check('root proposed and active after the challenge window', active === true);
    const leaf = snap.leaves.find((l) => l.account === U1.toLowerCase() && l.asset === usdc)!;
    check('proof verifies locally', verifyProof(leaf.proof, snap.root, leaf.leaf));
    const before = (await pc.readContract({ address: usdc, abi: erc20, functionName: 'balanceOf', args: [U1] })) as bigint;
    await send(U2, A.RewardDistributor!, rdAbi, 'claim', [E, U1, usdc, leaf.amount, leaf.proof]); // anyone may submit; funds go to U1
    const after = (await pc.readContract({ address: usdc, abi: erc20, functionName: 'balanceOf', args: [U1] })) as bigint;
    check('claim with proof succeeds and pays the account in the leaf', after - before === leaf.amount, { amount: leaf.amount });
    const second = await pc.simulateContract({ account: U1, address: A.RewardDistributor!, abi: rdAbi, functionName: 'claim', args: [E, U1, usdc, leaf.amount, leaf.proof] }).then(
      () => 'succeeded',
      (e: Error) => (/AlreadyClaimed/.test(e.message) ? 'AlreadyClaimed' : e.message.slice(0, 120)),
    );
    check('second claim fails (AlreadyClaimed)', second === 'AlreadyClaimed');
    const l3 = snap.leaves.find((l) => l.account === U3.toLowerCase() && l.asset === usdc)!;
    const wrong = await pc.simulateContract({ account: U3, address: A.RewardDistributor!, abi: rdAbi, functionName: 'claim', args: [E, U3, usdc, l3.amount + 1n, l3.proof] }).then(
      () => 'succeeded',
      (e: Error) => (/InvalidProof/.test(e.message) ? 'InvalidProof' : e.message.slice(0, 120)),
    );
    check('claim with a tampered amount fails (InvalidProof)', wrong === 'InvalidProof');
    const nativeLeaf = snap.leaves.find((l) => l.account === U3.toLowerCase() && l.asset === NATIVE);
    if (nativeLeaf) {
      await send(U3, A.RewardDistributor!, rdAbi, 'claim', [E, U3, NATIVE, nativeLeaf.amount, nativeLeaf.proof]);
      check('native-asset claim succeeds', true, { amount: nativeLeaf.amount });
    }

    // ---- final reconciliation after claims
    await rpc('anvil_mine', [toHex(80)]);
    const fin2 = (await pc.getBlock({ blockTag: 'finalized' })).number;
    await runIndexer({ db, rpc: viemRpc(pc), chainId: 31337, sources, cutoff: 'finalized' });
    const d2 = await runReconciliation(db, pc, deployment, fin2);
    const claimed = queryEvents(db, { chainId: 31337, contract: 'RewardDistributor', names: ['Claimed'] }).length;
    check('after claims: indexed Claimed events and 0 discrepancies', d2.length === 0 && claimed === (nativeLeaf ? 2 : 1), { claimed, discrepancies: d2.length });

    console.log(JSON.stringify({ e2e: 'PASS', checks: results.length, epoch: E, root: snap.root, snapshotHash: snap.snapshotHash }, jsonReplacer));
  } finally {
    anvil?.kill('SIGTERM');
    // forge --broadcast writes contracts/broadcast/; remove it if this run created it (contracts/ is owned by another track).
    if (!hadBroadcast && existsSync(broadcastDir)) rmSync(broadcastDir, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`E2E FAIL: ${(e as Error).message}`);
  process.exit(1);
});
