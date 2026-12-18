// LOCAL DEVNET ONLY / NOT FOR REAL FUNDS. Privacy stack for the web app's shielded-action flows on anvil (31337):
//  - deployPrivacy(): Poseidon, the PLONK withdraw and ragequit verifiers (public Hermez ptau), PrivacyPoolRegistry,
//    two native ETH pools and a test token pool, ShieldedSendAdapter, and two stand-ins (swap adapter and batch
//    contract wired to a placeholder fee adapter: no DEX exists on the devnet, so a shielded swap is built up to the
//    relayer request and any execution reverts; batch intents and refunds work).
//  - startPrivacyServices(): on 127.0.0.1:3503 the prover (same circuit, wasm and zkey as
//    contracts/test/privacy/scripts/shielded-prover.cjs) and the ASP stand-in (approves every deposit, publishes its
//    label set; postman = anvil account 3), plus the relayer (services/relayer) on 127.0.0.1:3502 with CORS for the
//    web origin. Anvil's unlocked dev accounts pay gas; nothing here holds a key or touches a public network.
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodeFunctionData, decodeEventLog, keccak256, encodePacked, parseAbi, getAddress, toBytes } from 'viem';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const CONTRACTS = `${REPO}contracts`;
const CIRCUITS = `${CONTRACTS}/circuits`;
const OUT = `${ROOT}.devnet/privacy-out`;
const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const DEPTH = 20;
const ZERO = '0x0000000000000000000000000000000000000000';

// Anvil's public dev accounts (unlocked on anvil; LOCAL ONLY).
export const DEV = {
  deployer: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', // 0: also the E2E wallet
  relayer: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', // 1: relayer processor + gas payer
  relayFees: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', // 2: relay fee recipient
  postman: '0x90F79bf6EB2c4f870365E785982E1f101E93b906', // 3: ASP postman
};
export const RELAYER_PORT = 3502;
export const SERVICES_PORT = 3503;

const POOL_ABI = parseAbi([
  'event Deposited(address indexed depositor, uint256 commitment, uint256 label, uint256 value, uint256 precommitment, uint32 leafIndex, uint256 root)',
  'function setAspRoot(uint256 root, bytes32 metadata)',
  'function aspRoot() view returns (uint256)',
]);
const REGISTRY_ABI = parseAbi([
  'function setAssetPolicy(address asset, bool enabled, uint16 maxVettingFeeBps, uint128 floor, uint128 ceiling)',
  'function createPool((address asset, uint16 vettingFeeBps, address feeSink, address aspPostman, uint128 minDeposit) c) returns (address)',
  'event PoolCreated(address indexed pool, address indexed creator, address indexed asset, uint8 kind, bytes32 configKey, uint32 generation, address verifier, address aspPostman, address feeSink, uint16 vettingFeeBps, uint128 minDeposit)',
]);

async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}

async function receipt(url, hash) {
  for (let i = 0; i < 200; i++) {
    const r = await rpc(url, 'eth_getTransactionReceipt', [hash]);
    if (r) {
      if (r.status !== '0x1') throw new Error(`tx ${hash} reverted`);
      return r;
    }
    await new Promise((x) => setTimeout(x, 50));
  }
  throw new Error(`no receipt for ${hash}`);
}

/** Send from an unlocked anvil account (anvil assigns the nonce). */
async function send(url, from, tx) {
  const params = { from, ...tx, gas: '0x' + (tx.gasLimit ?? 30_000_000n).toString(16) };
  delete params.gasLimit;
  return receipt(url, await rpc(url, 'eth_sendTransaction', [params]));
}

const art = (file, name) => JSON.parse(readFileSync(`${OUT}/${file}/${name}.json`, 'utf8'));

async function deployArt(url, file, name, types = [], args = []) {
  const a = art(file, name);
  const data = a.bytecode.object + (types.length ? encodeAbiParameters(types, args).slice(2) : '');
  const r = await send(url, DEV.deployer, { data, gasLimit: 900_000_000n });
  return getAddress(r.contractAddress);
}

