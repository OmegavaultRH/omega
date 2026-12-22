// RESUME plan: the rest of a signed-in-part plan, re-derived for the deployer's CURRENT transaction count.
//
// When something other than the plan used one of the deployer's transaction numbers in the middle of a plan (a step
// sent twice, a stray transfer), every later contract address moves and /admin/deploy stops. This makes a new plan
// with only the steps not sent yet, starting at the live transaction count:
//
//   * the steps already sent must really be on chain: every contract they created holds the planned code, and the
//     live count is at least start + done (the extra transactions are the "shift");
//   * the remaining steps keep their exact calls; each contract they create gets its new CREATE address
//     (deployer + new nonce), and every reference to an old address in the remaining steps (constructor arguments,
//     call data), the deployment record and the labels is replaced by the new one;
//   * the remaining steps are replayed on our OWN anvil fork of the live chain (deployer impersonated, no key, nothing
//     sent to the real network), twice (now and ~3 days later in block time, like plan.mjs), and the runtime code of
//     each new contract is recorded from the fork;
//   * the phase's verification script then runs on the fork against the full deployment record and must pass; its
//     reads replace the old plan's.
//
//   node script/deploy/plan.mjs --resume <plan.json> --done <steps sent> --config deploy/<chain>.config.json --rpc <chain rpc> [--out <plan.json>]
//
// --done counts the plan's steps that were sent and mined as planned (the page's "done" steps). Only one-phase plans
// whose remaining steps create no contracts inside other contracts are supported (the remote-chain core is one).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { getAddress } from '../../../packages/chain/node_modules/viem/_esm/index.js';
import { checkRuntimeCode, computePlanHash, predictCreateAddress, validatePlan } from '../../../packages/chain/src/deployPlan.ts';

/** Replaces every old address (40 hex digits, any case) inside every string of `v` with its new address. */
export function remapAddresses(v, map) {
  const keys = Object.keys(map);
  if (!keys.length) return v;
  const re = new RegExp(keys.map((k) => k.slice(2)).join('|'), 'gi');
  const sub = (s) =>
    s.replace(re, (m) => {
      const to = map['0x' + m.toLowerCase()].slice(2);
      return m === m.toLowerCase() ? to.toLowerCase() : getAddress('0x' + to).slice(2);
    });
  const walk = (x) => {
    if (typeof x === 'string') return sub(x);
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, val]) => [sub(k), walk(val)]));
    return x;
  };
  return walk(v);
}

/**
 * The pure part: which steps remain, their new nonces, and the old → new address map of the contracts they create.
 * Throws when the input cannot be resumed safely.
 */
export function resumeLayout(plan, done, liveNonce) {
  if (plan.phases.length !== 1) throw new Error(`--resume supports one-phase plans; this one has ${plan.phases.length}`);
  const steps = plan.phases[0].steps;
  if (!Number.isInteger(done) || done < 1 || done >= steps.length) throw new Error(`--done must be 1..${steps.length - 1} (steps already sent)`);
  const shift = liveNonce - (plan.startNonce + done);
  if (shift < 0) throw new Error(`the live transaction count is ${liveNonce}, below start ${plan.startNonce} + ${done} done: those steps were not all sent`);
  const remaining = steps.slice(done);
  if (remaining.some((s) => s.additionalContracts.length)) throw new Error('a remaining step creates contracts inside another contract: not supported by --resume');
  const map = {};
  for (const s of remaining) if (s.kind === 'create') map[s.expectedAddress.toLowerCase()] = predictCreateAddress(plan.deployer, s.nonce + shift);
  return { shift, remaining, map, startNonce: liveNonce };
}

