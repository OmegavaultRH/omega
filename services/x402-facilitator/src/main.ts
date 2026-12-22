/**
 * x402 facilitator entry: node src/main.ts (env: infra/railway/env/x402-facilitator.env.example). Listens on
 * X402_HOST:X402_PORT (Railway sets PORT).
 *
 * Refuses to start without X402_FACILITATOR_PRIVATE_KEY unless X402_VERIFY_ONLY=1. The key and the RPC URLs are
 * secrets: never printed, never logged. Startup prints the settlement ADDRESS only.
 */
import { createFacilitator, FacilitatorConfigError } from './facilitator.ts';
import { createFacilitatorServer } from './server.ts';
import type { Hex } from 'viem';

const env = process.env;
const fatal = (msg: string): never => {
  process.stderr.write(JSON.stringify({ level: 'fatal', msg }) + '\n');
  process.exit(1);
};
const int = (name: string, def: number, min: number, max: number): number => {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return fatal(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
};
const num = (name: string, def: number, min: number, max: number): number => {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return fatal(`${name} must be a number from ${min} to ${max}.`);
  return n;
};
const list = (v: string | undefined) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const rpc = (name: string): string | undefined => {
  const v = env[name];
  if (!v) return undefined;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return fatal(`${name} is not a URL.`); // the value itself is never printed
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return fatal(`${name} must be an http(s) URL.`);
  return v;
};

const verifyOnly = env.X402_VERIFY_ONLY === '1' || env.X402_VERIFY_ONLY === 'true';
const rawKey = env.X402_FACILITATOR_PRIVATE_KEY?.trim();
if (!verifyOnly && !rawKey) fatal('X402_FACILITATOR_PRIVATE_KEY is not set. Set it (from stdin), or run with X402_VERIFY_ONLY=1 (direct-transfer only).');
if (rawKey && !/^0x[0-9a-fA-F]{64}$/.test(rawKey)) fatal('X402_FACILITATOR_PRIVATE_KEY must be 0x followed by 64 hex digits.');
const allowedHosts = list(env.X402_ALLOWED_HOSTS);
for (const h of allowedHosts) if (!/^[a-z0-9.-]{1,253}$/i.test(h)) fatal('X402_ALLOWED_HOSTS: comma-separated host names.');
const clientIpHeader = env.X402_CLIENT_IP_HEADER || undefined;
if (clientIpHeader && !/^[a-z0-9-]{1,64}$/i.test(clientIpHeader)) fatal('X402_CLIENT_IP_HEADER: a header name.');
const authToken = env.X402_SETTLE_TOKEN || undefined;
if (authToken && (authToken.length < 24 || !/^\S+$/.test(authToken))) fatal('X402_SETTLE_TOKEN must be at least 24 characters without spaces.');
const storePath = env.X402_CONSUMED_STORE_PATH || undefined;
const allowedPayTo = list(env.X402_ALLOWED_PAY_TO);
for (const a of allowedPayTo) if (!/^0x[0-9a-fA-F]{40}$/.test(a)) fatal('X402_ALLOWED_PAY_TO: comma-separated 0x addresses.');
const receiptTimeoutMs = int('X402_SETTLE_RECEIPT_TIMEOUT_MS', 30_000, 1_000, 120_000);
const port = int('X402_PORT', int('PORT', 3800, 1, 65535), 1, 65535);
const host = env.X402_HOST || '127.0.0.1';
const chainsEnv = list(env.X402_CHAINS || '8453,4663');
const chains: Record<number, { rpcUrl?: string }> = {};
for (const c of chainsEnv) {
  if (!['8453', '4663', '42161', '10', '130'].includes(c)) fatal('X402_CHAINS: a comma-separated subset of 8453,4663,42161,10,130.');
  const u = rpc(`X402_RPC_${c}`);
  chains[Number(c)] = u ? { rpcUrl: u } : {};
}

let facilitator;
try {
  facilitator = createFacilitator({
    chains,
    ...(rawKey && !verifyOnly ? { settlementKey: rawKey as Hex } : {}),
    verifyOnly,
    ...(storePath ? { consumedStorePath: storePath } : {}),
    minConfirmations: int('X402_MIN_CONFIRMATIONS', 1, 1, 100),
    maxTransferAgeSeconds: int('X402_MAX_TRANSFER_AGE_SECONDS', 3600, 60, 7 * 24 * 3600),
    settleTimeoutMs: receiptTimeoutMs,
    ...(allowedPayTo.length ? { allowedPayTo } : {}),
    rpcTimeoutMs: int('X402_RPC_TIMEOUT_MS', 10_000, 1_000, 60_000),
  });
} catch (e) {
  fatal(e instanceof FacilitatorConfigError ? e.message : `Could not start: ${e instanceof Error ? e.name : 'error'}.`);
}
delete process.env.X402_FACILITATOR_PRIVATE_KEY;

if (!facilitator!.persistentConsumedStore) {
  process.stderr.write(
    JSON.stringify({ level: 'warn', msg: 'X402_CONSUMED_STORE_PATH is not set: used direct-transfer hashes are kept IN MEMORY ONLY. A restart would let an old transfer pay again (within X402_MAX_TRANSFER_AGE_SECONDS). Set it to a file on a volume.' }) + '\n',
  );
}

if (!facilitator!.verifyOnly && !authToken && !facilitator!.restrictedPayTo) {
  // X402-05: every eip3009 settle is paid for by the settlement account. Open to anyone and any payee, a caller can
  // loop dust between two of its own addresses and spend the account's gas.
  process.stderr.write(
    JSON.stringify({ level: 'warn', msg: 'Settling eip3009 for ANY caller and ANY payTo: the settlement account pays the gas of every settle. Set X402_SETTLE_TOKEN or X402_ALLOWED_PAY_TO before taking public traffic.' }) + '\n',
  );
}

const server = createFacilitatorServer({
  facilitator: facilitator!,
  maxBodyBytes: int('X402_MAX_BODY_BYTES', 64 * 1024, 1024, 1024 * 1024),
  rateLimitRps: num('X402_RATE_LIMIT_RPS', 5, 0.01, 1000),
  rateLimitBurst: int('X402_RATE_LIMIT_BURST', 100, 1, 10_000),
  settleCost: int('X402_SETTLE_COST', 4, 1, 100),
  maxInFlight: int('X402_MAX_IN_FLIGHT', 64, 1, 10_000),
  maxSettlesInFlight: int('X402_MAX_SETTLES_IN_FLIGHT', 16, 1, 1000),
  // X402-06: the HTTP time limit stays above the receipt wait, so a settle whose transaction was sent is never
  // answered as a plain error without its hash.
  settleTimeoutMs: Math.max(60_000, receiptTimeoutMs + 30_000),
  allowedHosts,
  ...(authToken ? { authToken } : {}),
  ...(clientIpHeader ? { clientIpHeader } : {}),
});
server.listen(port, host, () => {
  process.stdout.write(
    JSON.stringify({
      t: new Date().toISOString(),
      msg: 'omega x402 facilitator listening',
      host,
      port,
      chains: Object.keys(chains).map(Number),
      verifyOnly: facilitator!.verifyOnly,
      settlementAddress: facilitator!.settlementAddress ?? null,
      consumedStore: facilitator!.persistentConsumedStore ? 'file' : 'memory',
      auth: authToken ? 'bearer' : 'none',
      payTo: facilitator!.restrictedPayTo ? 'allowlist' : 'any',
    }) + '\n',
  );
});
const stop = () =>
  server.close(() => {
    facilitator!.close();
    process.exit(0);
  });
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