/** Compile the privacy contracts into apps/web/.devnet/privacy-out (read-only use of contracts/; cached by forge). */
export function buildPrivacyArtifacts() {
  const files = ['src/privacy/PrivacyPoolRegistry.sol', 'src/privacy/generated/WithdrawVerifier.sol', 'src/privacy/generated/WithdrawPQVerifier.sol', 'src/privacy/generated/RagequitVerifier.sol', 'src/privacy/actions/ShieldedSendAdapter.sol', 'src/privacy/actions/ShieldedSwapAdapter.sol', 'src/privacy/actions/ShieldedBatchSwap.sol', 'src/vault/MLDSA65Verifier.sol', 'src/mocks/MockERC20.sol', 'src/economics/OmegaFeeConfig.sol', 'src/economics/OmegaFeeSink.sol', 'src/economics/FeeCollector.sol', 'src/economics/AssetRegistry.sol'];
  execFileSync(`${process.env.HOME}/.foundry/bin/forge`, ['build', '--root', CONTRACTS, '--out', OUT, '--cache-path', `${ROOT}.devnet/privacy-cache`, ...files], { stdio: 'ignore' });
}

function poseidonCreationCodes() {
  const src = readFileSync(`${CONTRACTS}/src/privacy/generated/PoseidonBytecode.sol`, 'utf8');
  return [1, 2, 3].map((n) => '0x' + new RegExp(`POSEIDON_${n} = hex"([0-9a-f]+)"`).exec(src)[1]);
}

/** Deploys the privacy stack. `mldsaVerifier`: the ML-DSA-65 verifier the vault deploy already put on chain. */
export async function deployPrivacy(url, { mldsaVerifier } = {}) {
  if (!existsSync(`${OUT}/PrivacyPoolRegistry.sol/PrivacyPoolRegistry.json`) || !existsSync(`${OUT}/MockERC20.sol/MockERC20.json`) || !existsSync(`${OUT}/RagequitVerifier.sol/RagequitVerifier.json`) || !existsSync(`${OUT}/OmegaFeeSink.sol/OmegaFeeSink.json`)) buildPrivacyArtifacts();
  const fromBlock = BigInt(await rpc(url, 'eth_blockNumber'));
  const hs = [];
  for (const code of poseidonCreationCodes()) hs.push(getAddress((await send(url, DEV.deployer, { data: code, gasLimit: 30_000_000n })).contractAddress));
  const verifier = await deployArt(url, 'WithdrawVerifier.sol', 'WithdrawVerifier');
  const pqVerifier = await deployArt(url, 'WithdrawPQVerifier.sol', 'WithdrawPQVerifier');
  const rqVerifier = await deployArt(url, 'RagequitVerifier.sol', 'RagequitVerifier'); // circuit revision 2 (RT2-P-07)
  const mldsa = mldsaVerifier ?? (await deployArt(url, 'MLDSA65Verifier.sol', 'MLDSA65Verifier'));
  // The registry only makes governed pools (red team RT5): a devnet fee table (no products set = every fee 0 bps, so the
  // devnet keeps its 0 % deposit fee) and a privacy fee sink in front of a devnet FeeCollector, as on Robinhood Chain.
  const assets = await deployArt(url, 'AssetRegistry.sol', 'AssetRegistry', [{ type: 'address' }], [DEV.deployer]);
  const collector = await deployArt(url, 'FeeCollector.sol', 'FeeCollector', [{ type: 'address' }, { type: 'address' }], [DEV.deployer, assets]);
  const feeSink = await deployArt(url, 'OmegaFeeSink.sol', 'OmegaFeeSink', [{ type: 'address' }, { type: 'bytes32' }], [collector, keccak256(toBytes('omega.product.privacy.fees.v1'))]);
  const feeConfig = await deployArt(url, 'OmegaFeeConfig.sol', 'OmegaFeeConfig', [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'bytes32[]' }, { type: 'uint16[]' }, { type: 'address[]' }], [DEV.deployer, ZERO, ZERO, [], [], []]);
  const registry = await deployArt(url, 'PrivacyPoolRegistry.sol', 'PrivacyPoolRegistry', [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }], [DEV.deployer, DEV.deployer, ZERO, verifier, rqVerifier, hs[0], hs[1], hs[2], pqVerifier, mldsa, feeConfig, feeSink]);
  const token = await deployArt(url, 'MockERC20.sol', 'MockERC20', [{ type: 'string' }, { type: 'string' }, { type: 'uint8' }], ['Devnet test dollar (no value)', 'dUSD', 6]);
  const reg = (functionName, args) => send(url, DEV.deployer, { to: registry, data: encodeFunctionData({ abi: REGISTRY_ABI, functionName, args }) });
  await reg('setAssetPolicy', [ZERO, true, 100, 10n ** 16n, 10n ** 20n]);
  await reg('setAssetPolicy', [token, true, 100, 10n ** 6n, 10n ** 12n]);
  const pools = [];
  const specs = [
    { asset: ZERO, minDeposit: 10n ** 16n, symbol: 'ETH', decimals: 18, label: 'ETH pool A' },
    { asset: ZERO, minDeposit: 2n * 10n ** 16n, symbol: 'ETH', decimals: 18, label: 'ETH pool B' },
    { asset: token, minDeposit: 10n ** 6n, symbol: 'dUSD', decimals: 6, label: 'dUSD pool (test token)' },
  ];
  for (const s of specs) {
    const r = await reg('createPool', [{ asset: s.asset, vettingFeeBps: 0, feeSink, aspPostman: DEV.postman, minDeposit: s.minDeposit }]);
    const ev = r.logs.map((l) => { try { return decodeEventLog({ abi: REGISTRY_ABI, data: l.data, topics: l.topics }); } catch { return null; } }).find((e) => e?.eventName === 'PoolCreated');
    pools.push({ address: getAddress(ev.args.pool), asset: getAddress(s.asset), symbol: s.symbol, decimals: s.decimals, minDeposit: s.minDeposit.toString(), vettingFeeBps: 0, label: s.label });
  }
  const send_ = await deployArt(url, 'ShieldedSendAdapter.sol', 'ShieldedSendAdapter', [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }], [registry, ZERO, ZERO, ZERO]);
  // Stand-ins: no DEX on the devnet. The placeholder "fee adapter" is the registry (any contract with code satisfies the
  // constructor); a swap through it reverts, which the relayer's simulation reports. Labeled in the UI and manifest.
  const swap = await deployArt(url, 'ShieldedSwapAdapter.sol', 'ShieldedSwapAdapter', [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }], [registry, registry, ZERO, ZERO, ZERO]);
  const batch = await deployArt(url, 'ShieldedBatchSwap.sol', 'ShieldedBatchSwap', [{ type: 'address' }, { type: 'address' }, { type: 'uint64' }, { type: 'uint64' }], [registry, registry, 600n, 1200n]);
  return {
    registry,
    feeConfig,
    feeSink,
    fromBlock: fromBlock.toString(),
    pools,
    token,
    adapters: {
      send: send_,
      swap: { address: swap, dexBacked: false, note: 'Local devnet has no Uniswap: this adapter is wired to a placeholder, so a shielded swap is built and proved up to the relayer request and any execution reverts.' },
      bridge: null,
      batch,
    },
  };
}

