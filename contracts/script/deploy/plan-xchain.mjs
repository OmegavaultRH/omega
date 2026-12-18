// Cross-chain ADD-ON deployment plan (plan.mjs --xchain). Same rules as the core plan (plan.mjs header): its own anvil
// fork on 127.0.0.1, the deployer impersonated (no key), the unmodified Foundry scripts broadcast to that LOCAL anvil
// only, two runs ~3 days apart to find time-dependent values, the same plan format and fingerprint (/admin/deploy).
//
// What differs from the core plan:
//   * one phase, `xchain`: DeployOmegaXChain (one contract creation) → VerifyOmegaXChain;
//   * it takes the EXISTING core deployment as input (--core-deployment: the deployments file of the core plan, or the
//     flat file the core scripts write). Its addresses must have code on the forked chain;
//   * preview only: --simulate-core <core config> --core-deployer <synthetic address> first runs the unmodified core
//     DeployOmegaMainnet on the fork (not part of the plan's steps) and uses that result as the core deployment. This is
//     recorded in generation.forkAdjustments, which is part of the fingerprint, so such a plan can never be mistaken
//     for one made against the real core deployment.
import { mkdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync, cpSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { getAddress } from '../../../packages/chain/node_modules/viem/_esm/index.js';
import { DEPLOY_PLAN_FORMAT, computePlanHash, describeStep, predictCreateAddress, validatePlan } from '../../../packages/chain/src/deployPlan.ts';

const XSCRIPTS = { deploy: 'script/deploy/DeployOmegaXChain.s.sol', verify: 'script/deploy/VerifyOmegaXChain.s.sol' };

export async function generateXChain(o, h) {
  const { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, FORGE } = h;
  const cfgPath = path.resolve(o.config);
  const cfgRaw = readFileSync(cfgPath);
  const cfg = JSON.parse(cfgRaw);
  if (!isAddr(o.deployer)) throw new Error('--deployer must be an address');
  const deployer = getAddress(o.deployer);
  if (lc(cfg.deployer) !== lc(deployer)) throw new Error(`--deployer ${deployer} differs from config.deployer ${cfg.deployer}: the script refuses any other sender`);
  if (!o.coreDeployment === !o.simulateCore) throw new Error('give exactly one of --core-deployment <file> or --simulate-core <core config> (preview)');

  const t0 = Date.now();
  const tmpRel = `deployments/.plan-xchain-tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  const tmpAbs = path.join(CONTRACTS, tmpRel);
  const sys = mkdtempSync(path.join(os.tmpdir(), 'omega-plan-xchain-'));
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

    // ArbSys stand-in (anvil has no ArbOS precompiles), after checking the live precompile: as in the core plan.
    const coreCfg = o.simulateCore ? JSON.parse(readFileSync(path.resolve(o.simulateCore), 'utf8')) : null;
    const needsArbSys = cfg.endpoint?.requireArbSys === true || coreCfg?.fees?.wrappers?.requireArbSys === true;
    if (needsArbSys && (await codeOf(url, '0x0000000000000000000000000000000000000064')).length <= 4) {
      const live = await rpc(o.rpc, 'eth_call', [{ to: '0x0000000000000000000000000000000000000064', data: '0xd127f54a' }, 'latest']);
      if (BigInt(live) !== BigInt(cfg.chainId)) throw new Error(`ArbSys(0x64).arbChainID() on the live RPC is ${BigInt(live)}, config says ${cfg.chainId}`);
      const id = cfg.chainId.toString(16).padStart(4, '0');
      if (id.length !== 4) throw new Error('chain id does not fit the ArbSys stand-in');
      await rpc(url, 'anvil_setCode', ['0x0000000000000000000000000000000000000064', `0x61${id}60005260206000f3`]);
      adjustments.push(`ArbSys(0x64).arbChainID() checked on the live RPC (= ${cfg.chainId}); the LOCAL fork got a stand-in returning it, because anvil has no ArbOS precompiles`);
    }

    // ---------------------------------------------------------------- the core deployment (input)
    let coreRel;
    let coreRaw;
    if (o.coreDeployment) {
      const p = path.resolve(o.coreDeployment);
      coreRaw = readFileSync(p);
      coreRel = `${tmpRel}/core.json`;
      writeFileSync(path.join(CONTRACTS, coreRel), coreRaw);
      const j = JSON.parse(coreRaw);
      const c = j.contracts ?? j;
      const keys = cfg.endpoint?.side === 'parent' ? ['l1FeeConfig', 'l1FeeForwarder'] : ['feeConfig', 'bridgeFeeSink', 'feeCollector'];
      for (const k of keys) {
        if (!isAddr(c[k])) throw new Error(`core deployment has no ${k}`);
        if ((await codeOf(url, c[k])) === '0x') throw new Error(`core ${k} ${c[k]} has no code on chain ${chainId} at block ${forkBlock}: is the core deployed?`);
      }
    } else {
      if (!isAddr(o.coreDeployer)) throw new Error('--simulate-core needs --core-deployer <synthetic address>');
      const coreDeployer = getAddress(o.coreDeployer);
      if (lc(coreDeployer) === lc(deployer)) throw new Error('use a different synthetic core deployer than the add-on deployer');
      coreRel = `${tmpRel}/core.json`;
      const mainCfgRel = `${tmpRel}/core.config.json`;
      writeFileSync(path.join(CONTRACTS, mainCfgRel), JSON.stringify({ ...coreCfg, deployer: coreDeployer, output: coreRel }, null, 2));
      await rpc(url, 'anvil_impersonateAccount', [coreDeployer]);
      await rpc(url, 'anvil_setBalance', [coreDeployer, '0x' + (10n ** 20n).toString(16)]);
      log(`simulating the core deployment (${path.basename(o.simulateCore)}) with synthetic deployer ${coreDeployer}`);
      const r = await broadcastPhase(fork, tmp, SCRIPTS.main, mainCfgRel, null, coreDeployer);
      log(`  core: ${r.broadcast.transactions.length} transactions (simulation, not part of this plan)`);
      coreRaw = readFileSync(path.join(CONTRACTS, coreRel));
      adjustments.push(`PREVIEW ONLY: the core deployment was SIMULATED on the local fork (${path.basename(o.simulateCore)}, sha256 ${sha256(readFileSync(path.resolve(o.simulateCore)))}, synthetic core deployer ${coreDeployer}); regenerate with --core-deployment after the real core deploy`);
      warnings.push('PREVIEW plan: the core contracts it points at were simulated on the fork. Do not sign it on mainnet.');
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
    const cfgRel = `${tmpRel}/xchain.config.json`;
    const depRel = `${tmpRel}/xchain.json`;
    writeFileSync(path.join(CONTRACTS, cfgRel), JSON.stringify({ ...cfg, output: depRel, coreDeployment: coreRel }, null, 2));
    const env = { OMEGA_CORE_DEPLOYMENT: coreRel };

    const runOnce = async () => {
      const r = await broadcastPhase(fork, tmp, XSCRIPTS.deploy, cfgRel, null, deployer, env);
      const created = new Set();
      for (const t of r.broadcast.transactions) {
        if (t.transactionType === 'CREATE' && t.contractAddress) created.add(lc(t.contractAddress));
        for (const a of t.additionalContracts ?? []) created.add(lc(a.address));
      }
      const deploymentAfter = JSON.parse(readFileSync(path.join(CONTRACTS, depRel), 'utf8'));
      log(`  xchain: ${r.broadcast.transactions.length} transactions`);
      const verify = await verifyReads(fork, tmp, cfgRel, depRel, created, XSCRIPTS.verify, env);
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
    for (const k of ['xchainFeeConfig', 'xchainFeeSink', 'l1XChainFeeConfig', 'l1XChainFeeSink']) {
      const v = A.deploymentAfter[k];
      if (isAddr(v)) labels.addresses[lc(v)] = `${k} (core, already deployed)`;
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
      if (!rcpt || rcpt.status !== '0x1') throw new Error(`xchain tx ${i}: no successful receipt on the fork`);
      if (lc(tx.from) !== lc(deployer)) throw new Error(`xchain tx ${i}: sender ${tx.from} is not the deployer`);
      const nonce = Number(tx.nonce);
      if (nonce !== startNonce + i) throw new Error(`xchain tx ${i}: nonce ${nonce}, expected ${startNonce + i}`);
      if (lc(tx.to ?? '') !== lc(u.transaction.to ?? '') || lc(tx.value ?? '0x0') !== lc(u.transaction.value ?? '0x0')) throw new Error(`xchain tx ${i}: recipient or value differs between runs`);
      const isCreate = t.transactionType === 'CREATE';
      if (!isCreate && t.transactionType !== 'CALL') throw new Error(`xchain tx ${i}: unsupported transaction type ${t.transactionType}`);
      const timeDependentData = lc(tx.input) !== lc(u.transaction.input);
      if (timeDependentData) warnings.push(`Step ${i + 1} (${t.contractName ?? 'contract'}): its data depends on the block time when the plan was made.`);
      let runtimeCode = null;
      let initcodeMatchesArtifact = null;
      let expectedAddress = null;
      if (isCreate) {
        expectedAddress = getAddress(t.contractAddress);
        if (lc(predictCreateAddress(deployer, nonce)) !== lc(expectedAddress)) throw new Error(`xchain tx ${i}: forge address ${expectedAddress} != CREATE(deployer, ${nonce})`);
        const art = matchArtifact(t.contractName, tx.input);
        initcodeMatchesArtifact = t.contractName ? !!art : null;
        if (t.contractName && !art) warnings.push(`Step ${i + 1}: init code of ${t.contractName} does not start with the compiled artifact in out/ (rebuild, then regenerate).`);
        runtimeCode = codeEntry(A.codes[lc(expectedAddress)], B.codes[lc(expectedAddress)], art?.artifact, `${t.contractName ?? 'raw bytecode'} at step ${i + 1}`);
      }
      const gasUsed = Number(BigInt(rcpt.gasUsed));
      gasTotal += gasUsed;
      const step = {
        index: i,
        phase: 'xchain',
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
      id: 'xchain',
      title: 'Add the Omega cross-chain endpoint (add-on to the deployed core)',
      script: XSCRIPTS.deploy,
      configSha256: sha256(cfgRaw),
      steps,
      verification: { script: XSCRIPTS.verify, checks: mergeReads(A.verify.checks, B.verify.checks, 'xchain'), forkPassed: A.verify.passed, forkFailed: A.verify.failed },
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
        tool: 'contracts/script/deploy/plan.mjs --xchain',
        sourceRpc: o.rpc,
        sourceClient,
        forkBlock,
        coreDeployment: o.coreDeployment ? path.basename(o.coreDeployment) : `simulated from ${path.basename(o.simulateCore)}`,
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
