#!/usr/bin/env node
// Founder deployment PLAN for Robinhood Chain (4663), signed later step by step in the founder's own browser wallet
// on the web page /admin/deploy. NO KEY IS USED AND NOTHING IS BROADCAST TO A REAL NETWORK:
//
//   * starts its OWN anvil on a free 127.0.0.1 port, forked from --rpc (default: the public 4663 RPC, read only),
//   * impersonates the founder's address on that local fork (anvil_impersonateAccount; no key exists or is needed),
//     at the founder's CURRENT nonce on the source chain,
//   * runs the unmodified Foundry scripts against the fork (forge --unlocked --broadcast to the LOCAL anvil only):
//     DeployOmegaMainnet -> VerifyOmegaDeployment -> DeployOmegaDeferred -> VerifyOmegaDeployment,
//   * records the transactions exactly as the scripts emitted them, the runtime code each one deployed, and every
//     read the verification script made (with its result), then stops its anvil by PID.
//   The whole run is done twice from the same fork snapshot, the second time ~3 days later in block time, to find
//   values that depend on the deployment time (immutables, timelock ETAs): those are masked / marked, never guessed.
//
//   node script/deploy/plan.mjs --config deploy/mainnet.config.json --deployer 0x... [--out <plan.json>]
//        [--deferred-config <json>]   config for the DeployOmegaDeferred phase (default: --config; same deployer/roles)
//        [--rpc <url>]                chain to fork (default https://rpc.mainnet.chain.robinhood.com)
//        [--fork-block <n>]           fork at a fixed block (default: latest)
//        [--placeholder-role-code]    TEST ONLY: give role addresses without code a 1-byte placeholder on the fork
//                                     (synthetic dry-run roles). Recorded in the plan; never for a real config.
//   node script/deploy/plan.mjs --verify-plan <plan.json> [--rpc <url>]   re-derive with the same inputs and diff
//   node script/deploy/plan.mjs --xchain --config deploy/xchain.config.json --deployer 0x... (--core-deployment <file>
//        | --simulate-core deploy/mainnet.config.json --core-deployer 0x...)   cross-chain ADD-ON plan (plan-xchain.mjs)
//   node script/deploy/plan.mjs --privacy --config deploy/privacy.config.json --deployer 0x... --core-deployment <file>
//        [--live-rpc <real chain rpc>]   privacy ADD-ON plan (plan-privacy.mjs); --live-rpc when --rpc is a local fork
//   node script/deploy/plan.mjs --vaultfactory --config deploy/vaultfactory.config.json --deployer 0x... --core-deployment <file>
//                                                        second vault factory ADD-ON plan (plan-vaultfactory.mjs)
//   node script/deploy/plan.mjs --agentwallet --config deploy/agentwallet.4663.config.json --deployer 0x... [--rpc <url>]
//                                                        agent wallet factory ADD-ON plan (plan-agentwallet.mjs; 4663 or 8453;
//                                                        deploy/agentwalletv2.<chainId>.config.json: the v2 factory)
//   node script/deploy/plan.mjs --relayfee --config deploy/relayfee.config.json --deployer 0x... --core-deployment <file>
//                                                        Relay fee wrapper ADD-ON plan (plan-relayfee.mjs)
//   node script/deploy/plan.mjs --swaprouter --config deploy/swaprouter.config.json --deployer 0x... --core-deployment <file>
//                                                        swap router ADD-ON plan (plan-swaprouter.mjs)
//   node script/deploy/plan.mjs --economics --config deploy/economics.config.json --deployer <roles.admin> --core-deployment <file>
//                                                        $LOCK buyback + burn ADD-ON plan (plan-economics.mjs)
//   node script/deploy/plan.mjs --rewards --config deploy/rewards.config.json --deployer 0x... --core-deployment <file>
//                                                        HoodLock eligibility ADD-ON plan (plan-economics.mjs)
//   node script/deploy/plan.mjs --base --config deploy/base.config.json --deployer 0x... --core-deployment deployments/4663/omega.json --rpc <Base rpc>
//   node script/deploy/plan.mjs --remote --config deploy/<chain>.config.json --deployer 0x... --core-deployment deployments/4663/omega.json --rpc <chain rpc>
//                                                        Omega on another chain (Base / Arbitrum One / OP Mainnet / Ethereum, plan-remote.mjs)
//   node script/deploy/plan.mjs --resume <plan.json> --done <steps sent> --config deploy/<chain>.config.json --rpc <chain rpc>
//                                                        the not-yet-sent rest of a plan at the deployer's current count,
//                                                        after a stray transaction moved it (plan-resume.mjs)
//
// Writes no file outside --out and a temporary directory under deployments/ (removed at exit). The scripts' own
// broadcast/ and cache/ records go to a temporary directory too (FOUNDRY_BROADCAST / FOUNDRY_CACHE_PATH), so a real
// deployment record in broadcast/ is never touched.
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak256, toBytes, getAddress } from '../../../packages/chain/node_modules/viem/_esm/index.js';
import {
  DEPLOY_PLAN_FORMAT,
  canonicalJson,
  computePlanHash,
  describeStep,
  planFingerprintLine,
  maskedCodeHash,
  predictCreateAddress,
  validatePlan,
} from '../../../packages/chain/src/deployPlan.ts';

const CONTRACTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FOUNDRY = path.join(os.homedir(), '.foundry/bin');
const FORGE = path.join(FOUNDRY, 'forge');
const ANVIL = path.join(FOUNDRY, 'anvil');
const DEFAULT_RPC = 'https://rpc.mainnet.chain.robinhood.com';
const TIME_SHIFT = 3 * 86400 + 4321; // second run: ~3 days later in block time
const CHEATCODES = '0x7109709ecfa91a80626ff3989d68f67f5b1dd12d';
const CONSOLE = '0x000000000000000000636f6e736f6c652e6c6f67';
const SCRIPTS = { main: 'script/deploy/DeployOmegaMainnet.s.sol', deferred: 'script/deploy/DeployOmegaDeferred.s.sol', verify: 'script/deploy/VerifyOmegaDeployment.s.sol' };

// ------------------------------------------------------------------------------------------------ args

const argv = process.argv.slice(2);
const notes = []; // --verify-plan: differences that do not affect what is signed
const opt = (k) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : undefined;
};
const flag = (k) => argv.includes(k);
const log = (...a) => console.error('[plan]', ...a);
const die = (m) => {
  console.error(`[plan] ERROR: ${m}`);
  process.exit(1);
};

// ------------------------------------------------------------------------------------------------ helpers

const sha256 = (buf) => '0x' + createHash('sha256').update(buf).digest('hex');
const lc = (a) => String(a).toLowerCase();
const isAddr = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
const ZERO = '0x0000000000000000000000000000000000000000';

function walk(dir, ext, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, ext, out);
    else if (p.endsWith(ext)) out.push(p);
  }
  return out;
}