// ------------------------------------------------------------------------------------------------ prover + ASP
let P;
const H = (...xs) => P.F.toObject(P(xs));

class Tree {
  constructor() {
    this.leaves = [];
    this.zeros = [0n];
    for (let i = 0; i < DEPTH; i++) this.zeros.push(H(this.zeros[i], this.zeros[i]));
  }
  insert(l) { this.leaves.push(BigInt(l)); return this.leaves.length - 1; }
  layers() {
    const ls = [this.leaves.slice()];
    for (let lvl = 0; lvl < DEPTH; lvl++) {
      const cur = ls[lvl], next = [];
      for (let i = 0; i < Math.ceil(cur.length / 2); i++) next.push(H(cur[2 * i], 2 * i + 1 < cur.length ? cur[2 * i + 1] : this.zeros[lvl]));
      ls.push(next);
    }
    return ls;
  }
  root() { const ls = this.layers(); return ls[DEPTH].length ? ls[DEPTH][0] : this.zeros[DEPTH]; }
  path(index) {
    const ls = this.layers(), el = [], idx = [];
    for (let lvl = 0; lvl < DEPTH; lvl++) {
      const sib = index ^ 1;
      el.push(sib < ls[lvl].length ? ls[lvl][sib] : this.zeros[lvl]);
      idx.push(index & 1);
      index >>= 1;
    }
    return { el, idx };
  }
}

