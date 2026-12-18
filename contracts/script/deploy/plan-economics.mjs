// Economics ADD-ON deployment plans (plan.mjs --economics / --rewards). Same rules as the core plan (plan.mjs header):
// its own anvil fork on 127.0.0.1, the deployer impersonated (no key), the unmodified Foundry scripts broadcast to that
// LOCAL anvil only, two runs ~3 days apart to find time-dependent values, the same plan format and fingerprint
// (/admin/deploy). docs/economics/go-live.md.
//
//   * `economics` phase: DeployOmegaBuyback (BurnVerifier, OmegaV3BuybackAdapter, BuybackExecutor, BurnVerifier
//     .bindExecutor, BuybackReserve.bindExecutor; the deployer is roles.admin, the reserve admin) → VerifyOmegaBuyback.
//     The deployments file of this plan is contracts/deployments/<chainId>/economics.json.
//   * `rewards` phase: DeployOmegaRewards (HoodLockEligibilityAdapter for tokens.omega) → VerifyOmegaRewards.
//     Deployments file: contracts/deployments/<chainId>/rewards.json.
//   * both take the EXISTING core deployment as input (--core-deployment), whose contracts must have code on the fork.
// Copy of plan-swaprouter.mjs (kept separate so the other add-on paths are unchanged).
import { mkdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync, cpSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { getAddress } from '../../../packages/chain/node_modules/viem/_esm/index.js';
import { DEPLOY_PLAN_FORMAT, computePlanHash, describeStep, predictCreateAddress, validatePlan } from '../../../packages/chain/src/deployPlan.ts';

const KINDS = {
  economics: {
    deploy: 'script/deploy/DeployOmegaBuyback.s.sol',
    verify: 'script/deploy/VerifyOmegaBuyback.s.sol',
    title: 'Add the $LOCK buyback and burn, and open the 40/50/10 split (add-on to the deployed core)',
    core: ['buybackReserve', 'assetRegistry', 'revenueRouter', 'feeCollector', 'rewardDistributor', 'teamTreasuryLedger'],
  },
  rewards: {
    deploy: 'script/deploy/DeployOmegaRewards.s.sol',
    verify: 'script/deploy/VerifyOmegaRewards.s.sol',
    title: 'Add the HoodLock eligibility contract for $OMEGA lockers (add-on to the deployed core)',
    core: ['rewardDistributor'],
  },
};

export async function generateEconomics(o, h, kind) {
  const RSCRIPTS = KINDS[kind];
  if (!RSCRIPTS) throw new Error(`unknown economics add-on ${kind}`);
  const { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, FORGE } = h;
  const cfgPath = path.resolve(o.config);
  const cfgRaw = readFileSync(cfgPath);
  const cfg = JSON.parse(cfgRaw);
  if (!isAddr(o.deployer)) throw new Error('--deployer must be an address');
  const deployer = getAddress(o.deployer);
  if (lc(cfg.deployer) !== lc(deployer)) throw new Error(`--deployer ${deployer} differs from config.deployer ${cfg.deployer}: the script refuses any other sender`);
  if (!o.coreDeployment) throw new Error('--core-deployment <file> is required (the deployed core: deployments/4663/omega.json)');
  if (kind === 'economics' && lc(cfg.roles?.admin) !== lc(deployer)) throw new Error(`--deployer must be roles.admin ${cfg.roles?.admin}: the plan's last step binds the BuybackReserve, which only its admin can send`);
  if (kind === 'rewards' && /^0x0{40}$/i.test(cfg.tokens?.omega ?? '0x0000000000000000000000000000000000000000')) throw new Error('tokens.omega is zero in the config. Paste the Pons launch address first.');

  const t0 = Date.now();
  const tmpRel = `deployments/.plan-economics-tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  const tmpAbs = path.join(CONTRACTS, tmpRel);
  const sys = mkdtempSync(path.join(os.tmpdir(), 'omega-plan-economics-'));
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

    // ---------------------------------------------------------------- the core deployment (input)
    const p = path.resolve(o.coreDeployment);
    const coreRaw = readFileSync(p);
    const coreRel = `${tmpRel}/core.json`;
    writeFileSync(path.join(CONTRACTS, coreRel), coreRaw);
    {
      const j = JSON.parse(coreRaw);
      const c = j.contracts ?? j;
      for (const k of RSCRIPTS.core) {
        if (!isAddr(c[k])) throw new Error(`core deployment has no ${k}`);
        if ((await codeOf(url, c[k])) === '0x') throw new Error(`core ${k} ${c[k]} has no code on chain ${chainId} at block ${forkBlock}: is the core deployed?`);
      }
      if (kind === 'economics') {
        const reserve = c.buybackReserve;
        const bound = await rpc(url, 'eth_call', [{ to: reserve, data: '0xc34c08e5' }, 'latest']); // executor()
        if (!/^0x0*$/.test(bound)) throw new Error(`the BuybackReserve ${reserve} already has an executor bound: nothing to plan`);
      }
    }
    const core = JSON.parse(coreRaw);
    const coreContracts = core.contracts ?? core;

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
    const cfgRel = `${tmpRel}/${kind}.config.json`;
    const depRel = `${tmpRel}/${kind}.json`;
    writeFileSync(path.join(CONTRACTS, cfgRel), JSON.stringify({ ...cfg, output: depRel, coreDeployment: coreRel }, null, 2));
    const env = { OMEGA_CORE_DEPLOYMENT: coreRel };

    const runOnce = async () => {
      const r = await broadcastPhase(fork, tmp, RSCRIPTS.deploy, cfgRel, null, deployer, env);
      const created = new Set();
      for (const t of r.broadcast.transactions) {
        if (t.transactionType === 'CREATE' && t.contractAddress) created.add(lc(t.contractAddress));
        for (const a of t.additionalContracts ?? []) created.add(lc(a.address));
      }
      const deploymentAfter = JSON.parse(readFileSync(path.join(CONTRACTS, depRel), 'utf8'));
      log(`  ${kind}: ${r.broadcast.transactions.length} transactions`);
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
    for (const [k, v] of Object.entries(coreContracts)) {
      if (k !== 'deployer' && isAddr(v) && !/^0x0{40}$/i.test(v)) labels.addresses[lc(v)] = `${k} (core, already deployed)`;
    }
    if (kind === 'economics') {
      labels.addresses[lc(cfg.lock.token)] = '$LOCK (HoodLock token, third party, code pinned)';
      labels.addresses[lc(cfg.lock.pool)] = '$LOCK / WETH Uniswap v3 pool (third party)';
      labels.addresses[lc(cfg.external.swapRouter02)] = 'Uniswap v3 SwapRouter02 (third party)';
      labels.addresses[lc(cfg.external.uniswapV3Factory)] = 'Uniswap v3 factory (third party)';
      labels.addresses[lc(cfg.external.weth)] = 'WETH';
      for (const m of cfg.buyback.markets) if (!labels.addresses[lc(m.assetIn)]) labels.addresses[lc(m.assetIn)] = m.name;
      for (const [k, n] of [['burnVerifier', 'BurnVerifier (new)'], ['buybackAdapter', 'OmegaV3BuybackAdapter (new)'], ['buybackExecutor', 'BuybackExecutor (new)']]) if (isAddr(A.deploymentAfter[k])) labels.addresses[lc(A.deploymentAfter[k])] = n;
    } else {
      labels.addresses[lc(cfg.tokens.omega)] = '$OMEGA (tokens.omega, Pons launch)';
      labels.addresses[lc(cfg.external.hoodlockLocker)] = 'HoodLock RobinhoodLocker (third party, read only)';
      if (isAddr(A.deploymentAfter.eligibilityAdapter)) labels.addresses[lc(A.deploymentAfter.eligibilityAdapter)] = 'HoodLockEligibilityAdapter (new)';
    }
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
      if (!rcpt || rcpt.status !== '0x1') throw new Error(`${kind} tx ${i}: no successful receipt on the fork`);
      if (lc(tx.from) !== lc(deployer)) throw new Error(`${kind} tx ${i}: sender ${tx.from} is not the deployer`);
      const nonce = Number(tx.nonce);
      if (nonce !== startNonce + i) throw new Error(`${kind} tx ${i}: nonce ${nonce}, expected ${startNonce + i}`);
      if (lc(tx.to ?? '') !== lc(u.transaction.to ?? '') || lc(tx.value ?? '0x0') !== lc(u.transaction.value ?? '0x0')) throw new Error(`${kind} tx ${i}: recipient or value differs between runs`);
      const isCreate = t.transactionType === 'CREATE';
      if (!isCreate && t.transactionType !== 'CALL') throw new Error(`${kind} tx ${i}: unsupported transaction type ${t.transactionType}`);
      const timeDependentData = lc(tx.input) !== lc(u.transaction.input);
      if (timeDependentData) warnings.push(`Step ${i + 1} (${t.contractName ?? 'contract'}): its data depends on the block time when the plan was made.`);
      let runtimeCode = null;
      let initcodeMatchesArtifact = null;
      let expectedAddress = null;
      if (isCreate) {
        expectedAddress = getAddress(t.contractAddress);
        if (lc(predictCreateAddress(deployer, nonce)) !== lc(expectedAddress)) throw new Error(`${kind} tx ${i}: forge address ${expectedAddress} != CREATE(deployer, ${nonce})`);
        const art = matchArtifact(t.contractName, tx.input);
        initcodeMatchesArtifact = t.contractName ? !!art : null;
        if (t.contractName && !art) warnings.push(`Step ${i + 1}: init code of ${t.contractName} does not start with the compiled artifact in out/ (rebuild, then regenerate).`);
        runtimeCode = codeEntry(A.codes[lc(expectedAddress)], B.codes[lc(expectedAddress)], art?.artifact, `${t.contractName ?? 'raw bytecode'} at step ${i + 1}`);
      }
      const gasUsed = Number(BigInt(rcpt.gasUsed));
      gasTotal += gasUsed;
      const step = {
        index: i,
        phase: kind,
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
    if (kind === 'economics') {
      // RT6-E-04: the delays only protect if someone else can veto, and the keeper signs every buyback.
      const r = cfg.roles;
      if (lc(r.buybackGuardian) === lc(r.marketManager)) warnings.push(`roles.buybackGuardian is also roles.marketManager (${getAddress(r.marketManager)}): a market or cap change waits 2 days, but nobody else can veto it. A separate guardian wallet (or Safe) makes the delay a real check.`);
      if ([r.admin, r.buybackGuardian, r.marketManager].some((a) => lc(a) === lc(r.keeper))) warnings.push(`roles.keeper ${getAddress(r.keeper)} also holds admin / guardian / market manager power here. The keeper signs every buyback; a dedicated keeper wallet (scheduleKeeperGrant, 2 days) keeps a leaked keeper key to bounded buybacks only.`);
    }
    if (kind === 'economics') warnings.push(`On purpose: this plan is sent by roles.admin ${deployer}, the BuybackReserve admin, because its last step connects the reserve (only its admin can). That wallet already holds these roles in the core deployment; no new kind of power is created.`);
    const phase = {
      id: kind,
      title: RSCRIPTS.title,
      script: RSCRIPTS.deploy,
      configSha256: sha256(cfgRaw),
      steps,
      verification: { script: RSCRIPTS.verify, checks: mergeReads(A.verify.checks, B.verify.checks, kind), forkPassed: A.verify.passed, forkFailed: A.verify.failed },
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
        tool: `contracts/script/deploy/plan.mjs --${kind}`,
        sourceRpc: o.rpc,
        sourceClient,
        forkBlock,
        coreDeployment: path.basename(o.coreDeployment),
        coreDeploymentSha256: sha256(coreRaw),
        deployerBalanceWei: realBalance.toString(),
        forkAdjustments: adjustments,
        timeShiftSeconds: TIME_SHIFT,
        durationMs: Date.now() - t0,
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