/** sha256 over (relative path, sha256(content)) of every file, sorted: a git-less source fingerprint. */
function treeHash(dir, ext) {
  const files = walk(dir, ext).sort();
  const h = createHash('sha256');
  for (const f of files) h.update(`${path.relative(CONTRACTS, f)}\0${createHash('sha256').update(readFileSync(f)).digest('hex')}\n`);
  return { hash: '0x' + h.digest('hex'), count: files.length };
}

async function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.unref();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

let rpcId = 0;
async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message ?? JSON.stringify(j.error)}`);
  return j.result;
}

function run(cmd, args, env, timeoutMs = 30 * 60_000) {
  return new Promise((res) => {
    const p = spawn(cmd, args, { cwd: CONTRACTS, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const t = setTimeout(() => p.kill('SIGTERM'), timeoutMs);
    p.on('close', (code) => {
      clearTimeout(t);
      res({ code, out, err });
    });
  });
}

/** Last JSON object on stdout that has a `logs` array (forge --json script result). */
function scriptResult(out) {
  let best = null;
  for (const line of out.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const j = JSON.parse(t);
      if (Array.isArray(j.logs)) best = j;
    } catch {}
  }
  return best;
}

// ------------------------------------------------------------------------------------------------ anvil

class Fork {
  constructor() {
    this.proc = null;
    this.url = null;
  }
  async start(sourceRpc, forkBlock) {
    const port = await freePort();
    const args = ['--fork-url', sourceRpc, '--port', String(port), '--host', '127.0.0.1', '--silent'];
    if (forkBlock !== undefined) args.push('--fork-block-number', String(forkBlock));
    this.proc = spawn(ANVIL, args, { stdio: 'ignore' });
    this.url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 120; i++) {
      try {
        await rpc(this.url, 'eth_chainId');
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
      if (this.proc.exitCode !== null) throw new Error('anvil exited; is the source RPC reachable?');
    }
    const client = await rpc(this.url, 'web3_clientVersion');
    if (!/^anvil/i.test(client)) throw new Error(`not our anvil on ${this.url}: ${client}`);
    log(`local fork: anvil pid ${this.proc.pid} on ${this.url}`);
    return this.url;
  }
  /** Broadcasts are only ever pointed here: our own anvil process, alive, on 127.0.0.1. */
  async assertOurs() {
    if (!this.proc || this.proc.exitCode !== null) throw new Error('local anvil is not running');
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(this.url)) throw new Error('refusing a non-local RPC for broadcasting');
    const client = await rpc(this.url, 'web3_clientVersion');
    if (!/^anvil/i.test(client)) throw new Error('refusing to broadcast: RPC is not anvil');
  }
  stop() {
    if (this.proc && this.proc.exitCode === null) this.proc.kill('SIGTERM');
  }
}

// ------------------------------------------------------------------------------------------------ artifacts

let artifactIndex = null;
function artifactsNamed(name) {
  if (!artifactIndex) {
    artifactIndex = new Map();
    const outDir = path.join(CONTRACTS, 'out');
    for (const f of existsSync(outDir) ? walk(outDir, '.json') : []) {
      const n = path.basename(f, '.json');
      if (!artifactIndex.has(n)) artifactIndex.set(n, []);
      artifactIndex.get(n).push(f);
    }
  }
  return artifactIndex.get(name) ?? [];
}

/** Compiled artifact whose creation code is a prefix of `initcode` (the exact source of this CREATE). */
function matchArtifact(name, initcode) {
  if (!name) return null;
  for (const f of artifactsNamed(name)) {
    try {
      const a = JSON.parse(readFileSync(f, 'utf8'));
      const bc = a.bytecode?.object;
      if (bc && bc.length > 2 && lc(initcode).startsWith(lc(bc))) return { file: path.relative(CONTRACTS, f), artifact: a };
    } catch {}
  }
  return null;
}

/** Immutable byte ranges [start, length] of a runtime artifact. */
function immutableRanges(artifact) {
  const refs = artifact?.deployedBytecode?.immutableReferences ?? {};
  return Object.values(refs).flat().map((r) => [r.start, r.length]);
}

// ------------------------------------------------------------------------------------------------ one fork run

function forgeEnv(tmp, extra) {
  const env = { ...process.env, PATH: `${FOUNDRY}:${process.env.PATH}`, FOUNDRY_BROADCAST: tmp.broadcast, FOUNDRY_CACHE_PATH: tmp.cache, ...extra };
  for (const k of ['ETH_RPC_URL', 'FOUNDRY_ETH_RPC_URL', 'PRIVATE_KEY', 'ETH_PRIVATE_KEY', 'ETH_KEYSTORE', 'ETH_PASSWORD', 'ETH_FROM']) delete env[k];
  return env;
}

async function broadcastPhase(fork, tmp, script, cfgRel, depRel, deployer, extraEnv = {}) {
  await fork.assertOurs();
  rmSync(path.join(tmp.broadcast, path.basename(script)), { recursive: true, force: true });
  rmSync(path.join(tmp.cache, path.basename(script)), { recursive: true, force: true });
  const env = forgeEnv(tmp, { OMEGA_DEPLOY_CONFIG: cfgRel, ...(depRel ? { OMEGA_DEPLOYMENT: depRel } : {}), ...extraEnv });
  const r = await run(FORGE, ['script', script, '--rpc-url', fork.url, '--sender', deployer, '--unlocked', '--broadcast', '--slow', '--json'], env);
  const res = scriptResult(r.out);
  if (r.code !== 0 || !res) {
    const msg = (r.err + '\n' + r.out).split('\n').filter((l) => /error|revert|Error|Config|failed/i.test(l)).slice(0, 12).join('\n');
    throw new Error(`${path.basename(script)} failed on the fork (exit ${r.code}):\n${msg || r.err.slice(-2000)}`);
  }
  const bfile = path.join(tmp.broadcast, path.basename(script), String(await rpc(fork.url, 'eth_chainId').then((c) => Number(c))), 'run-latest.json');
  const b = existsSync(bfile) ? JSON.parse(readFileSync(bfile, 'utf8')) : { transactions: [], receipts: [] };
  return { logs: res.logs, broadcast: b };
}

async function verifyReads(fork, tmp, cfgRel, depRel, deployedSet, verifyScript = SCRIPTS.verify, extraEnv = {}) {
  const env = forgeEnv(tmp, { OMEGA_DEPLOY_CONFIG: cfgRel, OMEGA_DEPLOYMENT: depRel, ...extraEnv });
  const r = await run(FORGE, ['script', verifyScript, '--rpc-url', fork.url, '--json', '-vvvv'], env);
  const res = scriptResult(r.out);
  if (!res) throw new Error(`VerifyOmegaDeployment produced no result (exit ${r.code}):\n${r.err.slice(-2000)}`);
  const exec = (res.traces ?? []).find(([kind]) => kind === 'Execution');
  if (!exec) throw new Error('VerifyOmegaDeployment: no execution trace (forge --json -vvvv)');
  const nodes = exec[1].arena;
  const root = nodes.find((n) => n.trace.depth === 0);
  const script = lc(root.trace.address);
  const checks = [];
  let reads = [];
  for (const n of nodes) {
    const t = n.trace;
    if (t.depth !== 1 || n.parent !== root.idx) continue;
    const to = lc(t.address);
    if (to === CHEATCODES || to === script) continue;
    if (to === CONSOLE) {
      const line = consoleLine(t);
      if (line !== null) {
        checks.push({ label: line, reads });
        reads = [];
      }
      continue;
    }
    if (t.kind !== 'STATICCALL' && t.kind !== 'CALL') continue;
    reads.push({
      from: lc(t.caller) === script ? null : getAddress(t.caller),
      to: getAddress(t.address),
      data: t.data,
      expectOk: !!t.success,
      expectOutput: t.output ?? '0x',
      signature: t.decoded?.call_data?.signature ?? null,
      target: deployedSet.has(to) ? 'deployed' : 'external',
      dynamic: false,
    });
  }
  if (reads.length) checks.push({ label: '(reads after the last log line)', reads });
  const passed = res.logs.filter((l) => /^PASS /.test(l)).length;
  const failed = res.logs.filter((l) => /^FAIL /.test(l)).length;
  if (r.code !== 0 || failed > 0) throw new Error(`VerifyOmegaDeployment failed on the fork (${failed} FAIL):\n${res.logs.filter((l) => /^FAIL /.test(l)).join('\n')}`);
  return { checks: checks.filter((c) => c.reads.length > 0 || /^(PASS|FAIL|SKIP) /.test(c.label)), passed, failed, logs: res.logs };
}

/** The text of a console.log(string[, ...]) call from the trace (decoded by forge). */
function consoleLine(t) {
  const cd = t.decoded?.call_data;
  if (!cd) return null;
  const args = (cd.args ?? []).map((a) => (typeof a === 'string' && a.startsWith('"') && a.endsWith('"') ? JSON.parse(a) : String(a)));
  return args.join(' ');
}

async function codeOf(url, a) {
  return rpc(url, 'eth_getCode', [a, 'latest']);
}

// ------------------------------------------------------------------------------------------------ the generator

async function generate(o) {
  const cfgPath = path.resolve(o.config);
  const defPath = path.resolve(o.deferredConfig ?? o.config);
  const cfgRaw = readFileSync(cfgPath);
  const defRaw = readFileSync(defPath);
  const cfg = JSON.parse(cfgRaw);
  const defCfg = JSON.parse(defRaw);
  if (!isAddr(o.deployer)) die('--deployer must be an address');
  const deployer = getAddress(o.deployer);
  if (lc(cfg.deployer) !== lc(deployer)) die(`--deployer ${deployer} differs from config.deployer ${cfg.deployer}: the scripts refuse any other sender`);
  if (lc(defCfg.deployer) !== lc(deployer) || canonicalJson(defCfg.roles) !== canonicalJson(cfg.roles) || defCfg.chainId !== cfg.chainId) {
    die('--deferred-config must have the same chainId, deployer and roles as --config');
  }

  const t0 = Date.now();
  const tmpRel = `deployments/.plan-tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  const tmpAbs = path.join(CONTRACTS, tmpRel);
  const sys = mkdtempSync(path.join(os.tmpdir(), 'omega-plan-'));
  const tmp = { broadcast: path.join(sys, 'broadcast'), cache: path.join(sys, 'cache') };
  mkdirSync(tmpAbs, { recursive: true });
  mkdirSync(tmp.cache, { recursive: true });
  // Reuse the compile cache so forge does not rebuild everything into out/.
  for (const f of ['solidity-files-cache.json']) if (existsSync(path.join(CONTRACTS, 'cache', f))) cpSync(path.join(CONTRACTS, 'cache', f), path.join(tmp.cache, f));
  const fork = new Fork();
  const cleanup = () => {
    fork.stop();
    rmSync(tmpAbs, { recursive: true, force: true });
    rmSync(sys, { recursive: true, force: true });
  };
  process.on('SIGINT', () => (cleanup(), process.exit(130)));
  try {
    const depRel = `${tmpRel}/deployment.json`;
    const mainCfgRel = `${tmpRel}/main.config.json`;
    const deferredCfgRel = `${tmpRel}/deferred.config.json`;
    writeFileSync(path.join(CONTRACTS, mainCfgRel), JSON.stringify({ ...cfg, output: depRel }, null, 2));
    writeFileSync(path.join(CONTRACTS, deferredCfgRel), JSON.stringify({ ...defCfg, output: depRel }, null, 2));

    const url = await fork.start(o.rpc, o.forkBlock);
    const chainId = Number(await rpc(url, 'eth_chainId'));
    if (chainId !== cfg.chainId) throw new Error(`source chain is ${chainId}, config says ${cfg.chainId}`);
    const sourceClient = await rpc(o.rpc, 'web3_clientVersion').catch(() => 'unknown');
    const forkBlock = Number(await rpc(url, 'eth_blockNumber'));
    const startNonce = Number(await rpc(url, 'eth_getTransactionCount', [deployer, 'latest']));
    const realBalance = BigInt(await rpc(url, 'eth_getBalance', [deployer, 'latest']));
    const deployerCode = await codeOf(url, deployer);
    const adjustments = [];
    const warnings = [];
    if (deployerCode !== '0x' && !/^0xef0100/i.test(deployerCode)) warnings.push(`The deployer ${deployer} has contract code. Use a plain wallet account (EOA).`);
    if (/^0xef0100/i.test(deployerCode)) warnings.push(`The deployer ${deployer} has an EIP-7702 delegation. Remove it before deploying.`);
    await rpc(url, 'anvil_impersonateAccount', [deployer]);
    if (realBalance < 10n ** 20n) {
      await rpc(url, 'anvil_setBalance', [deployer, '0x' + (10n ** 20n).toString(16)]);
      // No wei amount in the text: adjustments are part of the fingerprint (computePlanHash), and topping up the
      // deployer must not change it. The real balance is kept in generation.deployerBalanceWei.
      adjustments.push('deployer balance on the LOCAL fork set to 100 ETH so the scripts can run (real balance: generation.deployerBalanceWei); the page checks the real balance');
    }
    // Anvil has no ArbOS precompiles. When the config asks the scripts to check ArbSys(0x64).arbChainID(), check it
    // here against the LIVE source RPC first, then give the local fork a stand-in that answers only that value.
    const needsArbSys = cfg.fees?.wrappers?.requireArbSys === true || (cfg.deploy?.privacy && cfg.privacy?.shieldedActions?.requireArbSys === true);
    if (needsArbSys && (await codeOf(url, '0x0000000000000000000000000000000000000064')).length <= 4) {
      const live = await rpc(o.rpc, 'eth_call', [{ to: '0x0000000000000000000000000000000000000064', data: '0xd127f54a' }, 'latest']).catch((e) => { throw new Error(`ArbSys(0x64).arbChainID() failed on the live RPC: ${e.message}`); });
      if (BigInt(live) !== BigInt(cfg.chainId)) throw new Error(`ArbSys(0x64).arbChainID() on the live RPC is ${BigInt(live)}, config says ${cfg.chainId}`);
      const id = cfg.chainId.toString(16).padStart(4, '0');
      if (id.length !== 4) throw new Error('chain id does not fit the ArbSys stand-in');
      await rpc(url, 'anvil_setCode', ['0x0000000000000000000000000000000000000064', `0x61${id}60005260206000f3`]);
      adjustments.push(`ArbSys(0x64).arbChainID() checked on the live RPC (= ${cfg.chainId}); the LOCAL fork got a stand-in returning it, because anvil has no ArbOS precompiles`);
    }
    if (o.placeholderRoleCode) {
      for (const [k, a] of Object.entries(cfg.roles)) {
        if (k.startsWith('_') || !isAddr(a)) continue;
        if ((await codeOf(url, a)) === '0x') {
          await rpc(url, 'anvil_setCode', [a, '0x00']);
          adjustments.push(`TEST ONLY: roles.${k} ${a} has no code on the source chain; a 1-byte placeholder was set on the local fork`);
        }
      }
      warnings.push('TEST-ONLY plan: --placeholder-role-code gave role addresses placeholder code on the fork. Do not sign this plan on mainnet.');
    }

    // Run A, then the same from the same snapshot ~3 days later (run B) to find time-dependent values.
    const snap = await rpc(url, 'evm_snapshot');
    log(`run A: fork block ${forkBlock}, deployer nonce ${startNonce}`);
    const A = await runAllWithVerify(fork, tmp, { deployer, mainCfgRel, deferredCfgRel, depRel });
    await rpc(url, 'evm_revert', [snap]);
    await rpc(url, 'evm_increaseTime', [TIME_SHIFT]);
    await rpc(url, 'evm_mine');
    log('run B: same snapshot, +3 days block time');
    const B = await runAllWithVerify(fork, tmp, { deployer, mainCfgRel, deferredCfgRel, depRel });

    // ---------------------------------------------------------------- assemble
    const labels = buildLabels(cfg, defCfg, A.phases.at(-1).deploymentAfter, deployer);
    const phases = [];
    let index = 0;
    let gasTotal = 0;
    for (let p = 0; p < A.phases.length; p++) {
      const pa = A.phases[p];
      const pb = B.phases[p];
      const ta = pa.broadcast.transactions;
      const tb = pb.broadcast.transactions;
      if (ta.length !== tb.length) throw new Error(`${pa.id}: run A sent ${ta.length} transactions, run B ${tb.length}: the script is not deterministic`);
      const steps = [];
      for (let i = 0; i < ta.length; i++) {
        const t = ta[i];
        const u = tb[i];
        const tx = t.transaction;
        const rcpt = pa.broadcast.receipts.find((r) => lc(r.transactionHash) === lc(t.hash));
        if (!rcpt || rcpt.status !== '0x1') throw new Error(`${pa.id} tx ${i}: no successful receipt on the fork`);
        if (lc(tx.from) !== lc(deployer)) throw new Error(`${pa.id} tx ${i}: sender ${tx.from} is not the deployer`);
        const nonce = Number(tx.nonce);
        if (nonce !== startNonce + index) throw new Error(`${pa.id} tx ${i}: nonce ${nonce}, expected ${startNonce + index}`);
        if (lc(tx.to ?? '') !== lc(u.transaction.to ?? '') || lc(tx.value ?? '0x0') !== lc(u.transaction.value ?? '0x0')) throw new Error(`${pa.id} tx ${i}: recipient or value differs between runs`);
        const isCreate = t.transactionType === 'CREATE';
        if (!isCreate && t.transactionType !== 'CALL') throw new Error(`${pa.id} tx ${i}: unsupported transaction type ${t.transactionType}`);
        const timeDependentData = lc(tx.input) !== lc(u.transaction.input);
        if (timeDependentData) warnings.push(`Step ${index + 1} (${t.contractName ?? 'contract'}${t.function ? '.' + t.function : ''}): its data depends on the block time when the plan was made.`);
        let runtimeCode = null;
        let initcodeMatchesArtifact = null;
        let expectedAddress = null;
        if (isCreate) {
          expectedAddress = getAddress(t.contractAddress);
          if (lc(predictCreateAddress(deployer, nonce)) !== lc(expectedAddress)) throw new Error(`${pa.id} tx ${i}: forge address ${expectedAddress} != CREATE(deployer, ${nonce})`);
          const art = matchArtifact(t.contractName, tx.input);
          initcodeMatchesArtifact = t.contractName ? !!art : null;
          if (t.contractName && !art) warnings.push(`Step ${index + 1}: init code of ${t.contractName} does not start with the compiled artifact in out/ (rebuild, then regenerate).`);
          runtimeCode = codeEntry(pa.codes[lc(expectedAddress)], pb.codes[lc(expectedAddress)], art?.artifact, `${t.contractName ?? 'raw bytecode'} at step ${index + 1}`);
        }
        const additionalContracts = (t.additionalContracts ?? []).map((ac) => {
          const art = ac.contractName ? matchArtifact(ac.contractName, ac.initCode ?? '0x') : null;
          return { address: getAddress(ac.address), contractName: ac.contractName ?? null, runtimeCode: codeEntry(pa.codes[lc(ac.address)], pb.codes[lc(ac.address)], art?.artifact, `${ac.contractName} (created by step ${index + 1})`) };
        });
        const gasUsed = Number(BigInt(rcpt.gasUsed));
        gasTotal += gasUsed;
        const step = {
          index,
          phase: pa.id,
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
        steps.push(step);
        index++;
      }
      const verification = pa.verify
        ? {
            script: SCRIPTS.verify,
            checks: mergeReads(pa.verify.checks, pb.verify.checks, pa.id),
            forkPassed: pa.verify.passed,
            forkFailed: pa.verify.failed,
          }
        : null;
      phases.push({
        id: pa.id,
        title: pa.id === 'main' ? 'Deploy the Omega contracts' : 'Deferred parts (need $LOCK / $OMEGA or later decisions)',
        script: pa.script,
        configSha256: sha256(p === 0 ? cfgRaw : defRaw),
        steps,
        verification,
        notes: pa.logs.filter((l) => /^(SKIPPED|WARNING|nothing to deploy|PoolRegistry:|PrivacyPoolRegistry:|TeamTreasuryLedger destination)/.test(l)),
        deploymentAfter: pa.deploymentAfter,
        safeActions: safeActionsFrom(pa.logs, cfg.roles, labels, deployer),
      });
    }

    const src = treeHash(path.join(CONTRACTS, 'src'), '.sol');
    const scr = treeHash(path.join(CONTRACTS, 'script/deploy'), '.sol');
    const forgeVersion = execFileSync(FORGE, ['--version'], { encoding: 'utf8' }).split('\n')[0].trim();
    const solc = readFileSync(path.join(CONTRACTS, 'foundry.toml'), 'utf8').match(/solc_version\s*=\s*"([^"]+)"/)?.[1] ?? 'unknown';
    const roles = Object.fromEntries(Object.entries(cfg.roles).filter(([k, v]) => !k.startsWith('_') && isAddr(v)).map(([k, v]) => [k, getAddress(v)]));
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
      phases,
      totals: { steps: index, gasUsedOnFork: gasTotal },
      warnings: [...new Set(warnings)],
      generation: {
        generatedAt: new Date().toISOString(),
        tool: 'contracts/script/deploy/plan.mjs',
        sourceRpc: o.rpc,
        sourceClient,
        forkBlock,
        deferredConfig: path.basename(defPath),
        deferredConfigSha256: sha256(defRaw),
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

/** Main, verify(main), deferred, verify(deferred): verification of each phase on the state right after it. */
async function runAllWithVerify(fork, tmp, inputs) {
  const { deployer, mainCfgRel, deferredCfgRel, depRel } = inputs;
  const phases = [];
  const created = new Set();
  const collect = (b) => {
    for (const t of b.transactions) {
      if (t.transactionType === 'CREATE' && t.contractAddress) created.add(lc(t.contractAddress));
      for (const a of t.additionalContracts ?? []) created.add(lc(a.address));
    }
  };
  for (const [id, script, cfgRel] of [
    ['main', SCRIPTS.main, mainCfgRel],
    ['deferred', SCRIPTS.deferred, deferredCfgRel],
  ]) {
    const r = await broadcastPhase(fork, tmp, script, cfgRel, id === 'main' ? null : depRel, deployer);
    collect(r.broadcast);
    const deploymentAfter = JSON.parse(readFileSync(path.join(CONTRACTS, depRel), 'utf8'));
    log(`  ${id}: ${r.broadcast.transactions.length} transactions`);
    const verify = r.broadcast.transactions.length > 0 ? await verifyReads(fork, tmp, cfgRel, depRel, created) : null;
    if (verify) log(`  verify after ${id}: ${verify.passed} PASS, ${verify.checks.reduce((n, c) => n + c.reads.length, 0)} reads`);
    phases.push({ id, script, logs: r.logs, broadcast: r.broadcast, deploymentAfter, verify, codes: {} });
  }
  for (const a of created) {
    const code = await codeOf(fork.url, a);
    for (const ph of phases) ph.codes[a] = code;
  }
  return { phases };
}

/** Runtime-code entry: exact hash, plus a mask over immutables whose value differs between the two runs. */
function codeEntry(a, b, artifact, what) {
  if (!a || a === '0x') throw new Error(`${what}: no code on the fork`);
  if (!b || (a.length !== b.length)) throw new Error(`${what}: code length differs between the two runs`);
  const ba = toBytes(a);
  const bb = toBytes(b);
  const ranges = [];
  if (a !== b) {
    const imm = immutableRanges(artifact);
    const diffAt = [];
    for (let i = 0; i < ba.length; i++) if (ba[i] !== bb[i]) diffAt.push(i);
    for (const [s, l] of imm) if (diffAt.some((i) => i >= s && i < s + l)) ranges.push([s, l]);
    // Raw bytecode (no artifact) or a difference outside a known immutable: mask the 32-byte word ending there.
    for (const i of diffAt) if (!ranges.some(([s, l]) => i >= s && i < s + l)) ranges.push([Math.max(0, i - 31), Math.min(32, i + 1)]);
    ranges.sort((x, y) => x[0] - y[0]);
  }
  return { hash: keccak256(a), length: ba.length, mask: ranges, maskedHash: maskedCodeHash(a, ranges) };
}

function mergeReads(ca, cb, phase) {
  const flat = (cs) => cs.flatMap((c) => c.reads);
  const fa = flat(ca);
  const fb = flat(cb);
  if (fa.length !== fb.length) throw new Error(`${phase}: the verification script made ${fa.length} reads in run A and ${fb.length} in run B`);
  let k = 0;
  return ca.map((c) => ({
    label: c.label,
    reads: c.reads.map((r) => {
      const s = fb[k++];
      if (lc(s.to) !== lc(r.to)) throw new Error(`${phase}: verification read ${k} targets differ between runs`);
      const dynamic = lc(s.data) !== lc(r.data) || lc(s.expectOutput) !== lc(r.expectOutput) || s.expectOk !== r.expectOk;
      return { ...r, data: lc(r.data), expectOutput: lc(r.expectOutput), dynamic };
    }),
  }));
}

/** "ADMIN MULTISIG ACTION (one-shot): to 0x..." followed by a 0x-calldata line → a Safe transaction for roles.admin. */
function safeActionsFrom(logs, roles, labels, deployer) {
  const out = [];
  for (let i = 0; i < logs.length; i++) {
    const m = logs[i].match(/^([A-Z][A-Z_ ]*?) MULTISIG ACTION(.*?):?\s*to (0x[0-9a-fA-F]{40})/);
    if (!m) continue;
    const data = (logs[i + 1] ?? '').trim();
    if (!/^0x[0-9a-fA-F]*$/.test(data)) throw new Error(`multisig action without calldata after: ${logs[i]}`);
    const role = m[1].toLowerCase().replace(/ (.)/g, (_, c) => c.toUpperCase());
    if (!isAddr(roles[role])) throw new Error(`multisig action for unknown role "${role}": ${logs[i]}`);
    const to = getAddress(m[3]);
    const target = labels.addresses[lc(to)] ?? to;
    out.push({ safeRole: role, safe: getAddress(roles[role]), to, value: '0', data: lc(data), summary: `${m[1].trim()} multisig${m[2]}: call ${data.slice(0, 10)} on ${target}` });
    i++;
  }
  return out;
}

/** Address labels from the config (JSON path) and the deployment file, and bytes32 labels for role / product ids. */
function buildLabels(cfg, defCfg, deployment, deployer) {
  const addresses = {};
  const put = (a, l) => {
    if (!isAddr(a) || lc(a) === ZERO || lc(a) === lc(deployer)) return;
    if (!addresses[lc(a)]) addresses[lc(a)] = l;
  };
  for (const [k, v] of Object.entries(cfg.roles ?? {})) if (!k.startsWith('_')) put(v, `roles.${k} (multisig)`);
  for (const [k, v] of Object.entries(deployment)) if (k !== 'deployer') put(v, `${k} (new)`);
  const visit = (o, p) => {
    if (Array.isArray(o)) o.forEach((x, i) => visit(x, `${p}[${i}]`));
    else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) !k.startsWith('_') && visit(v, p ? `${p}.${k}` : k);
    else if (typeof o === 'string') put(o, `config ${p}`);
  };
  visit(cfg, '');
  visit(defCfg, '');
  const bytes32 = { ['0x' + '0'.repeat(64)]: 'DEFAULT_ADMIN_ROLE' };
  const strings = new Set();
  for (const f of [...walk(path.join(CONTRACTS, 'src'), '.sol'), ...walk(path.join(CONTRACTS, 'script/deploy'), '.sol')]) {
    for (const m of readFileSync(f, 'utf8').matchAll(/keccak256\(\s*(?:bytes\()?\s*"([A-Za-z0-9_.\-]{2,80})"/g)) strings.add(m[1]);
  }
  const cfgStrings = (o) => (Array.isArray(o) ? o.flatMap(cfgStrings) : o && typeof o === 'object' ? Object.entries(o).flatMap(([k, v]) => [k, ...cfgStrings(v)]) : typeof o === 'string' ? [o] : []);
  for (const s of cfgStrings(cfg)) if (/^[A-Za-z0-9_.\-]{2,80}$/.test(s) && !isAddr(s)) strings.add(s);
  for (const s of strings) {
    const h = keccak256(toBytes(s));
    if (!bytes32[h]) bytes32[h] = s;
  }
  return { addresses, bytes32 };
}

// ------------------------------------------------------------------------------------------------ main

if (flag('--help') || argv.length === 0) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 26).join('\n'));
  process.exit(0);
}

