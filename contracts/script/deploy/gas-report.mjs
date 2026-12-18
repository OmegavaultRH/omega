// Gas / cost table for a forge broadcast file (e.g. from the fork dry run).
//
//   node script/deploy/gas-report.mjs <broadcast run-latest.json> [<more.json> ...] \
//        [--fork-rpc http://127.0.0.1:8645] [--l1-rpc https://rpc.mainnet.chain.robinhood.com]
//
// L2 execution gas comes from the receipts. Robinhood Chain is an Arbitrum Orbit chain, where a transaction also pays
// for its data posted to the parent chain; anvil does not model that, so with --l1-rpc the script asks the chain's
// NodeInterface (0x...C8, eth_call only, READ-ONLY) for gasEstimateL1Component(to, isCreate, data) per transaction.
// Price: base fee of the latest block of --l1-rpc (the live chain; read-only) if given, else of --fork-rpc. A local
// anvil fork lets its base fee decay block by block after the fork point, so the live value is the realistic one.
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const files = args.filter((a, i) => !a.startsWith('--') && !(args[i - 1] || '').startsWith('--'));
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const forkRpc = opt('--fork-rpc');
const l1Rpc = opt('--l1-rpc');

async function rpc(url, method, params) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

const pad = (h) => h.padStart(64, '0');
function encodeL1Call(to, isCreate, input) {
  const data = input.replace(/^0x/, '');
  const len = data.length / 2;
  const padded = data.padEnd(Math.ceil(data.length / 64) * 64, '0');
  return '0x77d488a2' + pad((to || '0x0').replace(/^0x/, '').toLowerCase()) + pad(isCreate ? '1' : '0') + pad('60') + pad(len.toString(16)) + padded;
}

const rows = [];
for (const f of files) {
  const b = JSON.parse(readFileSync(f, 'utf8'));
  b.transactions.forEach((t, i) => {
    const r = b.receipts[i];
    const isCreate = t.transactionType === 'CREATE' || t.transactionType === 'CREATE2';
    const name = isCreate ? (t.contractName || 'Poseidon (bytecode)') : `${t.contractName}.${(t.function || '').split('(')[0]}`;
    rows.push({ name, isCreate, gas: BigInt(r.gasUsed), to: t.transaction.to, input: t.transaction.input, size: (t.transaction.input.length - 2) / 2, l1: 0n });
  });
}

if (l1Rpc) {
  for (const row of rows) {
    const out = await rpc(l1Rpc, 'eth_call', [{ to: '0x00000000000000000000000000000000000000C8', data: encodeL1Call(row.isCreate ? null : row.to, row.isCreate, row.input) }, 'latest']);
    row.l1 = BigInt('0x' + out.slice(2, 66));
  }
}

const blk = await rpc(l1Rpc || forkRpc, 'eth_getBlockByNumber', ['latest', false]);
const baseFee = BigInt(blk.baseFeePerGas);
const gwei = (w) => (Number(w) / 1e9).toFixed(4);
const eth = (w) => (Number(w) / 1e18).toFixed(8);

// Group: each CREATE is its own line; calls are summed per contract.
const groups = new Map();
for (const r of rows) {
  const key = r.isCreate ? `deploy ${r.name}` : `calls ${r.name.split('.')[0]}`;
  const g = groups.get(key) || { gas: 0n, l1: 0n, n: 0, bytes: 0 };
  g.gas += r.gas; g.l1 += r.l1; g.n += 1; g.bytes += r.size;
  groups.set(key, g);
}
let tg = 0n, tl = 0n;
console.log(`base fee: ${gwei(baseFee)} gwei (block ${BigInt(blk.number)})`);
console.log('| Step | Txs | Calldata (bytes) | L2 gas used | L1 data gas (NodeInterface) | Total gas | Cost at base fee (ETH) |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const [k, g] of groups) {
  tg += g.gas; tl += g.l1;
  console.log(`| ${k} | ${g.n} | ${g.bytes} | ${g.gas} | ${l1Rpc ? g.l1 : 'n/a'} | ${g.gas + g.l1} | ${eth((g.gas + g.l1) * baseFee)} |`);
}
console.log(`| **Total** | ${rows.length} | | ${tg} | ${l1Rpc ? tl : 'n/a'} | ${tg + tl} | ${eth((tg + tl) * baseFee)} |`);
console.log(`total at 2x base fee (headroom): ${eth((tg + tl) * baseFee * 2n)} ETH`);
