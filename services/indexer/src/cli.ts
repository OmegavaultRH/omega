/**
 * Indexer CLI.
 *   node src/cli.ts once         one bounded run (INDEXER_MAX_PAGES), then exit   (default)
 *   node src/cli.ts watch        loop every INDEXER_POLL_MS
 *   node src/cli.ts find-start   binary-search the HoodLock deployment block (eth_getCode, archive RPC)
 *   node src/cli.ts status       print sources/checkpoints/event counts from the DB (no RPC)
 *   node src/cli.ts rollback <block>   delete indexed data above <block> for INDEXER_CHAIN_ID (operator recovery)
 * Read-only against every chain: this process never signs or sends transactions.
 */
import { HOODLOCK_ABI } from '@omega/chain';
import { openDb } from './db.ts';
import { loadEnv, sourcesFromEnv, sourcesForRun } from './config.ts';
import { runIndexer, findDeploymentBlock, rollbackTo } from './indexer.ts';
import { createViemRpc, politeRpc, rpcHost } from './rpc.ts';
import { sourceStatus, eventCounts, eventRange, reorgCount } from './store.ts';
import { createLogger } from './redact.ts';
import { jsonReplacer } from './db.ts';

void HOODLOCK_ABI;
const cmd = process.argv[2] ?? 'once';
const env = loadEnv();
const log = createLogger('indexer');

function rpc() {
  const chainRpcs: Record<number, string> = { 4663: 'https://rpc.mainnet.chain.robinhood.com', 46630: 'https://rpc.testnet.chain.robinhood.com', 31337: 'http://127.0.0.1:8545' };
  const url = env.INDEXER_RPC_URL ?? chainRpcs[env.INDEXER_CHAIN_ID];
  if (!url) throw new Error(`no RPC url for chain ${env.INDEXER_CHAIN_ID}`);
  log('rpc', { chainId: env.INDEXER_CHAIN_ID, provider: rpcHost(url), maxRps: env.INDEXER_MAX_RPS });
  return politeRpc(createViemRpc(env.INDEXER_CHAIN_ID, url), { maxRps: env.INDEXER_MAX_RPS });
}

/** Optional independent provider (G-R1). Refused if it is the same host as the primary: that witnesses nothing. */
function witness() {
  const url = env.INDEXER_WITNESS_RPC_URL;
  if (!url) return undefined;
  const chainRpcs: Record<number, string> = { 4663: 'https://rpc.mainnet.chain.robinhood.com', 46630: 'https://rpc.testnet.chain.robinhood.com', 31337: 'http://127.0.0.1:8545' };
  const primary = env.INDEXER_RPC_URL ?? chainRpcs[env.INDEXER_CHAIN_ID] ?? '';
  if (new URL(url).host === new URL(primary).host) throw new Error('INDEXER_WITNESS_RPC_URL must be a different provider host than the primary RPC');
  log('witness rpc', { chainId: env.INDEXER_CHAIN_ID, provider: rpcHost(url), logs: env.INDEXER_WITNESS_LOGS });
  return politeRpc(createViemRpc(env.INDEXER_CHAIN_ID, url), { maxRps: env.INDEXER_MAX_RPS });
}

async function once() {
  const db = openDb(env.OMEGA_DB_PATH);
  const r = rpc();
  const w = witness();
  const res = await runIndexer({
    db,
    rpc: r,
    chainId: env.INDEXER_CHAIN_ID,
    sources: sourcesForRun(env, db),
    cutoff: env.INDEXER_CUTOFF,
    confirmations: env.INDEXER_CONFIRMATIONS,
    pageSize: env.INDEXER_PAGE_SIZE,
    minPageSize: env.INDEXER_MIN_PAGE_SIZE,
    maxPageSize: env.INDEXER_MAX_PAGE_SIZE,
    reorgWindow: env.INDEXER_REORG_WINDOW,
    maxPages: env.INDEXER_MAX_PAGES,
    ...(w ? { witness: w, witnessLogs: env.INDEXER_WITNESS_LOGS } : {}),
    ...(env.INDEXER_TO_BLOCK !== undefined ? { toBlock: env.INDEXER_TO_BLOCK } : {}),
    log,
  });
  console.log(JSON.stringify({ result: res, rpc: r.stats, ...(w ? { witnessRpc: w.stats } : {}) }, jsonReplacer, 2));
  db.close();
  return res;
}

async function main() {
  if (cmd === 'once') await once();
  else if (cmd === 'watch') {
    for (;;) {
      try {
        await once();
      } catch (e) {
        log('run failed', { error: (e as Error).message });
      }
      await new Promise((r) => setTimeout(r, env.INDEXER_POLL_MS));
    }
  } else if (cmd === 'find-start') {
    const r = rpc();
    const src = sourcesFromEnv(env).find((s) => s.kind === 'hoodlock');
    if (!src) throw new Error('no hoodlock source configured');
    const latest = await r.getBlock('finalized');
    const b = await findDeploymentBlock(r, src.address, 0n, latest!.number);
    console.log(JSON.stringify({ address: src.address, deploymentBlock: b?.toString() ?? null, requests: r.stats.requests }));
  } else if (cmd === 'status') {
    const db = openDb(env.OMEGA_DB_PATH);
    const out = sourceStatus(db).map((s) => ({ ...s, counts: eventCounts(db, s.chainId, s.contract), range: eventRange(db, s.chainId, s.contract) }));
    console.log(JSON.stringify({ sources: out, reorgs: reorgCount(db) }, jsonReplacer, 2));
  } else if (cmd === 'rollback') {
    const n = process.argv[3];
    if (!n || !/^\d+$/.test(n)) throw new Error('usage: rollback <block>');
    const db = openDb(env.OMEGA_DB_PATH);
    const removed = rollbackTo(db, env.INDEXER_CHAIN_ID, BigInt(n), { checkpointBlock: BigInt(n), oldHash: 'operator', newHash: 'operator' });
    console.log(JSON.stringify({ chainId: env.INDEXER_CHAIN_ID, rolledBackTo: n, eventsRemoved: removed }));
  } else {
    console.error(`unknown command ${cmd}`);
    process.exit(2);
  }
}

main().catch((e) => {
  log('fatal', { error: (e as Error).message });
  process.exit(1);
});