const rpcUrl = opt('--rpc') ?? DEFAULT_RPC;
if (flag('--verify-plan')) {
  const file = opt('--verify-plan');
  const old = JSON.parse(readFileSync(file, 'utf8'));
  const v = validatePlan(old, { chainId: old.chainId });
  if (!v.ok) die(`plan file fails its own checks:\n${v.problems.map((x) => `  ${x.where}: ${x.problem}`).join('\n')}`);
  const g = old.generation ?? {};
  const cfgPath = opt('--config') ?? path.join(CONTRACTS, 'deploy', old.config.file);
  const defPath = opt('--deferred-config') ?? (g.deferredConfig ? path.join(path.dirname(cfgPath), g.deferredConfig) : cfgPath);
  if (sha256(readFileSync(cfgPath)) !== old.config.sha256) die(`config ${cfgPath} is not the one the plan was made from (sha256 differs)`);
  const fresh = await generate({ config: cfgPath, deferredConfig: defPath, deployer: old.deployer, rpc: rpcUrl, forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined, placeholderRoleCode: (g.forkAdjustments ?? []).some((a) => /TEST ONLY/.test(a)) });
  const diffs = diffPlans(old, fresh);
  if (diffs.length) {
    for (const n of notes) console.log(`NOTE ${n}`);
    console.log(`DIFFERENT: ${diffs.length} difference(s) between ${file} and a fresh derivation`);
    for (const d of diffs.slice(0, 40)) console.log(`  ${d}`);
    process.exit(2);
  }
  for (const n of notes) console.log(`NOTE ${n}`);
  console.log(`SAME: ${file} re-derived identically (${planFingerprintLine(old)}, ${old.totals.steps} steps, nonce ${old.startNonce})`);
  process.exit(0);
}

