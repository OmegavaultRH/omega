/**
 * Base fee keeper CLI (docs/runbooks/base-fee-keeper.md).
 *   node src/cli.ts status   read-only: pending fees per asset on Base, releasable now, last bridges and their fills
 *   node src/cli.ts run      one pass; KEEPER_MODE=dry-run (default) prints unsigned transactions,
 *                            KEEPER_MODE=send signs with KEEPER_PRIVATE_KEY (any funded Base account; it pays gas only)
 *   node src/cli.ts loop     `run` every KEEPER_INTERVAL_SEC
 * Output: one JSON document per pass. Exit 0 ok · 1 error · 2 a simulated or sent transaction failed.
 */
import { createPublicClient, createWalletClient, http, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { BASE_MAINNET, toViemChain } from '@omega/chain';
import { BASE_CHAIN_ID, baseFeeContracts, loadKeeperEnv, policyFromEnv } from './config.ts';
import { runOnce, status, type RunReport } from './keeper.ts';
import { loadState, saveState } from './state.ts';
import { dryRunSubmitter, sendSubmitter } from './submit.ts';

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);

async function main(): Promise<number> {
  const cmd = process.argv[2] ?? 'status';
  const env = loadKeeperEnv();
  const chain = toViemChain(BASE_MAINNET);
  const client = createPublicClient({ chain, transport: http(env.BASE_RPC_URL, { retryCount: 3 }) }) as PublicClient;
  const id = await client.getChainId();
  if (id !== BASE_CHAIN_ID) throw new Error(`BASE_RPC_URL is chain ${id}, not Base (8453)`);
  const contracts = baseFeeContracts();
  const policy = policyFromEnv(env);
  const common = { client, contracts, logChunk: env.KEEPER_LOG_CHUNK, skipLogScan: env.KEEPER_SKIP_LOG_SCAN === 'true', log: (l: string) => console.error(`[base-fee-keeper] ${l}`) };

  if (cmd === 'status') {
    const state = loadState(env.KEEPER_STATE_PATH, env.KEEPER_SCAN_FROM_BLOCK);
    console.log(json(await status({ ...common, state, policy })));
    return 0;
  }
  if (cmd !== 'run' && cmd !== 'loop') throw new Error(`unknown command ${cmd} (status | run | loop)`);

  let submitter;
  if (env.KEEPER_MODE === 'send') {
    const pk = process.env.KEEPER_PRIVATE_KEY;
    if (!pk || !/^0x[0-9a-fA-F]{64}$/.test(pk)) throw new Error('KEEPER_MODE=send needs KEEPER_PRIVATE_KEY (0x + 64 hex) in the environment');
    const account = privateKeyToAccount(pk as Hex);
    const wallet = createWalletClient({ account, chain, transport: http(env.BASE_RPC_URL) });
    submitter = sendSubmitter(client, wallet, account, chain);
  } else {
    submitter = dryRunSubmitter(client, (env.KEEPER_ADDRESS ?? '0x000000000000000000000000000000000000dEaD') as Address);
  }

  const pass = async (): Promise<number> => {
    const state = loadState(env.KEEPER_STATE_PATH, env.KEEPER_SCAN_FROM_BLOCK);
    let report: RunReport;
    try {
      report = await runOnce({ ...common, policy, submitter, state });
    } finally {
      saveState(env.KEEPER_STATE_PATH, state);
    }
    console.log(json({ job: 'base-fee-keeper', at: new Date().toISOString(), ...report }));
    return report.actions.some((a) => a.result === 'simulation_failed' || a.result === 'reverted') ? 2 : 0;
  };

  if (cmd === 'run') return pass();
  for (;;) {
    try {
      await pass();
    } catch (e) {
      console.error(`[base-fee-keeper] pass failed: ${(e as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, env.KEEPER_INTERVAL_SEC * 1000));
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`[base-fee-keeper] ${(e as Error).message}`);
    process.exit(1);
  },
);
