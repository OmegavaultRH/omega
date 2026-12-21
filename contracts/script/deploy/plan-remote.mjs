// Remote-chain plan (plan.mjs --remote, and plan.mjs --base for Base). Same rules as the core plan (plan.mjs header): its
// own anvil fork of the target chain on 127.0.0.1, the deployer impersonated (no key), the unmodified Foundry scripts
// broadcast to that LOCAL anvil only, two runs ~3 days apart to find time-dependent values, the same plan format and
// fingerprint, signed on /admin/deploy with the wallet switched to the target chain.
//
// One phase: DeployOmegaRemote (fee core with the payments and privacy OmegaFeeSinks, OmegaAcrossFeeForwarder to
// Robinhood Chain, OmegaSwapRouter, OmegaSwapFeeAdapter with SwapRouter02 proposed, MLDSA65Verifier + the vault factory
// the chain allows) → VerifyOmegaRemote. Base keeps its own script names and phase id (DeployOmegaBase / VerifyOmegaBase,
// phase `base`: the plan it was deployed with re-derives unchanged); every other chain uses phase `remote`.
//
// Chain checks, against the LIVE --rpc (anvil enforces none of them):
//   * per-transaction gas cap: eth_estimateGas of CREATEs that burn a fixed amount of gas (16.6M … 40M) gives the
//     largest transaction the chain accepts. It must match config chain.txGasCap (within 2%), every step of the plan
//     must stay below it, and vaults.factory "single" (one ~18.6M-gas vault creation) needs >= 24M;
//   * ArbSys (0x64).arbChainID() == chain id, recorded for the privacy add-on (ShieldedBridgeAdapter only where it holds);
//   * code at every external (SpokePool, WETH, stables, venues, SwapRouter02); venue codehashes are checked by the script.
// Base (--base) skips the probes and keeps the 2^24 cap constant, so its plan is the one it was signed with.
// fees.destinationSink is the payments OmegaFeeSink on 4663: it is checked against deployments/4663/omega.json here.
// docs/multichain/base-swaps-plan.md, docs/multichain/next-chains.md.
import { mkdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync, cpSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { getAddress } from '../../../packages/chain/node_modules/viem/_esm/index.js';
import { DEPLOY_PLAN_FORMAT, computePlanHash, describeStep, predictCreateAddress, validatePlan } from '../../../packages/chain/src/deployPlan.ts';

const EIP7825_TX_GAS_CAP = 16_777_216; // 2^24: Base's / OP Mainnet's / Ethereum's per-transaction gas cap (anvil does not enforce it)
const SINGLE_TX_VAULT_MIN_CAP = 24_000_000; // OmegaRemoteDeployBase.SINGLE_TX_VAULT_MIN_CAP
const BASE_SCRIPTS = { deploy: 'script/deploy/DeployOmegaBase.s.sol', verify: 'script/deploy/VerifyOmegaBase.s.sol' };
const REMOTE_SCRIPTS = { deploy: 'script/deploy/DeployOmegaRemote.s.sol', verify: 'script/deploy/VerifyOmegaRemote.s.sol' };
const HOME_CHAINS = new Set([4663, 46630]);
const ARBSYS = '0x0000000000000000000000000000000000000064';

/**
 * Largest transaction the chain accepts, measured on the LIVE rpc: eth_estimateGas of a CREATE whose init code loops a
 * fixed number of times (26 gas per iteration). Returns { capGas, probes } where capGas is the largest estimate that
 * succeeded and the next target failed (null if every target up to 40M passed).
 */
export async function probeTxGasCap(rpcUrl, from, rpc) {
  const targets = [16_600_000, 16_900_000, 20_000_000, 24_000_000, 30_000_000, 31_800_000, 32_200_000, 33_400_000, 33_700_000, 40_000_000];
  const probes = [];
  let capGas = null;
  let lastOk = 0;
  for (const t of targets) {
    const n = Math.floor((t - 53_100) / 26);
    const data = '0x62' + n.toString(16).padStart(6, '0') + '5b600190038060045700';
    let est = null;
    let err = null;
    // Only a gas answer counts; anything else (rate limit, timeout) is retried, then fails the plan.
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        est = Number(BigInt(await rpc(rpcUrl, 'eth_estimateGas', [{ from, data }])));
        err = null;
        break;
      } catch (e) {
        err = String(e.message ?? e).slice(0, 160);
        if (/gas required exceeds|exceeds allowance|out of gas|gas limit|intrinsic gas/i.test(err)) break;
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
    if (est === null && !/gas required exceeds|exceeds allowance|out of gas|gas limit|intrinsic gas/i.test(err ?? '')) throw new Error(`per-transaction gas cap probe (${t} gas) on ${rpcUrl}: ${err}`);
    probes.push({ targetGas: t, estimate: est, error: err });
    if (est !== null) lastOk = est;
    else {
      // The error names the cap on geth / op-geth / bsc ("exceeds: 16777216", "allowance (16777216)"); else the last success.
      const m = /(?:exceeds:?|allowance \()\s*(\d{7,})/.exec(err ?? '');
      capGas = m && Number(m[1]) < 40_000_000 ? Number(m[1]) : lastOk;
      break;
    }
  }
  return { capGas, probes };
}

/** ArbSys(0x64).arbChainID() on the LIVE rpc, or null when the precompile is absent. */
export async function probeArbSys(rpcUrl, rpc) {
  try {
    const r = await rpc(rpcUrl, 'eth_call', [{ to: ARBSYS, data: '0xd127f54a' }, 'latest']);
    return r && r !== '0x' ? Number(BigInt(r)) : null;
  } catch {
    return null;
  }
}

export async function generateBase(o, h) {
  return generateRemote(o, h, { base: true });
}

export async function generateRemote(o, h, mode = { base: false }) {
  const RSCRIPTS = mode.base ? BASE_SCRIPTS : REMOTE_SCRIPTS;
  // Phase id: `base` (Base), `remote`, or `remote-core` where config chain.coreRecord is omega-core.json (Ethereum, whose
  // omega.json holds the fee contracts already): /admin/deploy names the deployments file after it (deployPlan.ts).
  const phaseId = mode.base ? 'base' : JSON.parse(readFileSync(path.resolve(o.config), 'utf8')).chain?.coreRecord?.endsWith('/omega-core.json') ? 'remote-core' : 'remote';
  const { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, FORGE } = h;
  const cfgPath = path.resolve(o.config);
  const cfgRaw = readFileSync(cfgPath);
  const cfg = JSON.parse(cfgRaw);
  if (!isAddr(o.deployer)) throw new Error('--deployer must be an address');
  const deployer = getAddress(o.deployer);
  if (lc(cfg.deployer) !== lc(deployer)) throw new Error(`--deployer ${deployer} differs from config.deployer ${cfg.deployer}: the script refuses any other sender`);
  if (mode.base && cfg.chainId !== 8453) throw new Error('config.chainId must be 8453 (Base)');
  if (!mode.base && (cfg.chainId === 8453 || HOME_CHAINS.has(cfg.chainId))) throw new Error('--remote is for chains other than Base (plan.mjs --base) and Robinhood Chain (plan.mjs)');
  if (!mode.base && (!cfg.chain?.name || !cfg.chain?.slug || !Number.isInteger(cfg.chain?.txGasCap))) throw new Error('config.chain.{name,slug,txGasCap} are required for --remote');
  const chainName = mode.base ? 'Base' : cfg.chain.name;
  const singleTxVaults = cfg.vaults?.factory === 'single';
  if (!o.coreDeployment) throw new Error('--core-deployment <file> is required (the 4663 core: deployments/4663/omega.json, for fees.destinationSink)');

  const t0 = Date.now();
  const tmpRel = `deployments/.plan-${phaseId}-tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  const tmpAbs = path.join(CONTRACTS, tmpRel);
  const sys = mkdtempSync(path.join(os.tmpdir(), `omega-plan-${phaseId}-`));
  const tmp = { broadcast: path.join(sys, 'broadcast'), cache: path.join(sys, 'cache') };
  mkdirSync(tmpAbs, { recursive: true });
  mkdirSync(tmp.cache, { recursive: true });
  if (existsSync(path.join(CONTRACTS, 'cache', 'solidity-files-cache.json'))) cpSync(path.join(CONTRACTS, 'cache', 'solidity-files-cache.json'), path.join(tmp.cache, 'solidity-files-cache.json'));
  const fork = new Fork();
  const cleanup = () => {
    fork.stop();
    rmSync(tmpAbs, { recursive: true, force: true });
    rmSync(sys, { recursive: true, force: true });
  };
  process.on('SIGINT', () => (cleanup(), process.exit(130)));
  try {
    const url = await fork.start(o.rpc, o.forkBlock);
    const chainId = Number(await rpc(url, 'eth_chainId'));
    if (chainId !== cfg.chainId) throw new Error(`source chain is ${chainId}, config says ${cfg.chainId}`);
    const sourceClient = await rpc(o.rpc, 'web3_clientVersion').catch(() => 'unknown');
    const forkBlock = Number(await rpc(url, 'eth_blockNumber'));
    const adjustments = [];
    const warnings = [];

    // ---------------------------------------------------------------- live chain probes (not for Base: see header)
    let txGasCap = EIP7825_TX_GAS_CAP;
    let chainProbe = null;
    if (!mode.base) {
      const gas = await probeTxGasCap(o.rpc, deployer, rpc);
      const arbChainId = await probeArbSys(o.rpc, rpc);
      chainProbe = { checkedAt: new Date().toISOString(), txGasCap: gas.capGas, gasProbes: gas.probes, arbSysChainId: arbChainId };
      if (gas.capGas === null) throw new Error(`per-transaction gas cap: every probe up to 40M passed on ${o.rpc}; set chain.txGasCap by hand and re-check`);
      if (Math.abs(gas.capGas - cfg.chain.txGasCap) > cfg.chain.txGasCap * 0.02) throw new Error(`per-transaction gas cap measured on ${o.rpc} is ~${gas.capGas}, config chain.txGasCap says ${cfg.chain.txGasCap}`);
      txGasCap = Math.min(gas.capGas, cfg.chain.txGasCap);
      if (singleTxVaults && txGasCap < SINGLE_TX_VAULT_MIN_CAP) throw new Error(`vaults.factory "single" needs a per-transaction gas cap >= ${SINGLE_TX_VAULT_MIN_CAP}; ${chainName} caps at ${txGasCap}: use "staged"`);
      if (!singleTxVaults && txGasCap >= SINGLE_TX_VAULT_MIN_CAP) warnings.push(`${chainName} accepts transactions up to ${txGasCap} gas: the one-transaction OmegaVaultFactory would fit (vaults.factory "single"); this plan uses the two-transaction staged factory.`);
      if ((arbChainId === cfg.chainId) !== (cfg.chain.arbSys === true)) throw new Error(`ArbSys(0x64).arbChainID() on the live RPC is ${arbChainId}; config chain.arbSys is ${cfg.chain.arbSys}`);
      log(`live ${chainName}: per-transaction gas cap ~${gas.capGas}, ArbSys ${arbChainId === null ? 'absent' : arbChainId}, vault factory ${singleTxVaults ? 'single (OmegaVaultFactory)' : 'staged (OmegaVaultFactoryStaged)'}`);
    }

    // ---------------------------------------------------------------- the 4663 core (input, for fees.destinationSink)
    const p = path.resolve(o.coreDeployment);
    const coreRaw = readFileSync(p);
    const core = JSON.parse(coreRaw);
    const coreContracts = core.contracts ?? core;
    if (!isAddr(coreContracts.paymentsFeeSink) || lc(coreContracts.paymentsFeeSink) !== lc(cfg.fees.destinationSink)) throw new Error(`fees.destinationSink ${cfg.fees.destinationSink} is not the 4663 paymentsFeeSink ${coreContracts.paymentsFeeSink}`);
    if (!isAddr(cfg.roles.admin) || /^0x0{40}$/i.test(cfg.roles.admin)) throw new Error('roles.admin is not set in the config');
    const externals = [['fees.acrossSpokePool', cfg.fees.acrossSpokePool], ['swapRouter.weth', cfg.swapRouter.weth], ...cfg.swapRouter.stableAssets.map((a) => ['swapRouter.stableAssets', a]), ...cfg.swapRouter.venues.map((v) => [v.name, v.address]), ['dex.swapRouter02', cfg.dex.swapRouter02]];
    for (const [k, a] of externals) {
      if ((await codeOf(url, a)) === '0x') throw new Error(`${k} ${a} has no code on ${chainName} at block ${forkBlock}`);
    }

    // ---------------------------------------------------------------- the add-on deployer
    const startNonce = Number(await rpc(url, 'eth_getTransactionCount', [deployer, 'latest']));
    const realBalance = BigInt(await rpc(url, 'eth_getBalance', [deployer, 'latest']));
    const deployerCode = await codeOf(url, deployer);
    if (deployerCode !== '0x' && !/^0xef0100/i.test(deployerCode)) warnings.push(`The deployer ${deployer} has contract code. Use a plain wallet account (EOA).`);
    await rpc(url, 'anvil_impersonateAccount', [deployer]);
    if (realBalance < 10n ** 20n) {
      await rpc(url, 'anvil_setBalance', [deployer, '0x' + (10n ** 20n).toString(16)]);
      adjustments.push('deployer balance on the LOCAL fork set to 100 ETH so the scripts can run (real balance: generation.deployerBalanceWei); the page checks the real balance');
    }
    const cfgRel = `${tmpRel}/${mode.base ? 'base' : cfg.chain.slug}.config.json`;
    const depRel = `${tmpRel}/omega.json`;
    writeFileSync(path.join(CONTRACTS, cfgRel), JSON.stringify({ ...cfg, output: depRel }, null, 2));
    const env = {};

    const runOnce = async () => {
      const r = await broadcastPhase(fork, tmp, RSCRIPTS.deploy, cfgRel, null, deployer, env);
      const created = new Set();
      for (const t of r.broadcast.transactions) {
        if (t.transactionType === 'CREATE' && t.contractAddress) created.add(lc(t.contractAddress));
        for (const a of t.additionalContracts ?? []) created.add(lc(a.address));
      }
      const deploymentAfter = JSON.parse(readFileSync(path.join(CONTRACTS, depRel), 'utf8'));
      log(`  ${phaseId}: ${r.broadcast.transactions.length} transactions`);
      const verify = await verifyReads(fork, tmp, cfgRel, depRel, created, RSCRIPTS.verify, env);
      log(`  verify: ${verify.passed} PASS, ${verify.checks.reduce((n, c) => n + c.reads.length, 0)} reads`);
      const codes = {};
      for (const a of created) codes[a] = await codeOf(fork.url, a);
      return { logs: r.logs, broadcast: r.broadcast, deploymentAfter, verify, codes };
    };
    const snap = await rpc(url, 'evm_snapshot');
    log(`run A: fork block ${forkBlock}, deployer nonce ${startNonce}`);
    const A = await runOnce();
    await rpc(url, 'evm_revert', [snap]);
    await rpc(url, 'evm_increaseTime', [TIME_SHIFT]);
    await rpc(url, 'evm_mine');
    log('run B: same snapshot, +3 days block time');
    const B = await runOnce();

    // ---------------------------------------------------------------- assemble (same step shape as the core plan)
    const labels = buildLabels(cfg, {}, A.deploymentAfter, deployer);
    labels.addresses[lc(cfg.fees.destinationSink)] = 'payments OmegaFeeSink on Robinhood Chain (already deployed)';
    labels.addresses[lc(cfg.fees.acrossSpokePool)] = `Across SpokePool (${chainName})`;
    labels.addresses[lc(cfg.swapRouter.weth)] = `WETH (${chainName})`;
    for (const a of cfg.swapRouter.stableAssets) labels.addresses[lc(a)] = `${await symbolOf(url, a, rpc)} (${chainName})`;
    for (const v of cfg.swapRouter.venues) labels.addresses[lc(v.address)] = v.name;
    labels.addresses[lc(cfg.dex.swapRouter02)] ??= `Uniswap v3 SwapRouter02 (${chainName})`;
    const ta = A.broadcast.transactions;
    const tb = B.broadcast.transactions;
    if (ta.length !== tb.length) throw new Error(`run A sent ${ta.length} transactions, run B ${tb.length}: the script is not deterministic`);
    const steps = [];
    let gasTotal = 0;
    for (let i = 0; i < ta.length; i++) {
      const t = ta[i];
      const u = tb[i];
      const tx = t.transaction;
      const rcpt = A.broadcast.receipts.find((r) => lc(r.transactionHash) === lc(t.hash));
      if (!rcpt || rcpt.status !== '0x1') throw new Error(`${phaseId} tx ${i}: no successful receipt on the fork`);
      if (lc(tx.from) !== lc(deployer)) throw new Error(`${phaseId} tx ${i}: sender ${tx.from} is not the deployer`);
      const nonce = Number(tx.nonce);
      if (nonce !== startNonce + i) throw new Error(`${phaseId} tx ${i}: nonce ${nonce}, expected ${startNonce + i}`);
      if (lc(tx.to ?? '') !== lc(u.transaction.to ?? '') || lc(tx.value ?? '0x0') !== lc(u.transaction.value ?? '0x0')) throw new Error(`${phaseId} tx ${i}: recipient or value differs between runs`);
      const isCreate = t.transactionType === 'CREATE';
      if (!isCreate && t.transactionType !== 'CALL') throw new Error(`${phaseId} tx ${i}: unsupported transaction type ${t.transactionType}`);
      const timeDependentData = lc(tx.input) !== lc(u.transaction.input);
      if (timeDependentData) warnings.push(`Step ${i + 1} (${t.contractName ?? 'contract'}): its data depends on the block time when the plan was made.`);
      let runtimeCode = null;
      let initcodeMatchesArtifact = null;
      let expectedAddress = null;
      if (isCreate) {
        expectedAddress = getAddress(t.contractAddress);
        if (lc(predictCreateAddress(deployer, nonce)) !== lc(expectedAddress)) throw new Error(`${phaseId} tx ${i}: forge address ${expectedAddress} != CREATE(deployer, ${nonce})`);
        const art = matchArtifact(t.contractName, tx.input);
        initcodeMatchesArtifact = t.contractName ? !!art : null;
        if (t.contractName && !art) warnings.push(`Step ${i + 1}: init code of ${t.contractName} does not start with the compiled artifact in out/ (rebuild, then regenerate).`);
        runtimeCode = codeEntry(A.codes[lc(expectedAddress)], B.codes[lc(expectedAddress)], art?.artifact, `${t.contractName ?? 'raw bytecode'} at step ${i + 1}`);
      }
      const gasUsed = Number(BigInt(rcpt.gasUsed));
      if (gasUsed >= txGasCap) throw new Error(`${phaseId} tx ${i} (${t.contractName ?? t.function ?? 'call'}): ${gasUsed} gas on the fork, ${chainName} refuses transactions above ${txGasCap}`);
      gasTotal += gasUsed;
      const step = {
        index: i,
        phase: phaseId,
        nonce,
        kind: isCreate ? 'create' : 'call',
        from: deployer,
        to: isCreate ? null : getAddress(tx.to),
        data: lc(tx.input),
        value: tx.value ? '0x' + BigInt(tx.value).toString(16) : '0x0',
        gasUsedOnFork: gasUsed,
        expectedAddress,
        contractName: t.contractName ?? null,
        function: t.function ?? null,
        functionAbi: t.functionAbi ?? null,
        args: (t.arguments ?? []).map(String),
        runtimeCode,
        additionalContracts: [],
        initcodeMatchesArtifact,
        timeDependentData,
        label: '',
      };
      step.label = describeStep(step, { labels, deployer });
      steps.push(step);
    }
    const roles = Object.fromEntries(Object.entries(cfg.roles).filter(([k, v]) => !k.startsWith('_') && isAddr(v)).map(([k, v]) => [k, getAddress(v)]));
    const phase = {
      id: phaseId,
      title: `Omega on ${chainName} (fee core, fee forwarder to Robinhood Chain, swap router, shielded-swap fee adapter, vaults)`,
      script: RSCRIPTS.deploy,
      configSha256: sha256(cfgRaw),
      steps,
      verification: { script: RSCRIPTS.verify, checks: mergeReads(A.verify.checks, B.verify.checks, phaseId), forkPassed: A.verify.passed, forkFailed: A.verify.failed },
      notes: A.logs.filter((l) => /^(NOTE|WARNING|SKIPPED)/.test(l)),
      deploymentAfter: A.deploymentAfter,
      safeActions: safeActionsFrom(A.logs, roles, labels, deployer),
    };
    const src = treeHash(path.join(CONTRACTS, 'src'), '.sol');
    const scr = treeHash(path.join(CONTRACTS, 'script/deploy'), '.sol');
    const forgeVersion = execFileSync(FORGE, ['--version'], { encoding: 'utf8' }).split('\n')[0].trim();
    const solc = readFileSync(path.join(CONTRACTS, 'foundry.toml'), 'utf8').match(/solc_version\s*=\s*"([^"]+)"/)?.[1] ?? 'unknown';
    const plan = {
      format: DEPLOY_PLAN_FORMAT,
      planHash: '0x',
      chainId,
      deployer,
      startNonce,
      config: { file: path.basename(cfgPath), sha256: sha256(cfgRaw) },
      build: { solc, forge: forgeVersion, sourcesHash: src.hash, sourceFiles: src.count, scriptsHash: scr.hash },
      roles,
      labels,
      phases: [phase],
      totals: { steps: steps.length, gasUsedOnFork: gasTotal },
      warnings: [...new Set(warnings)],
      generation: {
        generatedAt: new Date().toISOString(),
        tool: `contracts/script/deploy/plan.mjs --${mode.base ? 'base' : 'remote'}`,
        sourceRpc: o.rpc,
        sourceClient,
        forkBlock,
        coreDeployment: path.basename(o.coreDeployment),
        coreDeploymentSha256: sha256(coreRaw),
        deployerBalanceWei: realBalance.toString(),
        forkAdjustments: adjustments,
        timeShiftSeconds: TIME_SHIFT,
        durationMs: Date.now() - t0,
        ...(chainProbe ? { chainProbe } : {}),
      },
    };
    plan.planHash = computePlanHash(plan);
    const v = validatePlan(plan, { chainId });
    if (!v.ok) throw new Error(`generated plan fails its own checks:\n${v.problems.map((x) => `${x.where}: ${x.problem}`).join('\n')}`);
    return plan;
  } finally {
    cleanup();
  }
}

async function symbolOf(url, token, rpc) {
  try {
    const r = await rpc(url, 'eth_call', [{ to: token, data: '0x95d89b41' }, 'latest']);
    const hex = r.slice(2);
    const len = Number(BigInt('0x' + hex.slice(64, 128)));
    return Buffer.from(hex.slice(128, 128 + len * 2), 'hex').toString('utf8') || 'stablecoin';
  } catch {
    return 'stablecoin';
  }
}