if (flag('--xchain')) {
  const { generateXChain } = await import('./plan-xchain.mjs');
  const xcfg = opt('--config');
  if (!xcfg || !opt('--deployer')) die('usage: plan.mjs --xchain --config <xchain.config.json> --deployer <address> (--core-deployment <file> | --simulate-core <core config> --core-deployer <address>) [--out plan.json]');
  const plan = await generateXChain(
    { config: xcfg, deployer: opt('--deployer'), rpc: rpcUrl, forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined, coreDeployment: opt('--core-deployment'), simulateCore: opt('--simulate-core'), coreDeployer: opt('--core-deployer') },
    { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, forgeEnv, run, FORGE },
  );
  const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-xchain-${plan.chainId}-${plan.deployer.slice(0, 10)}-${plan.startNonce}.json`));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(`wrote ${out}`);
  console.log(planFingerprintLine(plan));
  console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
  console.log(`${plan.totals.steps} steps · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
  for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification ? p.verification.checks.reduce((n, c) => n + c.reads.length, 0) + ' verification reads, ' + p.verification.forkPassed + ' PASS' : 'no verification'}, ${p.safeActions.length} multisig action(s)`);
  for (const w of plan.warnings) console.log(`WARNING ${w}`);
  process.exit(0);
}

if (flag('--privacy')) {
  const { generatePrivacy } = await import('./plan-privacy.mjs');
  const pcfg = opt('--config');
  if (!pcfg || !opt('--deployer')) die('usage: plan.mjs --privacy --config <privacy.config.json> --deployer <address> --core-deployment <file> [--out plan.json]');
  const plan = await generatePrivacy(
    { config: pcfg, deployer: opt('--deployer'), rpc: rpcUrl, liveRpc: opt('--live-rpc'), forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined, coreDeployment: opt('--core-deployment') },
    { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, forgeEnv, run, FORGE },
  );
  const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-privacy-${plan.chainId}-${plan.deployer.slice(0, 10)}-${plan.startNonce}.json`));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(`wrote ${out}`);
  console.log(planFingerprintLine(plan));
  console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
  console.log(`${plan.totals.steps} steps · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
  for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification ? p.verification.checks.reduce((n, c) => n + c.reads.length, 0) + ' verification reads, ' + p.verification.forkPassed + ' PASS' : 'no verification'}, ${p.safeActions.length} multisig action(s)`);
  for (const w of plan.warnings) console.log(`WARNING ${w}`);
  process.exit(0);
}

