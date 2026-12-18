/**
 * Load-test fixture: a local JSON-RPC that looks like Robinhood Chain to the token directory and the logo proxy.
 * Never point a load test at the public RPC. Usage: FAKE_RPC_PORT=8645 FAKE_RPC_TOKENS=130000 node scripts/fake-rpc.ts
 *
 *  - eth_blockNumber: a fixed head.
 *  - eth_getLogs: FAKE_RPC_TOKENS synthetic Pons v3 launches (one per 10 blocks from 123,000,000).
 *  - eth_call to Multicall3 aggregate3: symbol / name / decimals for each synthetic token.
 *  - any other eth_call: reverts (so /v1/token-logo answers not_a_launch after its metadata reads).
 * Counts calls per method; GET /stats returns them.
 */
import { createServer } from 'node:http';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, parseAbi, type Hex } from 'viem';
import { MULTICALL3, PONS_LAUNCH_SOURCES } from '../src/tokenSearch.ts';

const PORT = Number(process.env.FAKE_RPC_PORT ?? 8645);
const N = Number(process.env.FAKE_RPC_TOKENS ?? 130_000);
const START = 123_000_000;
const HEAD = START + N * 10 + 1_000;
const MC = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const v3 = PONS_LAUNCH_SOURCES.find((s) => s.id === 'pons-v3')!;
const tokenAt = (i: number) => `0x${(0x1000000 + i).toString(16).padStart(40, '0')}`;
const indexOf = (a: string) => parseInt(a.slice(2), 16) - 0x1000000;
const WORDS = ['moon', 'pepe', 'doge', 'hood', 'omega', 'cat', 'frog', 'rocket', 'based', 'chad', 'wojak', 'gm'];
const SEL = { symbol: '0x95d89b41', name: '0x06fdde03', decimals: '0x313ce567' };
const str = (s: string) => encodeAbiParameters([{ type: 'string' }], [s]);
const stats: Record<string, number> = {};

function answer(method: string, params: unknown[]): unknown {
  stats[method] = (stats[method] ?? 0) + 1;
  if (method === 'eth_chainId') return '0x1237';
  if (method === 'eth_blockNumber') return `0x${HEAD.toString(16)}`;
  if (method === 'eth_getLogs') {
    const f = params[0] as { address: string; fromBlock: string; toBlock: string };
    if (f.address.toLowerCase() !== v3.factory.toLowerCase()) return [];
    const from = Number(BigInt(f.fromBlock));
    const to = Number(BigInt(f.toBlock));
    const out = [];
    for (let i = Math.max(0, Math.ceil((from - START) / 10)); i < N && START + i * 10 <= to; i++) {
      out.push({ topics: [v3.topic0, `0x${tokenAt(i).slice(2).padStart(64, '0')}`], blockNumber: `0x${(START + i * 10).toString(16)}`, logIndex: '0x0' });
    }
    return out;
  }
  if (method === 'eth_call') {
    const c = params[0] as { to: string; data: Hex };
    if (c.to.toLowerCase() !== MULTICALL3) throw Object.assign(new Error('execution reverted'), { code: 3 });
    const { args } = decodeFunctionData({ abi: MC, data: c.data });
    const results = (args[0] as readonly { target: string; callData: Hex }[]).map(({ target, callData }) => {
      const i = indexOf(target.toLowerCase());
      const w = WORDS[i % WORDS.length]!;
      if (callData.startsWith(SEL.symbol)) return { success: true, returnData: str(`${w.toUpperCase()}${i}`) };
      if (callData.startsWith(SEL.name)) return { success: true, returnData: str(`${w} token number ${i}`) };
      if (callData.startsWith(SEL.decimals)) return { success: true, returnData: encodeAbiParameters([{ type: 'uint8' }], [18]) };
      return { success: false, returnData: '0x' as Hex };
    });
    return encodeFunctionResult({ abi: MC, functionName: 'aggregate3', result: results });
  }
  throw Object.assign(new Error(`method ${method} not supported`), { code: -32601 });
}

createServer((req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(stats));
  }
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const j = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] } | { id: number; method: string; params?: unknown[] }[];
    const one = (r: { id: number; method: string; params?: unknown[] }) => {
      try {
        return { jsonrpc: '2.0', id: r.id, result: answer(r.method, r.params ?? []) };
      } catch (e) {
        return { jsonrpc: '2.0', id: r.id, error: { code: (e as { code?: number }).code ?? -32000, message: (e as Error).message } };
      }
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j)));
  });
}).listen(PORT, '127.0.0.1', () => console.log(JSON.stringify({ msg: 'fake rpc listening', port: PORT, tokens: N })));