async function prove(snarkjs, spec) {
  const tree = new Tree(), asp = new Tree();
  spec.leaves.forEach((l) => tree.insert(l));
  spec.aspLabels.forEach((l) => asp.insert(l));
  const label = BigInt(spec.label);
  const ai = asp.leaves.indexOf(label);
  if (ai < 0) throw Object.assign(new Error('label not in the ASP set'), { code: 'asp' });
  const sp = tree.path(Number(spec.leafIndex)), ap = asp.path(ai);
  const input = {
    withdrawnValue: BigInt(spec.withdrawn), stateRoot: tree.root(), aspRoot: asp.root(), context: BigInt(spec.context), authKeyHash: 0n,
    label, existingValue: BigInt(spec.value), existingNullifier: BigInt(spec.nullifier), existingSecret: BigInt(spec.secret),
    newNullifier: BigInt(spec.changeNullifier), newSecret: BigInt(spec.changeSecret), newAuthKeyHash: 0n, skipChange: spec.skipChange ? 1n : 0n,
    statePathElements: sp.el, statePathIndices: sp.idx, aspPathElements: ap.el, aspPathIndices: ap.idx,
  };
  const { proof, publicSignals } = await snarkjs.plonk.fullProve(input, `${CIRCUITS}/build/withdraw_main_js/withdraw_main.wasm`, `${CIRCUITS}/build/withdraw_main.zkey`);
  const vkey = JSON.parse(readFileSync(`${CIRCUITS}/build/withdraw_main.vkey.json`, 'utf8'));
  if (!(await snarkjs.plonk.verify(vkey, publicSignals, proof))) throw new Error('offchain verify failed');
  const cd = (await snarkjs.plonk.exportSolidityCallData(proof, publicSignals)).replace('][', '],[');
  const [pr, pub] = JSON.parse('[' + cd + ']');
  const d = (x) => BigInt(x).toString();
  return { proof: pr.map(d), publicSignals: pub.map(d) };
}

/** Ragequit proof (circuit revision 2, RT2-P-07): [commitment, nullifierHash, value, label, context]. */
async function proveRagequit(snarkjs, spec) {
  const input = { value: BigInt(spec.value), label: BigInt(spec.label), context: BigInt(spec.context), nullifier: BigInt(spec.nullifier), secret: BigInt(spec.secret) };
  const { proof, publicSignals } = await snarkjs.plonk.fullProve(input, `${CIRCUITS}/build/ragequit_main_js/ragequit_main.wasm`, `${CIRCUITS}/build/ragequit_main.zkey`);
  const vkey = JSON.parse(readFileSync(`${CIRCUITS}/build/ragequit_main.vkey.json`, 'utf8'));
  if (!(await snarkjs.plonk.verify(vkey, publicSignals, proof))) throw new Error('offchain verify failed');
  const cd = (await snarkjs.plonk.exportSolidityCallData(proof, publicSignals)).replace('][', '],[');
  const [pr, pub] = JSON.parse('[' + cd + ']');
  const d = (x) => BigInt(x).toString();
  return { proof: pr.map(d), publicSignals: pub.map(d) };
}

const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/;