for (const kind of ['economics', 'rewards']) {
  if (!flag(`--${kind}`)) continue;
  const { generateEconomics } = await import('./plan-economics.mjs');
  const ecfg = opt('--config');
  if (!ecfg || !opt('--deployer') || !opt('--core-deployment')) die(`usage: plan.mjs --${kind} --config <${kind}.config.json> --deployer <address> --core-deployment <file> [--out plan.json]`);
  const plan = await generateEconomics(
    { config: ecfg, deployer: opt('--deployer'), rpc: rpcUrl, forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined, coreDeployment: opt('--core-deployment') },
    { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, forgeEnv, run, FORGE },
    kind,
  );
  const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-${kind}-${plan.chainId}-${plan.deployer.slice(0, 10)}-${plan.startNonce}.json`));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(`wrote ${out}`);
  console.log(planFingerprintLine(plan));
  console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
  console.log(`${plan.totals.steps} steps · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
  for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification ? p.verification.checks.reduce((n, c) => n + c.reads.length, 0) + ' verification reads, ' + p.verification.forkPassed + ' PASS' : 'no verification'}, ${p.safeActions.length} multisig action(s)`);
  for (const w of plan.warnings) console.log(`WARNING ${w}`);
  process.exit(0);
}

if (flag('--swaprouter')) {
  const { generateSwapRouter } = await import('./plan-swaprouter.mjs');
  const scfg = opt('--config');
  if (!scfg || !opt('--deployer') || !opt('--core-deployment')) die('usage: plan.mjs --swaprouter --config <swaprouter.config.json> --deployer <address> --core-deployment <file> [--out plan.json]');
  const plan = await generateSwapRouter(
    { config: scfg, deployer: opt('--deployer'), rpc: rpcUrl, forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined, coreDeployment: opt('--core-deployment') },
    { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, forgeEnv, run, FORGE },
  );
  const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-swaprouter-${plan.chainId}-${plan.deployer.slice(0, 10)}-${plan.startNonce}.json`));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(`wrote ${out}`);
  console.log(planFingerprintLine(plan));
  console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
  console.log(`${plan.totals.steps} steps · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
  for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification ? p.verification.checks.reduce((n, c) => n + c.reads.length, 0) + ' verification reads, ' + p.verification.forkPassed + ' PASS' : 'no verification'}, ${p.safeActions.length} multisig action(s)`);
  for (const w of plan.warnings) console.log(`WARNING ${w}`);
  process.exit(0);
}

