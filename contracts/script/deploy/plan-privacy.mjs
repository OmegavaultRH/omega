// Privacy ADD-ON deployment plan (plan.mjs --privacy). Same rules as the core plan (plan.mjs header) and the cross-chain
// add-on (plan-xchain.mjs): its own anvil fork on 127.0.0.1, the deployer impersonated (no key), the unmodified Foundry
// scripts broadcast to that LOCAL anvil only, two runs ~3 days apart, the same plan format and fingerprint
// (/admin/deploy).
//
// What differs:
//   * one phase, `privacy`: DeployOmegaPrivacy → VerifyOmegaPrivacy, on top of the EXISTING core deployment
//     (--core-deployment: deployments/4663/omega.json or the flat file of the core scripts). Core contracts must have
//     code on the forked chain; none is changed.
//   * verifiers: the PLONK verifiers in src/privacy/generated, deployed with `new` by the script (normal artifacts).
//     PLONK needs no circuit-specific setup: before anything runs, this file rebuilds every zkey from the committed
//     r1cs and the public Hermez ptau (blake2b checked against the hash published in the snarkjs README), requires
//     the rebuilt zkey to equal contracts/circuits/build/<circuit>.zkey byte for byte, exports a fresh Solidity
//     verifier from it and requires every verifying-key constant to equal the committed verifier. Nothing in the
//     plan depends on a secret anyone generated. The r1cs / zkey / verifier hashes are recorded in generation.setup.
//   * chains: Robinhood Chain (4663, deploy/privacy.config.json) and Base (8453, deploy/privacy.base.config.json, on
//     top of deployments/8453/omega.json). Base has no ArbSys precompile and no L2GatewayRouter, so its config sets
//     privacy.shieldedActions.bridgeAdapter=false (no ShieldedBridgeAdapter, no ArbSys stand-in on the fork). The next
//     remote chains (deploy/privacy.<arbitrum|optimism|ethereum>.config.json, on top of the core of plan.mjs --remote)
//     work the same way: Arbitrum One has ArbSys and the canonical gateway (bridge adapter on, ArbSys checked on the live
//     RPC, stand-in on the fork), OP Mainnet and Ethereum have neither (bridge adapter off). Every step must stay below
//     the chain's per-transaction gas cap (2^24 on EIP-7825 chains: Base, OP Mainnet, Ethereum; 32M on Arbitrum One).
import { mkdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync, cpSync, existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { getAddress } from '../../../packages/chain/node_modules/viem/_esm/index.js';
import { DEPLOY_PLAN_FORMAT, computePlanHash, describeStep, predictCreateAddress, validatePlan } from '../../../packages/chain/src/deployPlan.ts';

const PSCRIPTS = { deploy: 'script/deploy/DeployOmegaPrivacy.s.sol', verify: 'script/deploy/VerifyOmegaPrivacy.s.sol' };
const VERIFIERS = [
  { id: 'withdraw', circuit: 'withdraw_main', contract: 'WithdrawVerifier', nPublic: 6 },
  { id: 'withdrawPQ', circuit: 'withdraw_pq_main', contract: 'WithdrawPQVerifier', nPublic: 7 },
  { id: 'ragequit', circuit: 'ragequit_main', contract: 'RagequitVerifier', nPublic: 5 },
];
export const PTAU_FILE = 'powersOfTau28_hez_final_15.ptau';
/** blake2b-512 of powersOfTau28_hez_final_15.ptau as published in the snarkjs README (Hermez ceremony, 2^15). */
export const PTAU_BLAKE2B = '982372c867d229c236091f767e703253249a9b432c1710b4f326306bfa2428a17b06240359606cfe4d580b10a5a1f63fbed499527069c18ae17060472969ae6e';

// The generator's post-processing (public-signal field checks, red team RT5), shared with circuits/scripts/export-solidity.js.
const { addPublicSignalFieldChecks } = createRequire(import.meta.url)('../../circuits/scripts/verifier-postprocess.js');

/** The verifier body from `pragma` on (the generated header, with its provenance comments, is not compared). */
const verifierBody = (src) => {
  const i = String(src).indexOf('pragma solidity');
  if (i < 0) throw new Error('no pragma in verifier source');
  return String(src).slice(i);
};

const RAW_LABELS = {
  poseidon1: 'Create the Poseidon hash contract, 1 input',
  poseidon2: 'Create the Poseidon hash contract, 2 inputs',
  poseidon3: 'Create the Poseidon hash contract, 3 inputs',
};

/** The verifying-key constants of a snarkjs PLONK Solidity verifier (name=value), in source order. */
export function plonkVkConstants(source) {
  const src = String(source);
  if (!/function verifyProof\(uint256\[24\] calldata _proof/.test(src)) throw new Error('not a snarkjs PLONK verifier');
  return [...src.matchAll(/\buint\d+\s+constant\s+(\w+)\s*=\s*(\d+)\s*;/g)].map((m) => `${m[1]}=${BigInt(m[2])}`);
}

/**
 * Proves the deployed verifiers need no trusted party: rebuilds every PLONK zkey from the committed r1cs and the
 * public Hermez ptau (blake2b pinned to the snarkjs README), requires byte equality with circuits/build/<c>.zkey,
 * exports a fresh verifier and requires its verifying-key constants to equal src/privacy/generated/<Contract>.sol.
 */
export function checkVerifierProvenance({ CONTRACTS, sha256, log }) {
  const circ = path.join(CONTRACTS, 'circuits');
  const snarkjs = path.join(circ, 'node_modules/.bin/snarkjs');
  const ptau = path.join(circ, 'build/ptau', PTAU_FILE);
  if (!existsSync(ptau)) throw new Error(`${ptau} missing (public Hermez ptau)`);
  const b2 = createHash('blake2b512').update(readFileSync(ptau)).digest('hex');
  if (b2 !== PTAU_BLAKE2B) throw new Error(`${PTAU_FILE}: blake2b ${b2} is not the published Hermez hash`);
  if (!readFileSync(path.join(circ, 'node_modules/snarkjs/README.md'), 'utf8').includes(PTAU_BLAKE2B)) throw new Error('the pinned ptau hash is not the one in the snarkjs README');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'omega-plonk-rebuild-'));
  const out = { kind: 'plonk-universal', ptau: PTAU_FILE, ptauBlake2b: PTAU_BLAKE2B, snarkjs: JSON.parse(readFileSync(path.join(circ, 'node_modules/snarkjs/package.json'), 'utf8')).version, circuits: {} };
  try {
    for (const v of VERIFIERS) {
      const r1cs = path.join(circ, 'build', `${v.circuit}.r1cs`);
      const zkey = path.join(circ, 'build', `${v.circuit}.zkey`);
      const z2 = path.join(tmp, `${v.circuit}.zkey`);
      log(`rebuilding the ${v.circuit} PLONK key from the public ptau`);
      execFileSync(snarkjs, ['plonk', 'setup', r1cs, ptau, z2], { stdio: 'ignore' });
      const zs = sha256(readFileSync(zkey));
      if (sha256(readFileSync(z2)) !== zs) throw new Error(`${v.circuit}: circuits/build zkey differs from a rebuild from r1cs + public ptau`);
      const sol2 = path.join(tmp, `${v.contract}.sol`);
      execFileSync(snarkjs, ['zkey', 'export', 'solidityverifier', z2, sol2], { stdio: 'ignore' });
      const committed = readFileSync(path.join(CONTRACTS, 'src/privacy/generated', `${v.contract}.sol`));
      const a = plonkVkConstants(readFileSync(sol2, 'utf8'));
      const b = plonkVkConstants(committed);
      if (a.join() !== b.join()) throw new Error(`${v.contract}.sol: verifying key differs from the rebuilt ${v.circuit} key`);
      if (!committed.toString('utf8').includes(`uint256[${v.nPublic}] calldata _pubSignals`)) throw new Error(`${v.contract}.sol: expected ${v.nPublic} public signals`);
      // Whole body: the fresh snarkjs export + the generator's field checks on every public signal must equal the
      // committed verifier byte for byte (from `pragma` on), so the deployed code bounds every signal below r.
      const fresh = addPublicSignalFieldChecks(verifierBody(readFileSync(sol2, 'utf8')).replace(/contract PlonkVerifier/, `contract ${v.contract}`), v.circuit, v.nPublic);
      if (fresh !== verifierBody(committed)) throw new Error(`${v.contract}.sol: body differs from snarkjs export + public-signal field checks (regenerate with circuits/scripts/export-solidity.js)`);
      out.circuits[v.id] = { circuit: v.circuit, contract: v.contract, r1csSha256: sha256(readFileSync(r1cs)), zkeySha256: zs, verifierSourceSha256: sha256(committed), vkConstants: b.length };
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

export async function generatePrivacy(o, h) {
  const { CONTRACTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, FORGE } = h;
  const cfgPath = path.resolve(o.config);
  const cfgRaw = readFileSync(cfgPath);
  const cfg = JSON.parse(cfgRaw);
  if (!isAddr(o.deployer)) throw new Error('--deployer must be an address');
  const deployer = getAddress(o.deployer);
  if (lc(cfg.deployer) !== lc(deployer)) throw new Error(`--deployer ${deployer} differs from config.deployer ${cfg.deployer}: the script refuses any other sender`);
  if (!o.coreDeployment) throw new Error('--core-deployment <deployments/4663/omega.json> is required (the privacy add-on builds on the LIVE core)');
  if (!isAddr(cfg.privacy?.aspPostman) || /^0x0{40}$/i.test(cfg.privacy.aspPostman)) throw new Error('config privacy.aspPostman is zero: the founder\'s privacy operator account must exist first');
  const isBase = cfg.chainId === 8453;
  // Remote chains (not Robinhood Chain): name for labels, per-transaction gas cap (checked on every step below).
  const REMOTE = { 8453: { name: 'Base', txGasCap: 16_777_216 }, 42161: { name: 'Arbitrum One', txGasCap: 32_000_000 }, 10: { name: 'OP Mainnet', txGasCap: 16_777_216 }, 1: { name: 'Ethereum', txGasCap: 16_777_216 } };
  const remote = REMOTE[cfg.chainId] ?? null;
  const bridgeAdapter = cfg.privacy?.shieldedActions?.bridgeAdapter !== false;
  if (isBase && (bridgeAdapter || cfg.privacy?.shieldedActions?.requireArbSys === true)) throw new Error('Base (8453) has no ArbSys precompile and no L2GatewayRouter: set privacy.shieldedActions.bridgeAdapter=false and requireArbSys=false (deploy/privacy.base.config.json)');
  if (remote && !isBase && bridgeAdapter && cfg.privacy?.shieldedActions?.requireArbSys !== true) throw new Error(`${remote.name}: the ShieldedBridgeAdapter needs requireArbSys=true (checked on the live RPC); set bridgeAdapter=false where the chain has no ArbSys`);

  const t0 = Date.now();
  const tmpRel = `deployments/.plan-privacy-tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  const tmpAbs = path.join(CONTRACTS, tmpRel);
  const sys = mkdtempSync(path.join(os.tmpdir(), 'omega-plan-privacy-'));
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
    // ---------------------------------------------------------------- verifiers: universal setup, rebuilt here
    const setup = checkVerifierProvenance({ CONTRACTS, sha256, log });
    log(`verifiers: PLONK, rebuilt from the public Hermez ptau (blake2b ${PTAU_BLAKE2B.slice(0, 16)}...) and equal to src/privacy/generated`);

    const url = await fork.start(o.rpc, o.forkBlock);
    const chainId = Number(await rpc(url, 'eth_chainId'));
    if (chainId !== cfg.chainId) throw new Error(`source chain is ${chainId}, config says ${cfg.chainId}`);
    const sourceClient = await rpc(o.rpc, 'web3_clientVersion').catch(() => 'unknown');
    const forkBlock = Number(await rpc(url, 'eth_blockNumber'));
    const adjustments = [];
    const warnings = [];

    // ArbSys stand-in (anvil has no ArbOS precompiles), after checking the live precompile: as in the core plan.
    let forkSkipsArbSysProbe = false;
    // --live-rpc: the real chain for the live ArbSys check when --rpc is itself a local fork (rehearsals); default --rpc.
    const liveRpc = o.liveRpc ?? o.rpc;
    const arbChainIdAt = (u) => rpc(u, 'eth_call', [{ to: '0x0000000000000000000000000000000000000064', data: '0xd127f54a' }, 'latest']).then((r) => (r && r !== '0x' ? BigInt(r) : null)).catch(() => null);
    if (bridgeAdapter && cfg.privacy?.shieldedActions?.requireArbSys === true && (await arbChainIdAt(url)) !== BigInt(cfg.chainId)) {
      const live = await arbChainIdAt(liveRpc);
      if (live !== BigInt(cfg.chainId)) throw new Error(`ArbSys(0x64).arbChainID() on the live RPC is ${live}, config says ${cfg.chainId}`);
      const id = cfg.chainId.toString(16).padStart(4, '0');
      if (id.length !== 4) throw new Error('chain id does not fit the ArbSys stand-in');
      await rpc(url, 'anvil_setCode', ['0x0000000000000000000000000000000000000064', `0x61${id}60005260206000f3`]);
      // Foundry emulates part of ArbSys on forks of Arbitrum One (42161): arbBlockNumber() answers, arbChainID() fails
      // with PrecompileError, and setCode does not replace it. Then the fork runs with requireArbSys=false (the probe
      // is skipped there); the live precompile was checked above and VerifyOmegaPrivacy on the real chain checks it.
      if ((await arbChainIdAt(url)) === BigInt(cfg.chainId)) {
        adjustments.push(`ArbSys(0x64).arbChainID() checked on the live RPC (= ${cfg.chainId}); the LOCAL fork got a stand-in returning it, because anvil has no ArbOS precompiles`);
      } else {
        forkSkipsArbSysProbe = true;
        adjustments.push(`ArbSys(0x64).arbChainID() checked on the live RPC (= ${cfg.chainId}); anvil emulates ArbSys on this fork without arbChainID(), so the scripts ran on the LOCAL fork with privacy.shieldedActions.requireArbSys=false (ArbSys probe skipped there only; VerifyOmegaPrivacy on the real chain runs it)`);
      }
    }

    // ---------------------------------------------------------------- the core deployment (input, live)
    const coreRaw = readFileSync(path.resolve(o.coreDeployment));
    const coreRel = `${tmpRel}/core.json`;
    writeFileSync(path.join(CONTRACTS, coreRel), coreRaw);
    const core = JSON.parse(coreRaw);
    const coreContracts = core.contracts ?? core;
    for (const k of ['feeConfig', 'feeCollector', 'privacyFeeSink', 'swapFeeAdapter', 'assetRegistry', 'mldsaVerifier']) {
      if (!isAddr(coreContracts[k])) throw new Error(`core deployment has no ${k}`);
      if ((await codeOf(url, coreContracts[k])) === '0x') throw new Error(`core ${k} ${coreContracts[k]} has no code on chain ${chainId} at block ${forkBlock}: is the core deployed?`);
    }
    if (!isBase && remote && bridgeAdapter) {
      if ((await arbChainIdAt(liveRpc)) !== BigInt(cfg.chainId)) throw new Error(`${remote.name}: privacy.shieldedActions.bridgeAdapter=true, but ArbSys(0x64) on the live RPC does not answer arbChainID() = ${cfg.chainId}`);
    }
    if (remote) {
      // Externals the add-on calls: they must have code on the remote chain at the fork block.
      const ext = [['external.weth', cfg.external.weth], ['external.swapRouter02', cfg.external.swapRouter02], ['privacy.shieldedActions.erc5564Announcer', cfg.privacy.shieldedActions?.erc5564Announcer], ...cfg.privacy.assetPolicy.assets.filter((a) => !/^0x0{40}$/i.test(a)).map((a) => ['privacy.assetPolicy asset', a])];
      for (const [k, a] of ext) {
        if (isAddr(a) && !/^0x0{40}$/i.test(a) && (await codeOf(url, a)) === '0x') throw new Error(`${k} ${a} has no code on ${remote.name} at block ${forkBlock}`);
      }
      if (!bridgeAdapter) log(`${remote.name}: no ShieldedBridgeAdapter (privacy.shieldedActions.bridgeAdapter=false); no ArbSys stand-in on the fork`);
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
    const cfgRel = `${tmpRel}/privacy.config.json`;
    const depRel = `${tmpRel}/privacy.json`;
    const forkCfg = forkSkipsArbSysProbe ? { ...cfg, privacy: { ...cfg.privacy, shieldedActions: { ...cfg.privacy.shieldedActions, requireArbSys: false } } } : cfg;
    writeFileSync(path.join(CONTRACTS, cfgRel), JSON.stringify({ ...forkCfg, output: depRel, coreDeployment: coreRel }, null, 2));
    const env = { OMEGA_CORE_DEPLOYMENT: coreRel };

    const runOnce = async () => {
      const r = await broadcastPhase(fork, tmp, PSCRIPTS.deploy, cfgRel, null, deployer, env);
      const created = new Set();
      for (const t of r.broadcast.transactions) {
        if (t.transactionType === 'CREATE' && t.contractAddress) created.add(lc(t.contractAddress));
        for (const a of t.additionalContracts ?? []) created.add(lc(a.address));
      }
      const deploymentAfter = JSON.parse(readFileSync(path.join(CONTRACTS, depRel), 'utf8'));
      // Pools are created by the registry's factories (CREATE2 inside a call): add them to the deployed set.
      for (const [k, v] of Object.entries(deploymentAfter)) if (isAddr(v) && k !== 'deployer' && !/^0x0{40}$/i.test(v)) created.add(lc(v));
      log(`  privacy: ${r.broadcast.transactions.length} transactions`);
      const verify = await verifyReads(fork, tmp, cfgRel, depRel, created, PSCRIPTS.verify, env);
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
    if (remote) {
      labels.addresses[lc(cfg.external.weth)] = `WETH (${remote.name})`;
      labels.addresses[lc(cfg.external.swapRouter02)] = `Uniswap v3 SwapRouter02 (${remote.name})`;
      for (const a of cfg.privacy.assetPolicy.assets) if (!/^0x0{40}$/i.test(a)) labels.addresses[lc(a)] = `USDC (${remote.name})`;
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
      if (!rcpt || rcpt.status !== '0x1') throw new Error(`privacy tx ${i}: no successful receipt on the fork`);
      if (lc(tx.from) !== lc(deployer)) throw new Error(`privacy tx ${i}: sender ${tx.from} is not the deployer`);
      const nonce = Number(tx.nonce);
      if (nonce !== startNonce + i) throw new Error(`privacy tx ${i}: nonce ${nonce}, expected ${startNonce + i}`);
      if (lc(tx.to ?? '') !== lc(u.transaction.to ?? '') || lc(tx.value ?? '0x0') !== lc(u.transaction.value ?? '0x0')) throw new Error(`privacy tx ${i}: recipient or value differs between runs`);
      const isCreate = t.transactionType === 'CREATE';
      if (!isCreate && t.transactionType !== 'CALL') throw new Error(`privacy tx ${i}: unsupported transaction type ${t.transactionType}`);
      const timeDependentData = lc(tx.input) !== lc(u.transaction.input);
      if (timeDependentData) warnings.push(`Step ${i + 1} (${t.contractName ?? 'contract'}): its data depends on the block time when the plan was made.`);
      let runtimeCode = null;
      let initcodeMatchesArtifact = null;
      let expectedAddress = null;
      if (isCreate) {
        expectedAddress = getAddress(t.contractAddress);
        if (lc(predictCreateAddress(deployer, nonce)) !== lc(expectedAddress)) throw new Error(`privacy tx ${i}: forge address ${expectedAddress} != CREATE(deployer, ${nonce})`);
        const art = matchArtifact(t.contractName, tx.input);
        initcodeMatchesArtifact = t.contractName ? !!art : null;
        if (t.contractName && !art) warnings.push(`Step ${i + 1}: init code of ${t.contractName} does not start with the compiled artifact in out/ (rebuild, then regenerate).`);
        runtimeCode = codeEntry(A.codes[lc(expectedAddress)], B.codes[lc(expectedAddress)], art?.artifact, `${t.contractName ?? 'raw bytecode'} at step ${i + 1}`);
      }
      const additionalContracts = (t.additionalContracts ?? []).map((ac) => {
        const art = ac.contractName ? matchArtifact(ac.contractName, ac.initCode ?? '0x') : null;
        return { address: getAddress(ac.address), contractName: ac.contractName ?? null, runtimeCode: codeEntry(A.codes[lc(ac.address)], B.codes[lc(ac.address)], art?.artifact, `${ac.contractName} (created by step ${i + 1})`) };
      });
      const gasUsed = Number(BigInt(rcpt.gasUsed));
      if (remote && gasUsed >= remote.txGasCap) throw new Error(`privacy tx ${i} (${t.contractName ?? t.function ?? 'call'}): ${gasUsed} gas on the fork, ${remote.name} refuses transactions above ${remote.txGasCap}`);
      gasTotal += gasUsed;
      const step = {
        index: i,
        phase: 'privacy',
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
        additionalContracts,
        initcodeMatchesArtifact,
        timeDependentData,
        label: '',
      };
      step.label = describeStep(step, { labels, deployer });
      // Raw-bytecode creations (Poseidon) have no artifact name: say what they are.
      if (isCreate && !t.contractName) {
        const key = Object.entries(A.deploymentAfter).find(([, v]) => isAddr(v) && lc(v) === lc(expectedAddress))?.[0];
        if (key && RAW_LABELS[key]) step.label = RAW_LABELS[key];
      }
      steps.push(step);
    }
    const roles = Object.fromEntries(Object.entries(cfg.roles).filter(([k, v]) => !k.startsWith('_') && isAddr(v)).map(([k, v]) => [k, getAddress(v)]));
    const phase = {
      id: 'privacy',
      title: remote ? `Add the privacy pools and shielded actions on ${remote.name} (add-on to the deployed ${remote.name} core)` : 'Add the privacy pools and shielded actions (add-on to the deployed core)',
      script: PSCRIPTS.deploy,
      configSha256: sha256(cfgRaw),
      steps,
      verification: { script: PSCRIPTS.verify, checks: mergeReads(A.verify.checks, B.verify.checks, 'privacy'), forkPassed: A.verify.passed, forkFailed: A.verify.failed },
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
        tool: 'contracts/script/deploy/plan.mjs --privacy',
        sourceRpc: o.rpc,
        ...(o.liveRpc ? { liveRpc: o.liveRpc } : {}),
        sourceClient,
        forkBlock,
        coreDeployment: path.basename(o.coreDeployment),
        coreDeploymentSha256: sha256(coreRaw),
        setup,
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