/** Prover + ASP on SERVICES_PORT, postman loop, and the relayer. Returns { manifest, stop }. */
export async function startPrivacyServices(url, deployment, { webOrigins = [] } = {}) {
  const req = createRequire(`${CIRCUITS}/package.json`);
  const snarkjs = req('snarkjs');
  P = await req('circomlibjs').buildPoseidon();
  const pools = deployment.pools.map((p) => p.address);
  const approved = new Map(pools.map((p) => [p.toLowerCase(), { labels: [], root: 0n }]));
  let lastBlock = BigInt(deployment.fromBlock) - 1n;
  let stopped = false;
  let busy = false;
  // ASP stand-in: approve every deposit (devnet policy), publish the label list, push the root on chain.
  const postman = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const head = BigInt(await rpc(url, 'eth_blockNumber'));
      if (head > lastBlock) {
        const logs = await rpc(url, 'eth_getLogs', [{ address: pools, fromBlock: '0x' + (lastBlock + 1n).toString(16), toBlock: '0x' + head.toString(16) }]);
        const changed = new Set();
        for (const l of logs) {
          let ev;
          try { ev = decodeEventLog({ abi: POOL_ABI, data: l.data, topics: l.topics }); } catch { continue; }
          if (ev.eventName !== 'Deposited') continue;
          approved.get(l.address.toLowerCase()).labels.push(ev.args.label);
          changed.add(l.address.toLowerCase());
        }
        for (const p of changed) {
          const a = approved.get(p);
          const t = new Tree();
          a.labels.forEach((x) => t.insert(x));
          a.root = t.root();
          await send(url, DEV.postman, { to: getAddress(p), data: encodeFunctionData({ abi: POOL_ABI, functionName: 'setAspRoot', args: [a.root, keccak256(encodePacked(['string'], ['omega-devnet-asp: approve all']))] }), gasLimit: 200_000n });
        }
        lastBlock = head;
      }
    } catch (e) {
      console.log('devnet ASP postman:', e.message);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(postman, 400);
  await postman();

  const allowed = new Set(webOrigins.filter((o) => LOCAL_ORIGIN.test(o)));
  const cors = (req) => (allowed.has(req.headers.origin) ? { 'access-control-allow-origin': req.headers.origin, 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type', vary: 'Origin' } : {});
  const server = createServer(async (req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-omega-maturity': 'local-devnet', ...cors(req) }); res.end(JSON.stringify(body)); };
    try {
      const u = new URL(req.url, 'http://local');
      if (req.method === 'OPTIONS') { res.writeHead(allowed.has(req.headers.origin) ? 204 : 403, cors(req)); return res.end(); }
      if (req.method === 'GET' && u.pathname === '/v1/asp') {
        const a = approved.get((u.searchParams.get('pool') ?? '').toLowerCase());
        if (!a) return reply(404, { error: { code: 'unknown_pool', message: 'not a devnet pool' } });
        await postman();
        return reply(200, { pool: u.searchParams.get('pool'), root: a.root.toString(), labels: a.labels.map(String), policy: 'Local devnet ASP stand-in: approves every deposit. A real ASP screens deposits.' });
      }
      if (req.method === 'POST' && u.pathname === '/v1/prove') {
        let raw = '';
        for await (const c of req) { raw += c; if (raw.length > 4_000_000) return reply(413, { error: { code: 'too_large', message: 'body too large' } }); }
        const spec = JSON.parse(raw);
        // Note secrets arrive here: this process runs on the same computer and logs nothing about the request.
        if (spec.circuit === 'ragequit_main') return reply(200, await proveRagequit(snarkjs, spec));
        if (spec.circuit !== 'withdraw_main') return reply(400, { error: { code: 'invalid_request', message: 'circuit must be withdraw_main or ragequit_main' } });
        return reply(200, await prove(snarkjs, spec));
      }
      return reply(404, { error: { code: 'not_found', message: 'no such route' } });
    } catch (e) {
      return reply(e.code === 'asp' ? 409 : 500, { error: { code: e.code === 'asp' ? 'asp_not_approved' : 'prover_error', message: String(e.message).slice(0, 200) } });
    }
  });
  await new Promise((r) => server.listen(SERVICES_PORT, '127.0.0.1', r));

  // Relayer (services/relayer): local instance on anvil. Token scoped to these pools, actions allowed.
  const token = `devnet-${randomBytes(24).toString('hex')}`;
  const adapters = [deployment.adapters.send, deployment.adapters.swap?.address, deployment.adapters.batch].filter(Boolean);
  const relayer = spawn(process.execPath, [`${REPO}services/relayer/src/main.ts`], {
    cwd: `${REPO}services/relayer`,
    stdio: 'ignore',
    env: {
      ...process.env,
      RELAYER_PORT: String(RELAYER_PORT),
      RELAYER_RPC_URL: url,
      RELAYER_POOL_ALLOWLIST: pools.join(','),
      RELAYER_PROCESSOR: DEV.relayer,
      RELAYER_FEE_RECIPIENT: DEV.relayFees,
      RELAYER_MIN_FEE: '100000000000000',
      RELAYER_AUTH_TOKEN_HASHES: JSON.stringify([{ hash: createHash('sha256').update(token).digest('hex'), pools, action: 'withdraw', actions: true, expiresAt: Math.floor(Date.now() / 1000) + 7 * 86_400 }]),
      RELAYER_ACTION_ADAPTERS: adapters.join(','),
      RELAYER_CORS_ORIGINS: [...allowed].join(','),
      RELAYER_RATE_LIMIT_PER_MIN: '120',
      RELAYER_ACTION_RATE_LIMIT_PER_MIN: '60',
    },
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${RELAYER_PORT}/v1/health`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
    if (i === 99) throw new Error('relayer did not start');
  }
  const manifest = {
    registry: deployment.registry,
    fromBlock: deployment.fromBlock,
    pools: deployment.pools,
    adapters: deployment.adapters,
    relayer: { url: `http://127.0.0.1:${RELAYER_PORT}`, token },
    prover: { url: `http://127.0.0.1:${SERVICES_PORT}` },
    asp: { url: `http://127.0.0.1:${SERVICES_PORT}`, policy: 'Local devnet ASP stand-in: approves every deposit.' },
  };
  return {
    manifest,
    relayer,
    stop() {
      stopped = true;
      clearInterval(timer);
      server.close();
      try { relayer.kill('SIGTERM'); } catch {}
    },
  };
}

/** Mint the devnet test token to an account (anvil only). */
export async function mintTestToken(url, token, to, amount) {
  return send(url, DEV.deployer, { to: token, data: encodeFunctionData({ abi: parseAbi(['function mint(address to, uint256 amount)']), functionName: 'mint', args: [to, amount] }), gasLimit: 200_000n });
}