if (flag('--ethereum')) {
  const { generateEthereumFees } = await import('./plan-ethereum.mjs');
  const ecfg2 = opt('--config');
  if (!ecfg2 || !opt('--deployer') || !opt('--core-deployment') || !opt('--rpc')) die('usage: plan.mjs --ethereum --config <ethereum.config.json> --deployer <address> --core-deployment deployments/4663/omega.json --rpc <ethereum rpc> [--out plan.json]');
  const plan = await generateEthereumFees(
    { config: ecfg2, deployer: opt('--deployer'), rpc: rpcUrl, forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined, coreDeployment: opt('--core-deployment') },
    { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, forgeEnv, run, FORGE },
  );
  const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-ethereum-${plan.chainId}-${plan.deployer.slice(0, 10)}-${plan.startNonce}.json`));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(`wrote ${out}`);
  console.log(planFingerprintLine(plan));
  console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
  console.log(`${plan.totals.steps} steps · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
  for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification ? p.verification.checks.reduce((n, c) => n + c.reads.length, 0) + ' verification reads, ' + p.verification.forkPassed + ' PASS' : 'no verification'}, ${p.safeActions.length} multisig action(s)`);
  for (const w of plan.warnings) console.log(`WARNING ${w}`);
  process.exit(0);
}

if (flag('--base')) {
  const { generateBase } = await import('./plan-remote.mjs');
  const ecfg2 = opt('--config');
  if (!ecfg2 || !opt('--deployer') || !opt('--core-deployment') || !opt('--rpc')) die('usage: plan.mjs --base --config deploy/base.config.json --deployer <address> --core-deployment deployments/4663/omega.json --rpc https://mainnet.base.org [--out plan.json]');
  const plan = await generateBase(
    { config: ecfg2, deployer: opt('--deployer'), rpc: rpcUrl, forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined, coreDeployment: opt('--core-deployment') },
    { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, forgeEnv, run, FORGE },
  );
  const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-base-${plan.chainId}-${plan.deployer.slice(0, 10)}-${plan.startNonce}.json`));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(`wrote ${out}`);
  console.log(planFingerprintLine(plan));
  console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
  console.log(`${plan.totals.steps} steps · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
  for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification ? p.verification.checks.reduce((n, c) => n + c.reads.length, 0) + ' verification reads, ' + p.verification.forkPassed + ' PASS' : 'no verification'}, ${p.safeActions.length} multisig action(s)`);
  for (const w of plan.warnings) console.log(`WARNING ${w}`);
  process.exit(0);
}

