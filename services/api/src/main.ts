/** API entry: node src/main.ts (env: see infra/env/api.env.example). Opens the shared SQLite DB read-only and never migrates it. */
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { MIGRATIONS, openDb, schemaVersion } from '@omega/indexer';
import { createPublicClient, http } from 'viem';
import sharp from 'sharp';
import { createApiServer } from './server.ts';
import { TokenLogoService } from './tokenLogo.ts';
import { TokenDirectory, TokenSearchService, hoodlockLockedTokens, httpJsonRpc } from './tokenSearch.ts';

const env = z
  .object({
    OMEGA_DB_PATH: z.string().default('./data/omega.sqlite'),
    API_HOST: z.string().default('127.0.0.1'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(3500),
    API_RATE_LIMIT_RPS: z.coerce.number().positive().default(5),
    API_RATE_LIMIT_BURST: z.coerce.number().int().positive().default(30),
    API_CORS_ORIGINS: z.string().default('*'),
    API_TRUST_PROXY: z.enum(['true', 'false']).default('false'),
    API_TRUST_PROXY_HOPS: z.coerce.number().int().min(1).max(8).default(1),
    // A header the edge overwrites with the client address (Railway documents X-Real-IP). Empty = not used.
    API_CLIENT_IP_HEADER: z.string().regex(/^[a-z0-9-]{1,64}$/i).optional(),
    API_CACHE_MAX_AGE: z.coerce.number().int().min(0).default(15),
    API_DEFAULT_CHAIN: z.coerce.number().int().default(4663),
    // Chains the API answers for (comma-separated ids). Default: 4663, 46630, 31337. Add 8453 when a Base indexer
    // instance (infra/env/indexer-base.env.example) writes into the same DB.
    API_CHAINS: z
      .string()
      .regex(/^\d{1,10}(,\d{1,10})*$/, 'comma-separated chain ids')
      .transform((v) => [...new Set(v.split(',').map(Number))])
      .optional(),
    API_SCHEMA_WAIT_S: z.coerce.number().int().min(0).max(600).default(120),
    // Creator logos (/v1/token-logo): read launchpad metadata on 4663 and proxy the image (re-encoded, size-capped).
    TOKEN_LOGOS: z.enum(['on', 'off']).default('on'),
    TOKEN_LOGO_RPC_URL: z.string().url().default('https://rpc.mainnet.chain.robinhood.com'),
    TOKEN_LOGO_IPFS_GATEWAY: z.string().url().startsWith('https://').default('https://gateway.pinata.cloud'),
    // Metadata RPC budget for /v1/token-logo (all callers together): calls per minute and reads in flight.
    TOKEN_LOGO_RPC_CALLS_PER_MIN: z.coerce.number().int().min(10).max(100_000).default(600),
    TOKEN_LOGO_METADATA_IN_FLIGHT: z.coerce.number().int().min(1).max(64).default(4),
    // Token search (/v1/tokens/search): in-memory directory of Pons launches + HoodLock-locked tokens on 4663,
    // built in the background from factory logs and Multicall3 reads. RPC defaults to TOKEN_LOGO_RPC_URL.
    TOKEN_SEARCH: z.enum(['on', 'off']).default('on'),
    TOKEN_SEARCH_RPC_URL: z.string().url().optional(),
    TOKEN_SEARCH_REFRESH_S: z.coerce.number().int().min(30).max(3600).default(180),
    TOKEN_SEARCH_MAX_TOKENS: z.coerce.number().int().min(1000).max(1_000_000).default(200_000),
    // Saved directory (restored on start so a restart does not serve an empty search for minutes). Empty = off.
    TOKEN_SEARCH_SNAPSHOT_PATH: z.string().min(1).optional(),
    // Event-loop ms per second that uncached searches may use, all clients together; past it → 503 busy.
    TOKEN_SEARCH_BUDGET_MS_PER_S: z.coerce.number().int().min(10).max(1000).default(200),
  })
  .parse(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v)));

