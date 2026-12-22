// Synthetic Robinhood Chain (4663) JSON-RPC answers for the any-token swap E2E. Every token and pool address here is
// SYNTHETIC (e2e… prefixes); nothing is fetched from or sent to a real network. Only the reads the swap page makes
// are answered: token metadata, Uniswap v3 factory/pool/quoter reads, v4 StateView (no pools), pool-creation logs,
// the Omega swap router's views (venue allowlist, fee rate, fee side), the OmegaFeeConfig table, the token-check probe
// (eth_call with a state override) and fee history. Anything else is a JSON-RPC error.
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, keccak256, parseAbi, parseAbiItem, toHex, encodeEventTopics, pad, toFunctionSelector } from 'viem';

/** OmegaSwapRouter on 4663 (packages/chain/src/deployments.4663.ts `swapRouter`), live with its venues on since 16 Dec 2026. */
export const SWAP_ROUTER = '0x87fac6d157bbbfa79ff2eaa1e09122e4cbb1058b';
/** OmegaFeeConfig on 4663 (deployments `feeConfig`): the fee table the swap page cross-checks against the router's rate. */
const FEE_CONFIG = '0x63380b032f05cfe174beb0e70c843870c8f67ad2';
/** SWAP_STANDARD = keccak256("SWAP_STANDARD") (FEE_PRODUCTS in @omega/chain). Synthetic rate: 0.30%, as on mainnet. */
const SWAP_STANDARD = '0xb533b11610f659809e3d5f9fb3318f0c924aed7b2d9e304d9c3998b7dbfa2c19';
export const SWAP_FEE_BPS = 30;
const FEE_ADMIN = '0x000000000000000000000000000000000000e2fe'; // synthetic owner / guardian / fee recipient

export const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
export const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
// The app's other registry tokens on 4663 (apps/web/src/flows/tokens.ts): home reads their balances (0 here).
const REGISTRY_OTHERS = new Map([
  ['0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94', { symbol: 'LOCK', name: 'HoodLock' }],
  ['0xb08efb3599b2fab3df19cef1009524fd168a8fa4', { symbol: 'OMEGA', name: 'Omega' }],
]);
export const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2';
const V3_FACTORY = '0x1f7d7550b1b028f7571e69a784071f0205fd2efa';
const QUOTER_V2 = '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7';
const STATE_VIEW = '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b';
const PROBE = '0x0000000000000000000000000000000000c0ffee';

/** Synthetic tokens. NEWT: brand-new pool, trades fine → "high" (needs the checkbox). TRAP: cannot be sold → "blocked". */
export const TOKENS = {
  NEWT: { address: '0xe2e0000000000000000000000000000000000a11', symbol: 'NEWT', name: 'Newt Test Token', pool: '0xe2e00000000000000000000000000000000b0011', sellOk: true, ageHours: 2 },
  TRAP: { address: '0xe2e0000000000000000000000000000000000b22', symbol: 'TRAP', name: 'Trap Test Token', pool: '0xe2e00000000000000000000000000000000b0022', sellOk: false, ageHours: 400 },
};
const BY_TOKEN = new Map(Object.values(TOKENS).map((t) => [t.address, t]));
const BY_POOL = new Map(Object.values(TOKENS).map((t) => [t.pool, t]));
const FEE = 3000;
const HEAD = 16_000_000n;
const CREATED = { NEWT: HEAD - 3_000n, TRAP: HEAD - 900_000n };
// Token code: a few bytes without PUSH4 (0x63) so the privileged-function scan finds nothing.
const TOKEN_CODE = '0x6080604052348015600f57600080fd5b50' + '00'.repeat(64);

const ERC20 = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
]);
const FACTORY = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const POOL = parseAbi(['function liquidity() view returns (uint128)']);
const QUOTER = parseAbi(['function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)']);
const STATE = parseAbi(['function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)', 'function getLiquidity(bytes32 poolId) view returns (uint128)']);
const RESULT = '(bool buyOk, uint256 reportedBuy, uint256 bought, bool transferOk, uint256 transferSent, uint256 transferReceived, bool sellOk, uint256 soldFor, bytes buyError, bytes sellError)';
const PROBE_ABI = parseAbi([`function probeV3(address weth, address router, address token, bytes buyPath, bytes sellPath, uint256 ethIn) returns (${RESULT} r)`]);
const ROUTER_VIEWS = parseAbi(['function isVenue(address venue, uint8 kind) view returns (bool)', 'function feeSideFor(address tokenIn, address mid, address tokenOut) view returns (uint8, address)']);
const FEE_CONFIG_VIEWS = parseAbi([
  'function owner() view returns (address)', 'function guardian() view returns (address)', 'function feeRecipient() view returns (address)',
  'function timelock() view returns (uint64)', 'function pendingTimelock() view returns (uint64)', 'function pendingTimelockEta() view returns (uint64)',
  'function stables() view returns (address[])', 'function feeBps(bytes32 product) view returns (uint16)', 'function pendingFee(bytes32 product) view returns (uint16, uint64)',
]);
const POOL_CREATED = parseAbiItem('event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)');
const POOL_CREATED_TOPIC = encodeEventTopics({ abi: [POOL_CREATED], eventName: 'PoolCreated' })[0];