if (flag('--remote')) {
  const { generateRemote } = await import('./plan-remote.mjs');
  const ecfg2 = opt('--config');
  if (!ecfg2 || !opt('--deployer') || !opt('--core-deployment') || !opt('--rpc')) die('usage: plan.mjs --remote --config deploy/<chain>.config.json --deployer <address> --core-deployment deployments/4663/omega.json --rpc <chain rpc> [--out plan.json]');
  const plan = await generateRemote(
    { config: ecfg2, deployer: opt('--deployer'), rpc: rpcUrl, forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined, coreDeployment: opt('--core-deployment') },
    { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, forgeEnv, run, FORGE },
  );
  const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-remote-${plan.chainId}-${plan.deployer.slice(0, 10)}-${plan.startNonce}.json`));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(`wrote ${out}`);
  console.log(planFingerprintLine(plan));
  console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
  console.log(`${plan.totals.steps} steps · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
  for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification ? p.verification.checks.reduce((n, c) => n + c.reads.length, 0) + ' verification reads, ' + p.verification.forkPassed + ' PASS' : 'no verification'}, ${p.safeActions.length} multisig action(s)`);
  for (const w of plan.warnings) console.log(`WARNING ${w}`);
  process.exit(0);
}

if (flag('--resume')) {
  const { generateResume } = await import('./plan-resume.mjs');
  const rplan = opt('--resume');
  const rdone = Number(opt('--done'));
  if (!rplan || !opt('--config') || !opt('--rpc') || !Number.isInteger(rdone)) die('usage: plan.mjs --resume <plan.json> --done <steps sent> --config deploy/<chain>.config.json --rpc <chain rpc> [--out plan.json]');
  const plan = await generateResume(
    { plan: rplan, done: rdone, config: opt('--config'), rpc: rpcUrl },
    { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, forgeEnv, run, FORGE },
  );
  const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-${plan.phases[0].id}-${plan.chainId}-${plan.deployer.slice(0, 10)}-resume-${plan.startNonce}.json`));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(`wrote ${out}`);
  console.log(planFingerprintLine(plan));
  console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
  console.log(`${plan.totals.steps} steps · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
  for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification.checks.reduce((n, c) => n + c.reads.length, 0)} verification reads, ${p.verification.forkPassed} PASS, ${p.safeActions.length} multisig action(s)`);
  for (const w of plan.warnings) console.log(`WARNING ${w}`);
  process.exit(0);
}

if (flag('--vaultfactory')) {
  const { generateVaultFactory } = await import('./plan-vaultfactory.mjs');
  const vcfg = opt('--config');
  if (!vcfg || !opt('--deployer') || !opt('--core-deployment')) die('usage: plan.mjs --vaultfactory --config <vaultfactory.config.json> --deployer <address> --core-deployment <file> [--out plan.json]');
  const plan = await generateVaultFactory(
    { config: vcfg, deployer: opt('--deployer'), rpc: rpcUrl, forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined, coreDeployment: opt('--core-deployment') },
    { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, forgeEnv, run, FORGE },
  );
  const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-vaultfactory-${plan.chainId}-${plan.deployer.slice(0, 10)}-${plan.startNonce}.json`));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(`wrote ${out}`);
  console.log(planFingerprintLine(plan));
  console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
  console.log(`${plan.totals.steps} steps · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
  for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification ? p.verification.checks.reduce((n, c) => n + c.reads.length, 0) + ' verification reads, ' + p.verification.forkPassed + ' PASS' : 'no verification'}, ${p.safeActions.length} multisig action(s)`);
  for (const w of plan.warnings) console.log(`WARNING ${w}`);
  process.exit(0);
}

if (flag('--agentwallet')) {
  const { generateAgentWallet } = await import('./plan-agentwallet.mjs');
  const acfg = opt('--config');
  if (!acfg || !opt('--deployer')) die('usage: plan.mjs --agentwallet --config <agentwallet.<chainId>.config.json> --deployer <address> [--rpc <url>] [--out plan.json]');
  const plan = await generateAgentWallet(
    { config: acfg, deployer: opt('--deployer'), rpc: rpcUrl, forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined },
    { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, forgeEnv, run, FORGE },
  );
  const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-${plan.phases[0].id}-${plan.chainId}-${plan.deployer.slice(0, 10)}-${plan.startNonce}.json`));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(`wrote ${out}`);
  console.log(planFingerprintLine(plan));
  console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
  console.log(`${plan.totals.steps} steps · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
  for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification ? p.verification.checks.reduce((n, c) => n + c.reads.length, 0) + ' verification reads, ' + p.verification.forkPassed + ' PASS' : 'no verification'}, ${p.safeActions.length} multisig action(s)`);
  for (const w of plan.warnings) console.log(`WARNING ${w}`);
  process.exit(0);
}