// Strictly read-only: the API never creates or migrates the DB (threat model G-R5). The indexer owns the schema.
if (!existsSync(env.OMEGA_DB_PATH)) {
  console.error(JSON.stringify({ msg: 'database not found; run the indexer first (pnpm index:hoodlock)', path: env.OMEGA_DB_PATH }));
  process.exit(1);
}
const db = openDb(env.OMEGA_DB_PATH, { readOnly: true });
const want = Math.max(...MIGRATIONS.map((m) => m.version));
// start.sh launches the indexer and the API together: on a deploy that adds a migration the indexer may still be
// applying it, so wait up to API_SCHEMA_WAIT_S for it before giving up.
let have = schemaVersion(db);
for (const until = Date.now() + env.API_SCHEMA_WAIT_S * 1000; have < want && Date.now() < until; have = schemaVersion(db)) {
  await new Promise((r) => setTimeout(r, 1000));
}
if (have !== want) {
  console.error(JSON.stringify({ msg: 'database schema is not current; run the indexer once to migrate it', have, want }));
  process.exit(1);
}
const log = (l: Record<string, unknown>) => process.stdout.write(JSON.stringify(l) + '\n');
const tokenSearch =
  env.TOKEN_SEARCH === 'on'
    ? new TokenSearchService([
        new TokenDirectory({
          chainId: 4663,
          rpc: httpJsonRpc(env.TOKEN_SEARCH_RPC_URL ?? env.TOKEN_LOGO_RPC_URL),
          lockedTokens: (after) => hoodlockLockedTokens(db, 4663, after),
          refreshMs: env.TOKEN_SEARCH_REFRESH_S * 1000,
          maxEntries: env.TOKEN_SEARCH_MAX_TOKENS,
          ...(env.TOKEN_SEARCH_SNAPSHOT_PATH ? { snapshotPath: env.TOKEN_SEARCH_SNAPSHOT_PATH } : {}),
          log,
        }),
      ])
    : null;
const server = createApiServer(db, {
  rateLimitRps: env.API_RATE_LIMIT_RPS,
  rateLimitBurst: env.API_RATE_LIMIT_BURST,
  corsOrigins: env.API_CORS_ORIGINS === '*' ? '*' : env.API_CORS_ORIGINS.split(',').map((s) => s.trim()),
  trustProxy: env.API_TRUST_PROXY === 'true',
  trustProxyHops: env.API_TRUST_PROXY_HOPS,
  ...(env.API_CLIENT_IP_HEADER ? { clientIpHeader: env.API_CLIENT_IP_HEADER.toLowerCase() } : {}),
  cacheMaxAge: env.API_CACHE_MAX_AGE,
  defaultChainId: env.API_DEFAULT_CHAIN,
  ...(env.API_CHAINS ? { chains: env.API_CHAINS.includes(env.API_DEFAULT_CHAIN) ? env.API_CHAINS : [env.API_DEFAULT_CHAIN, ...env.API_CHAINS] } : {}),
  tokenLogos:
    env.TOKEN_LOGOS === 'on'
      ? new TokenLogoService({ readers: { 4663: createPublicClient({ transport: http(env.TOKEN_LOGO_RPC_URL, { timeout: 8_000, retryCount: 1 }) }) }, ipfsGateway: env.TOKEN_LOGO_IPFS_GATEWAY, sharp, rpcCallsPerMinute: env.TOKEN_LOGO_RPC_CALLS_PER_MIN, metadataInFlight: env.TOKEN_LOGO_METADATA_IN_FLIGHT })
      : null,
  tokenSearch,
  searchBudgetMsPerSec: env.TOKEN_SEARCH_BUDGET_MS_PER_S,
});
tokenSearch?.start();
server.listen(env.API_PORT, env.API_HOST, () => console.log(JSON.stringify({ msg: 'omega api listening', host: env.API_HOST, port: env.API_PORT })));