const lc = (x) => String(x ?? '').toLowerCase();
const word = (v) => pad(toHex(v), { size: 32 });

function decodePath(path) {
  const hex = path.slice(2);
  const tokens = [`0x${hex.slice(0, 40)}`];
  const fees = [];
  for (let o = 40; o < hex.length; o += 46) {
    fees.push(parseInt(hex.slice(o, o + 6), 16));
    tokens.push(`0x${hex.slice(o + 6, o + 46)}`);
  }
  return { tokens, fees };
}

/** One synthetic hop: 1 WETH = 1,000,000 NEWT/TRAP (18 decimals), 0.3% pool fee. */
function hop(a, b, fee, amountIn) {
  if (fee !== FEE) return null;
  const tok = BY_TOKEN.get(a) ?? BY_TOKEN.get(b);
  const other = BY_TOKEN.has(a) ? b : a;
  if (!tok || other !== WETH) return null;
  const net = (amountIn * 997n) / 1000n;
  return a === WETH ? net * 1_000_000n : net / 1_000_000n;
}

export function syntheticChain({ user, nowMs = Date.now() }) {
  const blockTs = (n) => {
    const age = n === CREATED.NEWT ? TOKENS.NEWT.ageHours : n === CREATED.TRAP ? TOKENS.TRAP.ageHours : 0;
    return BigInt(Math.floor(nowMs / 1000) - age * 3600);
  };
  const calls = [];

  function ethCall(tx) {
    const to = lc(tx.to);
    const data = lc(tx.data ?? tx.input);
    const sel = data.slice(0, 10);
    // The Omega swap router, as on mainnet: Uniswap v3 (SwapRouter02) enabled, rate SWAP_FEE_BPS, fee taken from the
    // input when it is a fee asset (WETH here). Other venues (v2, v4) are not answered: no synthetic pools there.
    if (to === SWAP_ROUTER) {
      if (sel === toFunctionSelector('function isVenue(address,uint8)')) {
        const [venue, kind] = decodeFunctionData({ abi: ROUTER_VIEWS, data }).args;
        return encodeAbiParameters([{ type: 'bool' }], [lc(venue) === ROUTER && Number(kind) === 0]);
      }
      if (sel === toFunctionSelector('function venueEta(address)')) return encodeAbiParameters([{ type: 'uint64' }], [0n]);
      if (sel === toFunctionSelector('function currentFeeBps(address,address)')) return encodeAbiParameters([{ type: 'uint16' }], [SWAP_FEE_BPS]);
      if (sel === toFunctionSelector('function feeSideFor(address,address,address)')) {
        const [tIn, , tOut] = decodeFunctionData({ abi: ROUTER_VIEWS, data }).args;
        const side = lc(tIn) === WETH || lc(tIn) === USDG ? [0, tIn] : [2, tOut];
        return encodeAbiParameters([{ type: 'uint8' }, { type: 'address' }], side);
      }
    }
    if (to === FEE_CONFIG) {
      const d = decodeFunctionData({ abi: FEE_CONFIG_VIEWS, data });
      switch (d.functionName) {
        case 'owner': case 'guardian': case 'feeRecipient': return encodeAbiParameters([{ type: 'address' }], [FEE_ADMIN]);
        case 'timelock': return encodeAbiParameters([{ type: 'uint64' }], [172_800n]);
        case 'pendingTimelock': case 'pendingTimelockEta': return encodeAbiParameters([{ type: 'uint64' }], [0n]);
        case 'stables': return encodeAbiParameters([{ type: 'address[]' }], [[USDG]]);
        case 'feeBps': return encodeAbiParameters([{ type: 'uint16' }], [lc(d.args[0]) === SWAP_STANDARD ? SWAP_FEE_BPS : 10]);
        case 'pendingFee': return encodeAbiParameters([{ type: 'uint16' }, { type: 'uint64' }], [0, 0n]);
      }
    }
    const tok = BY_TOKEN.get(to) ?? REGISTRY_OTHERS.get(to);
    if (tok || to === WETH || to === USDG) {
      const meta = tok ?? (to === WETH ? { symbol: 'WETH', name: 'Wrapped Ether' } : { symbol: 'USDG', name: 'USDG' });
      const d = decodeFunctionData({ abi: ERC20, data });
      switch (d.functionName) {
        case 'name': return encodeFunctionResult({ abi: ERC20, functionName: 'name', result: meta.name });
        case 'symbol': return encodeFunctionResult({ abi: ERC20, functionName: 'symbol', result: meta.symbol });
        case 'decimals': return encodeFunctionResult({ abi: ERC20, functionName: 'decimals', result: to === USDG ? 6 : 18 });
        case 'totalSupply': return encodeFunctionResult({ abi: ERC20, functionName: 'totalSupply', result: 10n ** 27n });
        case 'balanceOf': {
          const who = lc(d.args[0]);
          return encodeFunctionResult({ abi: ERC20, functionName: 'balanceOf', result: to === WETH && BY_POOL.has(who) ? 50n * 10n ** 18n : 0n });
        }
        case 'allowance': return encodeFunctionResult({ abi: ERC20, functionName: 'allowance', result: 0n });
      }
    }
    if (to === V3_FACTORY && sel === '0x1698ee82') {
      const [a, b, fee] = decodeFunctionData({ abi: FACTORY, data }).args;
      const x = lc(a), y = lc(b);
      const t = BY_TOKEN.get(x) ?? BY_TOKEN.get(y);
      const ok = t && Number(fee) === FEE && (x === WETH || y === WETH);
      return encodeFunctionResult({ abi: FACTORY, functionName: 'getPool', result: ok ? t.pool : '0x0000000000000000000000000000000000000000' });
    }
    if (BY_POOL.has(to) && sel === '0x1a686502') return encodeFunctionResult({ abi: POOL, functionName: 'liquidity', result: 10n ** 22n });
    if (to === STATE_VIEW) {
      const d = decodeFunctionData({ abi: STATE, data });
      return d.functionName === 'getSlot0' ? encodeFunctionResult({ abi: STATE, functionName: 'getSlot0', result: [0n, 0, 0, 0] }) : encodeFunctionResult({ abi: STATE, functionName: 'getLiquidity', result: 0n });
    }
    if (to === QUOTER_V2 && sel === '0xcdca1753') {
      const [path, amountIn] = decodeFunctionData({ abi: QUOTER, data }).args;
      const { tokens, fees } = decodePath(path);
      let amt = amountIn;
      for (let i = 0; i < fees.length; i++) {
        amt = hop(lc(tokens[i]), lc(tokens[i + 1]), fees[i], amt);
        if (amt === null || amt === 0n) return { revert: true };
      }
      return encodeFunctionResult({ abi: QUOTER, functionName: 'quoteExactInput', result: [amt, fees.map(() => 0n), fees.map(() => 1), 120_000n * BigInt(fees.length)] });
    }
    if (to === PROBE && sel === '0x' + keccak256(new TextEncoder().encode('probeV3(address,address,address,bytes,bytes,uint256)')).slice(2, 10)) {
      const args = decodeFunctionData({ abi: PROBE_ABI, data }).args;
      const t = BY_TOKEN.get(lc(args[2]));
      if (!t) return { revert: true };
      const ethIn = args[5];
      const bought = ((ethIn * 997n) / 1000n) * 1_000_000n;
      return encodeFunctionResult({
        abi: PROBE_ABI,
        functionName: 'probeV3',
        result: { buyOk: true, reportedBuy: bought, bought, transferOk: true, transferSent: bought / 10n, transferReceived: bought / 10n, sellOk: t.sellOk, soldFor: t.sellOk ? (ethIn * 89n) / 100n : 0n, buyError: '0x', sellError: t.sellOk ? '0x' : '0x08c379a0' },
      });
    }
    return { revert: true };
  }

  function getLogs(filter) {
    const addr = Array.isArray(filter.address) ? filter.address.map(lc) : [lc(filter.address)];
    if (!addr.includes(V3_FACTORY)) return [];
    const topics = filter.topics ?? [];
    if (topics[0] && lc(topics[0]) !== lc(POOL_CREATED_TOPIC)) return [];
    const from = BigInt(filter.fromBlock ?? '0x0');
    const to = filter.toBlock && filter.toBlock !== 'latest' ? BigInt(filter.toBlock) : HEAD;
    const out = [];
    for (const [key, t] of Object.entries(TOKENS)) {
      const block = CREATED[key];
      if (block < from || block > to) continue;
      const [t0, t1] = BigInt(WETH) < BigInt(t.address) ? [WETH, t.address] : [t.address, WETH];
      const tt = [POOL_CREATED_TOPIC, word(BigInt(t0)), word(BigInt(t1)), word(BigInt(FEE))];
      const match = (i) => !topics[i] || (Array.isArray(topics[i]) ? topics[i].map(lc) : [lc(topics[i])]).includes(lc(tt[i]));
      if (![1, 2, 3].every(match)) continue;
      out.push({
        address: V3_FACTORY,
        topics: tt,
        data: encodeAbiParameters([{ type: 'int24' }, { type: 'address' }], [60, t.pool]),
        blockNumber: toHex(block),
        transactionHash: keccak256(toHex(block)),
        transactionIndex: '0x0',
        blockHash: keccak256(toHex(block + 1n)),
        logIndex: '0x0',
        removed: false,
      });
    }
    return out;
  }

  function block(n) {
    const num = n === 'latest' || n === undefined ? HEAD : BigInt(n);
    return {
      number: toHex(num), hash: keccak256(toHex(num)), parentHash: keccak256(toHex(num - 1n)), timestamp: toHex(blockTs(num)),
      nonce: '0x0000000000000000', sha3Uncles: '0x' + '00'.repeat(32), logsBloom: '0x' + '00'.repeat(256), transactionsRoot: '0x' + '00'.repeat(32), stateRoot: '0x' + '00'.repeat(32), receiptsRoot: '0x' + '00'.repeat(32),
      miner: '0x0000000000000000000000000000000000000000', difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x', size: '0x1', gasLimit: '0x1c9c380', gasUsed: '0x0', baseFeePerGas: '0x989680', transactions: [], uncles: [],
    };
  }

  /** Answer one JSON-RPC request object. */
  function answer(req) {
    calls.push(req.method === 'eth_getLogs' || req.method === 'eth_getBlockByNumber' ? `${req.method}:${JSON.stringify(req.params).slice(0, 300)}` : req.method === 'eth_call' ? `eth_call:${lc(req.params?.[0]?.to)}:${lc(req.params?.[0]?.data ?? req.params?.[0]?.input).slice(0, 10)}` : req.method);
    const ok = (result) => ({ jsonrpc: '2.0', id: req.id, result });
    const fail = (code, message, data) => ({ jsonrpc: '2.0', id: req.id, error: { code, message, ...(data ? { data } : {}) } });
    const p = req.params ?? [];
    switch (req.method) {
      case 'eth_chainId': return ok('0x1237');
      case 'net_version': return ok('4663');
      case 'eth_blockNumber': return ok(toHex(HEAD));
      case 'eth_getBlockByNumber': return ok(block(p[0]));
      case 'eth_getBalance': return ok(lc(p[0]) === lc(user) ? '0xde0b6b3a7640000' : '0x0');
      case 'eth_getCode': return ok(BY_TOKEN.has(lc(p[0])) || REGISTRY_OTHERS.has(lc(p[0])) || lc(p[0]) === WETH || lc(p[0]) === USDG || lc(p[0]) === SWAP_ROUTER || lc(p[0]) === FEE_CONFIG ? TOKEN_CODE : '0x');
      case 'eth_getStorageAt': return ok('0x' + '00'.repeat(32));
      case 'eth_getTransactionCount': return ok('0x0');
      case 'eth_gasPrice': return ok('0x989680');
      case 'eth_maxPriorityFeePerGas': return ok('0x0');
      case 'eth_feeHistory': return ok({ oldestBlock: toHex(HEAD - 3n), baseFeePerGas: ['0x989680', '0x989680', '0x989680', '0x989680', '0x989680'], gasUsedRatio: [0.1, 0.1, 0.1, 0.1], reward: [['0x0'], ['0x0'], ['0x0'], ['0x0']] });
      case 'eth_getLogs': return ok(getLogs(p[0] ?? {}));
      case 'eth_call': {
        let r;
        try {
          r = ethCall(p[0] ?? {});
        } catch {
          r = { revert: true }; // unknown selector (e.g. owner()) reverts, like a contract without that function
        }
        return typeof r === 'string' ? ok(r) : fail(3, 'execution reverted', '0x');
      }
      case 'eth_sendRawTransaction':
      case 'eth_sendTransaction':
        return fail(-32601, 'synthetic chain: sending is disabled');
      default:
        return fail(-32601, `synthetic chain: ${req.method} not mocked`);
    }
  }
  return { answer, calls };
}