if (flag('--relayfee')) {
  const { generateRelayFee } = await import('./plan-relayfee.mjs');
  const rcfg = opt('--config');
  if (!rcfg || !opt('--deployer') || !opt('--core-deployment')) die('usage: plan.mjs --relayfee --config <relayfee.config.json> --deployer <address> --core-deployment <file> [--out plan.json]');
  const plan = await generateRelayFee(
    { config: rcfg, deployer: opt('--deployer'), rpc: rpcUrl, forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined, coreDeployment: opt('--core-deployment') },
    { CONTRACTS, SCRIPTS, TIME_SHIFT, Fork, rpc, log, sha256, lc, isAddr, codeOf, broadcastPhase, verifyReads, matchArtifact, codeEntry, mergeReads, safeActionsFrom, buildLabels, treeHash, forgeEnv, run, FORGE },
  );
  const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-relayfee-${plan.chainId}-${plan.deployer.slice(0, 10)}-${plan.startNonce}.json`));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(`wrote ${out}`);
  console.log(planFingerprintLine(plan));
  console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
  console.log(`${plan.totals.steps} steps · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
  for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification ? p.verification.checks.reduce((n, c) => n + c.reads.length, 0) + ' verification reads, ' + p.verification.forkPassed + ' PASS' : 'no verification'}, ${p.safeActions.length} multisig action(s)`);
  for (const w of plan.warnings) console.log(`WARNING ${w}`);
  process.exit(0);
}

const config = opt('--config');
const deployerArg = opt('--deployer');
if (!config || !deployerArg) die('usage: plan.mjs --config <json> --deployer <address> [--out plan.json]');
const plan = await generate({ config, deferredConfig: opt('--deferred-config'), deployer: deployerArg, rpc: rpcUrl, forkBlock: opt('--fork-block') ? Number(opt('--fork-block')) : undefined, placeholderRoleCode: flag('--placeholder-role-code') });
const out = path.resolve(opt('--out') ?? path.join(CONTRACTS, 'deployments/plans', `plan-${plan.chainId}-${plan.deployer.slice(0, 10)}-${plan.startNonce}.json`));
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
const creates = plan.phases.flatMap((p) => p.steps).filter((s) => s.kind === 'create').length;
console.log(`wrote ${out}`);
console.log(planFingerprintLine(plan));
console.log(`chain ${plan.chainId} · deployer ${plan.deployer} · start nonce ${plan.startNonce}`);
console.log(`${plan.totals.steps} steps (${creates} contracts) · ${plan.totals.gasUsedOnFork} gas on the fork · config sha256 ${plan.config.sha256}`);
for (const p of plan.phases) console.log(`  phase ${p.id}: ${p.steps.length} steps, ${p.verification ? p.verification.checks.reduce((n, c) => n + c.reads.length, 0) + ' verification reads' : 'no verification'}, ${p.safeActions.length} multisig action(s)`);
for (const w of plan.warnings) console.log(`WARNING ${w}`);
console.log('Paste the fingerprint above into /admin/deploy (section 04) to unlock signing.');

/** Field-level differences that matter for signing (generation metadata excluded). */
function diffPlans(a, b) {
  const d = [];
  const cmp = (p, x, y) => {
    if (canonicalJson(x) !== canonicalJson(y)) d.push(`${p}: ${short(x)} → ${short(y)}`);
  };
  const short = (v) => {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return s.length > 90 ? `${s.slice(0, 60)}…(${s.length} chars)` : s;
  };
  for (const k of ['chainId', 'deployer', 'startNonce', 'config', 'build', 'roles', 'totals']) cmp(k, a[k], b[k]);
  const sa = a.phases.flatMap((p) => p.steps);
  const sb = b.phases.flatMap((p) => p.steps);
  if (sa.length !== sb.length) d.push(`steps: ${sa.length} → ${sb.length}`);
  for (let i = 0; i < Math.min(sa.length, sb.length); i++) {
    for (const k of ['kind', 'nonce', 'to', 'data', 'value', 'expectedAddress', 'contractName', 'function', 'runtimeCode', 'additionalContracts']) cmp(`step ${i + 1}.${k}`, sa[i][k], sb[i][k]);
  }
  for (let p = 0; p < Math.min(a.phases.length, b.phases.length); p++) {
    const va = a.phases[p].verification;
    const vb = b.phases[p].verification;
    if (!va || !vb) cmp(`phase ${a.phases[p].id}.verification`, va, vb);
    else {
      const ra = va.checks.flatMap((c) => c.reads.map((r) => ({ ...r, label: c.label })));
      const rb = vb.checks.flatMap((c) => c.reads.map((r) => ({ ...r, label: c.label })));
      if (ra.length !== rb.length) d.push(`phase ${a.phases[p].id}: ${ra.length} verification reads → ${rb.length}`);
      for (let i = 0; i < Math.min(ra.length, rb.length); i++) {
        const x = ra[i];
        const y = rb[i];
        if (canonicalJson(x) === canonicalJson(y)) continue;
        const where = `phase ${a.phases[p].id} read ${i + 1} (${x.signature ?? x.data.slice(0, 10)} on ${x.to}, check "${x.label}")`;
        const onlyResult = x.to === y.to && x.data === y.data && x.label === y.label;
        if (onlyResult && x.dynamic && y.dynamic && x.expectOk === y.expectOk) continue; // time-dependent value: never compared
        if (onlyResult && x.target === 'external' && y.target === 'external') notes.push(`${where}: pre-existing contract answers differently now (${short(x.expectOutput)} → ${short(y.expectOutput)})`);
        else d.push(`${where}: ${short(x)} → ${short(y)}`);
      }
    }
    cmp(`phase ${a.phases[p].id}.safeActions`, a.phases[p].safeActions, b.phases[p].safeActions);
  }
  if (!d.length && !notes.length && a.planHash !== b.planHash) d.push(`planHash: ${a.planHash} → ${b.planHash} (labels, notes, warnings or fork adjustments differ)`);
  return d;
}