export async function generateResume(o, h) {
  const { CONTRACTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, codeOf, verifyReads, matchArtifact, codeEntry, mergeReads } = h;
  const old = JSON.parse(readFileSync(path.resolve(o.plan), 'utf8'));
  const v = validatePlan(old, { chainId: old.chainId });
  if (!v.ok) throw new Error(`the plan does not validate: ${v.problems.map((p) => `${p.where}: ${p.problem}`).join('; ')}`);
  const cfgRaw = readFileSync(path.resolve(o.config));
  if (sha256(cfgRaw) !== old.config.sha256) throw new Error(`--config ${o.config} is not the plan's config (sha256 ${sha256(cfgRaw)}, plan ${old.config.sha256})`);
  const cfg = JSON.parse(cfgRaw);
  const deployer = getAddress(old.deployer);
  const phase = old.phases[0];
  if (!phase.verification) throw new Error('the plan phase has no verification script');

  const liveChain = Number(await rpc(o.rpc, 'eth_chainId'));
  if (liveChain !== old.chainId) throw new Error(`--rpc is chain ${liveChain}, the plan is for ${old.chainId}`);
  const latest = Number(await rpc(o.rpc, 'eth_getTransactionCount', [deployer, 'latest']));
  const pending = Number(await rpc(o.rpc, 'eth_getTransactionCount', [deployer, 'pending']));
  if (pending !== latest) throw new Error(`a transaction from ${deployer} is pending (pending ${pending}, confirmed ${latest}): wait for it, then run again`);
  const L = resumeLayout(old, o.done, latest);
  log(`live count ${latest}: ${o.done} steps done, ${L.shift} extra transaction(s), ${L.remaining.length} steps remain`);

  // The steps marked done really are there: every contract they created holds the planned code.
  for (const s of phase.steps.slice(0, o.done)) {
    if (s.kind !== 'create') continue;
    const c = checkRuntimeCode(await rpc(o.rpc, 'eth_getCode', [s.expectedAddress, 'latest']), s.runtimeCode);
    if (!c.ok) throw new Error(`step ${s.index + 1} (${s.contractName}) is not on chain as planned at ${s.expectedAddress}: ${c.reason}`);
  }
  for (const s of L.remaining) {
    if (s.kind === 'create' && (await rpc(o.rpc, 'eth_getCode', [s.expectedAddress, 'latest'])) !== '0x') throw new Error(`step ${s.index + 1}: ${s.expectedAddress} already holds code; it was sent: raise --done`);
  }

  const map = L.map;
  const deploymentAfter = remapAddresses(phase.deploymentAfter, map);
  const createdAll = new Set();
  for (const s of phase.steps) {
    if (s.expectedAddress) createdAll.add(lc(map[lc(s.expectedAddress)] ?? s.expectedAddress));
    for (const a of s.additionalContracts) createdAll.add(lc(a.address));
  }

  const tmpRel = `deployments/.plan-resume-tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  const tmpAbs = path.join(CONTRACTS, tmpRel);
  const sys = mkdtempSync(path.join(os.tmpdir(), 'omega-plan-resume-'));
  const tmp = { broadcast: path.join(sys, 'broadcast'), cache: path.join(sys, 'cache') };
  mkdirSync(tmpAbs, { recursive: true });
  mkdirSync(tmp.cache, { recursive: true });
  if (existsSync(path.join(CONTRACTS, 'cache', 'solidity-files-cache.json'))) cpSync(path.join(CONTRACTS, 'cache', 'solidity-files-cache.json'), path.join(tmp.cache, 'solidity-files-cache.json'));
  const cfgRel = `${tmpRel}/${path.basename(old.config.file)}`;
  const depRel = `${tmpRel}/omega.json`;
  writeFileSync(path.join(CONTRACTS, cfgRel), JSON.stringify({ ...cfg, output: depRel }, null, 2));
  writeFileSync(path.join(CONTRACTS, depRel), JSON.stringify(deploymentAfter, null, 2));

  const fork = new Fork();
  try {
    const url = await fork.start(o.rpc);
    const forkBlock = Number(await rpc(url, 'eth_blockNumber'));
    if (Number(await rpc(url, 'eth_getTransactionCount', [deployer, 'latest'])) !== latest) throw new Error('the fork sees a different transaction count than the live RPC');
    const adjustments = [];
    await rpc(url, 'anvil_impersonateAccount', [deployer]);
    const realBalance = BigInt(await rpc(url, 'eth_getBalance', [deployer, 'latest']));
    if (realBalance < 10n ** 20n) {
      await rpc(url, 'anvil_setBalance', [deployer, '0x' + (10n ** 20n).toString(16)]);
      adjustments.push('deployer balance on the LOCAL fork set to 100 ETH so the steps can run (real balance: generation.deployerBalanceWei); the page checks the real balance');
    }
    const steps = L.remaining.map((s, i) => ({ ...remapAddresses(s, map), index: i, nonce: L.startNonce + i, expectedAddress: s.kind === 'create' ? map[lc(s.expectedAddress)] : null }));

    const replay = async () => {
      const out = { gas: [], codes: {} };
      for (const s of steps) {
        await fork.assertOurs();
        const tx = { from: deployer, data: s.data, value: s.value, nonce: '0x' + s.nonce.toString(16), gas: '0x' + Math.max(1_000_000, Math.ceil(s.gasUsedOnFork * 1.5)).toString(16) };
        if (s.to) tx.to = s.to;
        const hash = await rpc(url, 'eth_sendTransaction', [tx]);
        let r = null;
        for (let k = 0; k < 120 && !r; k++) {
          r = await rpc(url, 'eth_getTransactionReceipt', [hash]);
          if (!r) await new Promise((res) => setTimeout(res, 250));
        }
        if (!r) throw new Error(`step ${s.index + 1} (${s.label}): no receipt on the fork`);
        if (r.status !== '0x1') throw new Error(`step ${s.index + 1} (${s.label}) reverted on the fork`);
        if (s.kind === 'create' && lc(r.contractAddress) !== lc(s.expectedAddress)) throw new Error(`step ${s.index + 1}: created ${r.contractAddress}, expected ${s.expectedAddress}`);
        out.gas.push(Number(BigInt(r.gasUsed)));
      }
      const verify = await verifyReads(fork, tmp, cfgRel, depRel, createdAll, phase.verification.script);
      log(`  verify: ${verify.passed} PASS, ${verify.checks.reduce((n, c) => n + c.reads.length, 0)} reads`);
      for (const s of steps) if (s.kind === 'create') out.codes[lc(s.expectedAddress)] = await codeOf(url, s.expectedAddress);
      return { ...out, verify };
    };
    const snap = await rpc(url, 'evm_snapshot');
    log(`run A: fork block ${forkBlock}, deployer nonce ${latest}`);
    const A = await replay();
    await rpc(url, 'evm_revert', [snap]);
    await rpc(url, 'evm_increaseTime', [TIME_SHIFT]);
    await rpc(url, 'evm_mine');
    log('run B: same snapshot, +3 days block time');
    const B = await replay();

    let gasTotal = 0;
    for (const s of steps) {
      s.gasUsedOnFork = A.gas[s.index];
      gasTotal += s.gasUsedOnFork;
      if (s.kind === 'create') {
        const art = matchArtifact(s.contractName, s.data);
        s.initcodeMatchesArtifact = s.contractName ? !!art : null;
        s.runtimeCode = codeEntry(A.codes[lc(s.expectedAddress)], B.codes[lc(s.expectedAddress)], art?.artifact, `${s.contractName ?? 'raw bytecode'} at step ${s.index + 1}`);
      }
    }
    const labels = remapAddresses(old.labels, map);
    const warnings = [
      ...old.warnings,
      `Resume of plan ${old.planHash}: its first ${o.done} steps are on chain; ${L.shift} other transaction(s) from the deployer moved the count to ${latest}, so the ${L.remaining.length} remaining steps start there and ${Object.keys(map).length} contract address(es) moved: ${Object.entries(map).map(([a, b]) => `${getAddress(a)} → ${b}`).join(', ')}.`,
    ];
    const plan = {
      format: old.format,
      planHash: '0x',
      chainId: old.chainId,
      deployer,
      startNonce: L.startNonce,
      config: old.config,
      build: old.build,
      roles: old.roles,
      labels,
      phases: [
        {
          ...phase,
          steps,
          verification: { script: phase.verification.script, checks: mergeReads(A.verify.checks, B.verify.checks, phase.id), forkPassed: A.verify.passed, forkFailed: A.verify.failed },
          deploymentAfter,
          safeActions: remapAddresses(phase.safeActions, map),
        },
      ],
      totals: { steps: steps.length, gasUsedOnFork: gasTotal },
      warnings,
      generation: {
        generatedAt: new Date().toISOString(),
        tool: 'contracts/script/deploy/plan.mjs --resume',
        sourceRpc: o.rpc,
        forkBlock,
        deployerBalanceWei: realBalance.toString(),
        forkAdjustments: adjustments,
        timeShiftSeconds: TIME_SHIFT,
        resumeOf: { planHash: old.planHash, doneSteps: o.done, extraTransactions: L.shift, movedAddresses: map },
      },
    };
    plan.planHash = computePlanHash(plan);
    const check = validatePlan(plan, { chainId: plan.chainId });
    if (!check.ok) throw new Error(`generated resume plan does not validate: ${check.problems.map((p) => `${p.where}: ${p.problem}`).join('; ')}`);
    return plan;
  } finally {
    fork.stop();
    rmSync(tmpAbs, { recursive: true, force: true });
    rmSync(sys, { recursive: true, force: true });
  }
}
