/**
 * ECONOMICS GO-LIVE REHEARSAL on a local anvil FORK of Robinhood Chain 4663 (docs/economics/go-live.md).
 * Writes only to the throwaway anvil on 127.0.0.1; every actor (the founder too) is impersonated there. No key.
 *
 *   node services/settlement/e2e/golive.fork.e2e.ts [--rpc <upstream>]
 *
 *  1. anvil --fork-url <upstream> (tests/fork-blocks.json: the pinned block from an archive --rpc, latest from the public RPC), forge script DeployOmegaBuyback as the founder (--unlocked)
 *  2. fees in ETH, WETH and USDG through the LIVE payments OmegaFeeSink → FeeCollector; RevenueRouter.settle 40/50/10
 *  3. settlement service: index the live economics contracts from the fork block, reconcile (0 discrepancies)
 *  4. settlement service buyback planner on the REAL $LOCK pools (QuoterV2 + executor TWAP floor) → the keeper sends
 *     the proposed calldata → BurnVerifier.burn → reconcile again
 *  5. synthetic Pons-like $OMEGA locked on the REAL HoodLock locker by two wallets, forge script DeployOmegaRewards,
 *     index HoodLock, compute the epoch snapshot, proposeRoot as the root publisher, claim both leaves
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, parseAbi, parseEther, decodeEventLog, toHex, type Hex, type PublicClient, type Abi } from 'viem';
import { openDb, runIndexer, viemRpc, economicsSources, hoodlockSource, EconomicsDeployment, jsonReplacer } from '@omega/indexer';
import { computeEpoch, runReconciliation, planLiveBuybacks, epochAt, epochEnd, verifyProof, DEFAULT_EPOCH_ORIGIN, DEFAULT_EPOCH_LENGTH, type SettlementConfig } from '../src/index.ts';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../../..');
const FOUNDRY = join(homedir(), '.foundry/bin');
const argv = process.argv.slice(2);
const UPSTREAM = argv.includes('--rpc') ? argv[argv.indexOf('--rpc') + 1]! : 'https://rpc.mainnet.chain.robinhood.com';

const core = JSON.parse(readFileSync(join(root, 'contracts/deployments/4663/omega.json'), 'utf8')).contracts as Record<string, Hex>;
const FOUNDER: Hex = '0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c';
const LOCKER: Hex = '0xD0f7d8c6e9f6D80c297bEbe4F7fD1B9C8125C32F';
const LOCK: Hex = '0xd5BF43f29BF7Aa5bb42Ae9e217b84B86EB7a4B94';
const WETH: Hex = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73';
const USDG: Hex = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const NATIVE: Hex = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const DEAD: Hex = '0x000000000000000000000000000000000000dEaD';
const ROUTER02: Hex = '0xCaf681a66D020601342297493863E78C959E5cb2';
// Synthetic actors (no keys; impersonated on the fork).
const PAYER: Hex = '0x00000000000000000000000000000000000fee01';
const ALICE: Hex = '0x00000000000000000000000000000000000a11ce';
const BOB: Hex = '0x0000000000000000000000000000000000000b0b';

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)', 'function approve(address,uint256) returns (bool)', 'function deposit() payable', 'function totalSupply() view returns (uint256)']);
const SINK = parseAbi(['function flush(address asset) returns (bytes32 key)', 'event Flushed(address indexed asset, uint256 amount, bytes32 indexed receiptId, bytes32 key)']);
const REVENUE = parseAbi(['function settle(address asset, bytes32[] keys) returns (uint256)', 'function SETTLEMENT_DELAY() view returns (uint256)']);
const RESERVE = parseAbi(['function reserved(address) view returns (uint256)', 'function executor() view returns (address)']);
const BV = parseAbi(['function burn(uint256 purchaseId) returns (uint256)', 'function totalIrrecoverable() view returns (uint256)', 'function burnCount() view returns (uint256)']);
const BX = parseAbi(['event LockPurchased(uint256 indexed purchaseId, uint256 indexed attemptId, address indexed assetIn, address adapter, uint256 amountIn, uint256 lockOut, uint256 quotedOut)', 'event BuybackAttemptFailed(uint256 indexed attemptId, address indexed assetIn, uint256 amountIn, bytes reason)']);
const R02 = parseAbi(['function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256)']);
const LOCKER_ABI = parseAbi(['function lock(address token, uint256 amount, uint256 unlockTime) payable returns (uint256 id)', 'function fee() view returns (uint256)', 'event Locked(uint256 indexed id, address indexed owner, address indexed token, uint256 amount, uint256 unlockTime)']);
const RD = parseAbi(['function proposeRoot(uint256 epoch, bytes32 root, uint256 totalEligibleWeight, bytes32 snapshotHash)', 'function claim(uint256 epoch, address account, address asset, uint256 amount, bytes32[] proof)', 'function CHALLENGE_WINDOW() view returns (uint256)', 'function available(uint256 epoch, address asset) view returns (uint256)', 'function leafHash(uint256 epoch, address account, address asset, uint256 amount) view returns (bytes32)']);

const results: { step: string; ok: boolean; detail?: unknown }[] = [];
const gas: Record<string, bigint> = {};
function check(step: string, ok: boolean, detail?: unknown) {
  results.push({ step, ok, ...(detail !== undefined ? { detail } : {}) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${step}${detail !== undefined ? '  ' + JSON.stringify(detail, jsonReplacer) : ''}`);
  if (!ok) throw new Error(`rehearsal check failed: ${step}`);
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

async function main() {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  let anvil: ChildProcess | undefined;
  const tmp = mkdtempSync(join(tmpdir(), 'omega-golive-'));
  const tmpRel = `deployments/.golive-${process.pid}`;
  const tmpAbs = join(root, 'contracts', tmpRel);
  const broadcastDir = join(root, 'contracts/broadcast');
  const hadBroadcast = existsSync(broadcastDir);
  try {
    anvil = spawn(join(FOUNDRY, 'anvil'), ['--fork-url', UPSTREAM, ...forkBlockArgs(4663, UPSTREAM), '--port', String(port), '--host', '127.0.0.1', '--silent', '--auto-impersonate', '--retries', '40', '--fork-retry-backoff', '3000', '--compute-units-per-second', '40'], { stdio: 'ignore' });
    const pc = createPublicClient({ transport: http(url, { timeout: 120_000 }) }) as PublicClient;
    for (let i = 0; ; i++) {
      try {
        if ((await pc.getChainId()) === 4663) break;
      } catch {
        if (i > 600) throw new Error('anvil fork did not start');
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const forkBlock = await pc.getBlockNumber();
    check('anvil fork of Robinhood Chain 4663 on 127.0.0.1', true, { forkBlock });
    const rpc = (method: string, params: unknown[] = []) => pc.request({ method: method as never, params: params as never });
    const wc = createWalletClient({ transport: http(url, { timeout: 120_000 }) });
    const send = async (from: Hex, address: Hex, abi: Abi, functionName: string, args: unknown[] = [], value?: bigint, label?: string) => {
      const hash = await wc.writeContract({ account: from, address, abi, functionName, args, chain: null, ...(value !== undefined ? { value } : {}) } as never);
      const r = await pc.waitForTransactionReceipt({ hash });
      if (r.status !== 'success') throw new Error(`${functionName} reverted`);
      if (label) gas[label] = (gas[label] ?? 0n) + r.gasUsed;
      return r;
    };
    const bal = (t: Hex, who: Hex) => (t === NATIVE ? pc.getBalance({ address: who }) : pc.readContract({ address: t, abi: ERC20, functionName: 'balanceOf', args: [who] }));
    for (const a of [FOUNDER, PAYER, ALICE, BOB]) await rpc('anvil_setBalance', [a, toHex(parseEther('100'))]);

    // ---- 1. the add-on deploy exactly as the plan runs it (forge script, founder, --unlocked on the fork)
    mkdirSync(tmpAbs, { recursive: true });
    const cfg = JSON.parse(readFileSync(join(root, 'contracts/deploy/economics.config.json'), 'utf8'));
    writeFileSync(join(tmpAbs, 'economics.config.json'), JSON.stringify({ ...cfg, output: `${tmpRel}/economics.json` }, null, 2));
    const forge = (script: string, cfgRel: string) =>
      execFileSync(join(FOUNDRY, 'forge'), ['script', script, '--rpc-url', url, '--sender', FOUNDER, '--unlocked', '--broadcast', '--slow'], {
        cwd: join(root, 'contracts'),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, OMEGA_DEPLOY_CONFIG: cfgRel, OMEGA_CORE_DEPLOYMENT: 'deployments/4663/omega.json', FOUNDRY_BROADCAST: join(tmp, 'broadcast'), FOUNDRY_CACHE_PATH: join(tmp, 'cache') },
      });
    const n0 = await pc.getTransactionCount({ address: FOUNDER });
    const b0 = await pc.getBalance({ address: FOUNDER });
    forge('script/deploy/DeployOmegaBuyback.s.sol', `${tmpRel}/economics.config.json`);
    const econ = JSON.parse(readFileSync(join(tmpAbs, 'economics.json'), 'utf8')) as Record<string, Hex>;
    const n1 = await pc.getTransactionCount({ address: FOUNDER });
    const spentWei = b0 - (await pc.getBalance({ address: FOUNDER }));
    const bound = await pc.readContract({ address: core.buybackReserve!, abi: RESERVE, functionName: 'executor' });
    check('DeployOmegaBuyback as the founder: 5 transactions, reserve bound to the new executor', n1 - n0 === 5 && bound.toLowerCase() === econ.buybackExecutor!.toLowerCase(), { ...econ, transactions: n1 - n0, costWei: spentWei });
    gas.deployPlanA = spentWei; // wei at the fork's base fee

    // ---- 2. fees through the live payments sink, settlement 40/50/10
    await send(PAYER, WETH, ERC20, 'deposit', [], parseEther('1'));
    await send(PAYER, ROUTER02, R02 as unknown as Abi, 'exactInputSingle', [{ tokenIn: WETH, tokenOut: USDG, fee: 100, recipient: PAYER, amountIn: parseEther('0.5'), amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }], parseEther('0.5'));
    const usdgAmt = await bal(USDG, PAYER);
    await wc.sendTransaction({ account: PAYER, to: core.paymentsFeeSink!, value: parseEther('1'), chain: null });
    await send(PAYER, WETH, ERC20, 'transfer', [core.paymentsFeeSink, parseEther('1')]);
    await send(PAYER, USDG, ERC20, 'transfer', [core.paymentsFeeSink, usdgAmt]);
    const keys: Record<string, Hex> = {};
    for (const a of [NATIVE, WETH, USDG]) {
      const r = await send(ALICE, core.paymentsFeeSink!, SINK as unknown as Abi, 'flush', [a], undefined, 'flush');
      const ev = r.logs.map((l) => { try { return decodeEventLog({ abi: SINK, data: l.data, topics: l.topics }); } catch { return null; } }).find((e) => e?.eventName === 'Flushed');
      keys[a] = (ev!.args as { key: Hex }).key;
    }
    const delay = await pc.readContract({ address: core.revenueRouter!, abi: REVENUE, functionName: 'SETTLEMENT_DELAY' });
    await rpc('evm_increaseTime', [Number(delay) + 31 * 60]);
    await rpc('anvil_mine', [toHex(5)]);
    const amounts: Record<string, bigint> = { [NATIVE]: parseEther('1'), [WETH]: parseEther('1'), [USDG]: usdgAmt };
    for (const a of [NATIVE, WETH, USDG]) {
      const before = await Promise.all([bal(a, core.buybackReserve!), bal(a, core.rewardDistributor!), bal(a, core.teamTreasuryLedger!)]);
      await send(BOB, core.revenueRouter!, REVENUE as unknown as Abi, 'settle', [a, [keys[a]]], undefined, 'settle');
      const after = await Promise.all([bal(a, core.buybackReserve!), bal(a, core.rewardDistributor!), bal(a, core.teamTreasuryLedger!)]);
      const d = after.map((x, i) => x - before[i]!);
      const amt = amounts[a]!;
      const near = (x: bigint, y: bigint) => (x > y ? x - y : y - x) <= 2n;
      check(`settle ${a === NATIVE ? 'ETH' : a === WETH ? 'WETH' : 'USDG'}: exactly 40 / 50 / 10`, near(d[0]!, (amt * 4000n) / 10000n) && near(d[1]!, (amt * 5000n) / 10000n) && near(d[2]!, (amt * 1000n) / 10000n) && d[0]! + d[1]! + d[2]! <= amt, { buyback: d[0], rewards: d[1], team: d[2] });
    }

    // ---- 3. index + reconcile (from the fork block)
    const deployment = EconomicsDeployment.parse({
      chainId: 4663,
      startBlock: Number(forkBlock),
      contracts: { AssetRegistry: core.assetRegistry, FeeCollector: core.feeCollector, RevenueRouter: core.revenueRouter, BuybackReserve: core.buybackReserve, BuybackExecutor: econ.buybackExecutor, BurnVerifier: econ.burnVerifier, RewardDistributor: core.rewardDistributor, TeamTreasuryLedger: core.teamTreasuryLedger },
    });
    const db = openDb(join(tmp, 'omega.sqlite'));
    const sources = () => [hoodlockSource(4663, LOCKER, forkBlock), ...economicsSources(deployment)];
    const index = async () => {
      await rpc('anvil_mine', [toHex(80)]);
      const r = await runIndexer({ db, rpc: viemRpc(pc), chainId: 4663, sources: sources(), cutoff: 'latest', pageSize: 500n });
      return { r, block: await pc.getBlockNumber() };
    };
    let ix = await index();
    const d1 = await runReconciliation(db, pc, deployment, ix.r.scannedTo ?? ix.block);
    check('settlement service: indexed from the fork block, reconciliation 0 discrepancies', d1.length === 0, d1.length ? d1.map((x) => x.check) : { inserted: ix.r.inserted });

    // ---- 4. buyback planner on the real pools → keeper sends → burn
    const live = { executor: econ.buybackExecutor!, adapter: econ.buybackAdapter!, reserve: core.buybackReserve! };
    const deadBefore = await bal(LOCK, DEAD);
    let bought = 0n;
    for (let run = 0; run < 3; run++) {
      const props = await planLiveBuybacks(pc, live);
      const ready = props.filter((p) => p.status === 'proposed');
      check(`planner run ${run + 1}: exactly one bounded proposal (markets share the $LOCK pool), unsigned calldata`, ready.length === 1 && !!ready[0]!.calldata, props.map((p) => ({ asset: p.asset, status: p.status, reasons: p.reasons, amountIn: p.quote?.amountIn, minOut: p.quote?.minOut })));
      const p = ready[0]!;
      const hash = await wc.sendTransaction({ account: FOUNDER, to: live.executor, data: p.calldata!, chain: null });
      const r = await pc.waitForTransactionReceipt({ hash });
      gas.executeBuyback = (gas.executeBuyback ?? 0n) + r.gasUsed;
      const ev = r.logs.map((l) => { try { return decodeEventLog({ abi: BX, data: l.data, topics: l.topics }); } catch { return null; } }).find((e) => e?.eventName === 'LockPurchased' || e?.eventName === 'BuybackAttemptFailed');
      check(`keeper executes the proposal for ${p.asset}: $LOCK bought on the real pool`, r.status === 'success' && ev?.eventName === 'LockPurchased', ev ? { event: ev.eventName, ...(ev.args as object) } : null);
      const a = ev!.args as { purchaseId: bigint; lockOut: bigint };
      bought += a.lockOut;
      await send(BOB, econ.burnVerifier!, BV as unknown as Abi, 'burn', [a.purchaseId], undefined, 'burn');
      await rpc('evm_increaseTime', [31 * 60]);
      await rpc('anvil_mine', [toHex(5)]);
    }
    const burned = (await bal(LOCK, DEAD)) - deadBefore;
    check('every purchased $LOCK burned to 0x…dEaD (permissionless burn)', burned === bought && (await pc.readContract({ address: econ.burnVerifier!, abi: BV, functionName: 'totalIrrecoverable' })) === bought, { bought, burned });
    ix = await index();
    const d2 = await runReconciliation(db, pc, deployment, ix.r.scannedTo ?? ix.block);
    check('reconciliation after buybacks and burns: 0 discrepancies', d2.length === 0, d2.length ? d2.map((x) => x.check) : undefined);

    // ---- 5. weekly rewards with a synthetic Pons-like $OMEGA
    const art = JSON.parse(readFileSync(join(root, 'contracts/out/MockERC20.sol/MockERC20.json'), 'utf8'));
    const dh = await wc.deployContract({ account: FOUNDER, abi: art.abi, bytecode: art.bytecode.object, args: ['Synthetic OMEGA (fork only)', 'sOMEGA', 18], chain: null });
    const omega = (await pc.waitForTransactionReceipt({ hash: dh })).contractAddress!;
    await send(FOUNDER, omega, art.abi, 'mint', [ALICE, 600_000_000n * 10n ** 18n]);
    await send(FOUNDER, omega, art.abi, 'mint', [BOB, 400_000_000n * 10n ** 18n]);
    const lockFee = await pc.readContract({ address: LOCKER, abi: LOCKER_ABI, functionName: 'fee' });
    const now = (await pc.getBlock()).timestamp;
    for (const [who, amt] of [[ALICE, 3_000_000n], [BOB, 1_000_000n]] as const) {
      await send(who, omega, ERC20, 'approve', [LOCKER, 2n ** 255n]);
      await send(who, LOCKER, LOCKER_ABI as unknown as Abi, 'lock', [omega, amt * 10n ** 18n, now + 120n * 86_400n], lockFee, 'hoodlockLock');
    }
    const rcfg = JSON.parse(readFileSync(join(root, 'contracts/deploy/rewards.config.json'), 'utf8'));
    writeFileSync(join(tmpAbs, 'rewards.config.json'), JSON.stringify({ ...rcfg, output: `${tmpRel}/rewards.json`, tokens: { omega } }, null, 2));
    const rb0 = await pc.getBalance({ address: FOUNDER });
    forge('script/deploy/DeployOmegaRewards.s.sol', `${tmpRel}/rewards.config.json`);
    gas.deployPlanB = rb0 - (await pc.getBalance({ address: FOUNDER }));
    const rew = JSON.parse(readFileSync(join(tmpAbs, 'rewards.json'), 'utf8')) as Record<string, Hex>;
    check('DeployOmegaRewards with the synthetic $OMEGA (Pons supply, 18 decimals)', /^0x[0-9a-fA-F]{40}$/.test(rew.eligibilityAdapter ?? ''), rew);

    // Fund the current epoch: one more fee, settled after the refund window.
    const policy = { epochOrigin: DEFAULT_EPOCH_ORIGIN, epochLength: DEFAULT_EPOCH_LENGTH };
    await wc.sendTransaction({ account: PAYER, to: core.paymentsFeeSink!, value: parseEther('2'), chain: null });
    const fr = await send(ALICE, core.paymentsFeeSink!, SINK as unknown as Abi, 'flush', [NATIVE]);
    const fk = (fr.logs.map((l) => { try { return decodeEventLog({ abi: SINK, data: l.data, topics: l.topics }); } catch { return null; } }).find((e) => e?.eventName === 'Flushed')!.args as { key: Hex }).key;
    await rpc('evm_increaseTime', [Number(delay) + 1]);
    await rpc('anvil_mine', [toHex(1)]);
    const E = epochAt(policy, (await pc.getBlock()).timestamp);
    await send(BOB, core.revenueRouter!, REVENUE as unknown as Abi, 'settle', [NATIVE, [fk]]);
    const funded = await pc.readContract({ address: core.rewardDistributor!, abi: RD, functionName: 'available', args: [E, NATIVE] });
    await rpc('evm_setNextBlockTimestamp', [Number(epochEnd(policy, E) + 3600n)]);
    await rpc('anvil_mine', [toHex(1)]);
    ix = await index();
    const scfg: SettlementConfig = { chainId: 4663, locker: LOCKER.toLowerCase() as Hex, distributor: core.rewardDistributor!.toLowerCase() as Hex, omegaToken: omega.toLowerCase() as Hex, ...policy };
    const res = computeEpoch(db, scfg, E);
    if (res.status === 'not_final') throw new Error(res.reason);
    const snap = res.snapshot;
    const nativeLeaves = snap.leaves.filter((l) => l.asset.toLowerCase() === NATIVE.toLowerCase());
    const wA = snap.weights.find((w) => w.account === ALICE.toLowerCase())?.weight ?? 0n;
    const wB = snap.weights.find((w) => w.account === BOB.toLowerCase())?.weight ?? 0n;
    check('epoch snapshot: two eligible lockers, weight ≈ 3:1 (amount × time), ETH leaves', nativeLeaves.length === 2 && wA > 0n && wB > 0n && (wA * 100n) / wB >= 299n && (wA * 100n) / wB <= 301n, { epoch: E, funded, leaves: snap.leaves.length, root: snap.root });
    for (const l of snap.leaves) {
      const onchain = await pc.readContract({ address: core.rewardDistributor!, abi: RD, functionName: 'leafHash', args: [E, l.account, l.asset, l.amount] });
      if (onchain !== l.leaf) check(`leaf equals RewardDistributor.leafHash (${l.account})`, false);
    }
    const pr = await send(FOUNDER, core.rewardDistributor!, RD as unknown as Abi, 'proposeRoot', [E, snap.proposal.root, snap.proposal.totalEligibleWeight, snap.proposal.snapshotHash], undefined, 'proposeRoot');
    const cw = await pc.readContract({ address: core.rewardDistributor!, abi: RD, functionName: 'CHALLENGE_WINDOW' });
    await rpc('evm_increaseTime', [Number(cw) + 1]);
    await rpc('anvil_mine', [toHex(1)]);
    let paid = 0n;
    for (const l of nativeLeaves) {
      if (!verifyProof(l.proof, snap.root, l.leaf)) check('proof verifies locally', false);
      const before = await bal(NATIVE, l.account);
      await send(PAYER, core.rewardDistributor!, RD as unknown as Abi, 'claim', [E, l.account, l.asset, l.amount, l.proof], undefined, 'claim');
      paid += (await bal(NATIVE, l.account)) - before;
    }
    check('root published by the root publisher; both lockers claimed after the 2-day check period', paid > 0n && paid <= funded && funded - paid < 10n, { funded, paid, proposeRootGas: pr.gasUsed });

    console.log(JSON.stringify({ rehearsal: 'PASS', checks: results.length, forkBlock, gas }, jsonReplacer));
  } finally {
    anvil?.kill('SIGTERM');
    rmSync(tmpAbs, { recursive: true, force: true });
    if (!hadBroadcast && existsSync(broadcastDir)) rmSync(broadcastDir, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`REHEARSAL FAIL: ${(e as Error).message}`);
  process.exit(1);
});
