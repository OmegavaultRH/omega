/**
 * Monitoring CLI.
 *   node src/cli.ts serve        HTTP on 127.0.0.1:MONITOR_PORT (default 3501)
 *   node src/cli.ts status       print OpsStatus JSON (and write MONITOR_STATUS_OUT if set)
 *   node src/cli.ts statuspage   write the public status page JSON (MONITOR_STATUS_PAGE_OUT, default ./data/status.json)
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { openDb, createViemRpc, politeRpc, rpcHost } from '@omega/indexer';
import { buildOpsStatus, buildStatusPage, loadAlertRules, readIncidents, type MonitorConfig } from './monitor.ts';
import { createMonitorServer } from './server.ts';

const here = dirname(fileURLToPath(import.meta.url));
const env = z
  .object({
    OMEGA_DB_PATH: z.string().default('./data/omega.sqlite'),
    MONITOR_PORT: z.coerce.number().int().default(3501),
    /** Bind address. 127.0.0.1 by default; '::' only on a private network with no public domain (infra/railway). */
    MONITOR_HOST: z.string().default('127.0.0.1'),
    /** Comma-separated private host names accepted in the Host header (e.g. monitoring.railway.internal). */
    MONITOR_ALLOWED_HOSTS: z.string().default(''),
    MONITOR_RPC_TARGETS: z.string().default('[{"chainId":4663,"url":"https://rpc.mainnet.chain.robinhood.com"}]'),
    MONITOR_STATUS_OUT: z.string().optional(),
    MONITOR_STATUS_PAGE_OUT: z.string().default('./data/status.json'),
    MONITOR_INCIDENTS_PATH: z.string().default(join(here, '../data/incidents.json')),
    MONITOR_ALERT_RULES: z.string().default(join(here, '../alert-rules.json')),
    MONITOR_ENVIRONMENT: z.enum(['local', 'testnet', 'production']).default('local'),
    OPS_DEV_PASSPHRASE: z.string().min(12).optional(),
  })
  .parse(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v)));

function codeHash(): string {
  const h = createHash('sha256');
  for (const f of readdirSync(here).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).sort()) h.update(readFileSync(join(here, f)));
  return `sha256:${h.digest('hex').slice(0, 16)}`;
}

const targets = z.array(z.object({ chainId: z.number().int(), url: z.string().url() })).parse(JSON.parse(env.MONITOR_RPC_TARGETS));
const config: MonitorConfig = {
  rpcTargets: targets.map((t) => ({ chainId: t.chainId, provider: rpcHost(t.url), rpc: politeRpc(createViemRpc(t.chainId, t.url, 10_000), { maxRps: 2, backoff: { baseMs: 500, maxMs: 2000, maxAttempts: 2 } }) })),
  rules: loadAlertRules(env.MONITOR_ALERT_RULES),
  version: { service: '@omega/monitoring@0.1.0', codeHash: codeHash() },
  environment: env.MONITOR_ENVIRONMENT,
};
const db = openDb(env.OMEGA_DB_PATH);
const cmd = process.argv[2] ?? 'status';

if (cmd === 'serve') {
  const allowedHosts = env.MONITOR_ALLOWED_HOSTS.split(',').map((h) => h.trim()).filter(Boolean);
  if (allowedHosts.some((h) => !/\.railway\.internal$|^localhost$/.test(h))) throw new Error('MONITOR_ALLOWED_HOSTS accepts private names only (*.railway.internal): this server has no authentication');
  createMonitorServer({ db, config, incidentsPath: env.MONITOR_INCIDENTS_PATH, passphrase: env.OPS_DEV_PASSPHRASE, allowedHosts }).listen(env.MONITOR_PORT, env.MONITOR_HOST, () =>
    console.log(JSON.stringify({ msg: 'omega monitoring listening', host: env.MONITOR_HOST, port: env.MONITOR_PORT, allowedHosts, incidentEditing: env.OPS_DEV_PASSPHRASE ? 'enabled (local dev gate)' : 'disabled' })),
  );
} else if (cmd === 'status') {
  const s = await buildOpsStatus(db, config);
  const json = JSON.stringify(s, null, 2);
  if (env.MONITOR_STATUS_OUT) {
    mkdirSync(dirname(env.MONITOR_STATUS_OUT), { recursive: true });
    writeFileSync(env.MONITOR_STATUS_OUT, json);
  }
  console.log(json);
} else if (cmd === 'statuspage') {
  const page = buildStatusPage(await buildOpsStatus(db, config), readIncidents(env.MONITOR_INCIDENTS_PATH));
  mkdirSync(dirname(env.MONITOR_STATUS_PAGE_OUT), { recursive: true });
  writeFileSync(env.MONITOR_STATUS_PAGE_OUT, JSON.stringify(page, null, 2));
  console.log(`wrote ${env.MONITOR_STATUS_PAGE_OUT}`);
} else {
  console.error(`unknown command ${cmd}`);
  process.exit(2);
}
