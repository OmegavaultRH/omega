/**
 * Hosted MCP server entry: node src/main.ts (env: infra/railway/env/mcp-http.env.example). Read and unsigned-build
 * tools only; it holds no key and never signs. Listens on MCP_HTTP_HOST:MCP_HTTP_PORT (Railway sets PORT).
 */
import { z } from 'zod';
import { createMcpHttpServer } from './server.ts';

const list = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);
const env = z
  .object({
    MCP_HTTP_HOST: z.string().default('127.0.0.1'),
    MCP_HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(3700),
    // Robinhood Chain RPC (a keyed URL is a secret: set it from stdin). Default: the public RPC.
    OMEGA_RPC_URL: z.string().url().optional(),
    OMEGA_BASE_RPC_URL: z.string().url().optional(),
    // Arbitrum One, OP Mainnet, Ethereum and Unichain (agent wallets there once Omega's factory is deployed). Default: public RPCs.
    OMEGA_ARBITRUM_RPC_URL: z.string().url().optional(),
    OMEGA_OPTIMISM_RPC_URL: z.string().url().optional(),
    OMEGA_ETHEREUM_RPC_URL: z.string().url().optional(),
    OMEGA_UNICHAIN_RPC_URL: z.string().url().optional(),
    MCP_MAX_BODY_BYTES: z.coerce.number().int().min(1024).max(1024 * 1024).default(128 * 1024),
    MCP_RATE_LIMIT_RPS: z.coerce.number().positive().max(1000).default(2),
    MCP_RATE_LIMIT_BURST: z.coerce.number().int().min(1).max(10_000).default(60),
    MCP_TOOL_CALL_COST: z.coerce.number().int().min(1).max(100).default(4),
    MCP_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(10_000).default(64),
    MCP_MAX_TOOL_CALLS_IN_FLIGHT: z.coerce.number().int().min(1).max(1000).default(16),
    MCP_TOOL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
    // Comma-separated browser origins allowed to call /mcp. Empty: none. "*" and "null" are refused.
    MCP_CORS_ORIGINS: z.string().default('').transform(list).pipe(z.array(z.string().url().startsWith('https://'))),
    // Comma-separated host names to answer for, e.g. mcp.omegavault.tech. Empty: any.
    MCP_ALLOWED_HOSTS: z.string().default('').transform(list).pipe(z.array(z.string().regex(/^[a-z0-9.-]{1,253}$/i))),
    // A header the edge OVERWRITES with the client address (x-real-ip on Railway, after the edge test). Empty: socket peer.
    MCP_CLIENT_IP_HEADER: z.string().regex(/^[a-z0-9-]{1,64}$/i).optional(),
  })
  .parse({
    ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v)),
    ...(process.env.PORT ? { MCP_HTTP_PORT: process.env.PORT } : {}),
  });

// The hosted server never signs: refuse to start if an operator configured the local signer here by mistake.
for (const k of ['OMEGA_AGENT_SIGNER', 'OMEGA_AGENT_PASSPHRASE', 'OMEGA_AGENT_KEYSTORE_DIR']) {
  if (process.env[k]) {
    process.stderr.write(JSON.stringify({ level: 'fatal', msg: `${k} is set: the hosted MCP server never signs and must not hold agent keys. Unset it.` }) + '\n');
    process.exit(1);
  }
}

const server = createMcpHttpServer({
  ...(env.OMEGA_RPC_URL ? { rpcUrl: env.OMEGA_RPC_URL } : {}),
  ...(env.OMEGA_BASE_RPC_URL ? { baseRpcUrl: env.OMEGA_BASE_RPC_URL } : {}),
  remoteRpcUrls: Object.fromEntries(
    [
      [42161, env.OMEGA_ARBITRUM_RPC_URL],
      [10, env.OMEGA_OPTIMISM_RPC_URL],
      [1, env.OMEGA_ETHEREUM_RPC_URL],
      [130, env.OMEGA_UNICHAIN_RPC_URL],
    ].filter(([, u]) => !!u),
  ),
  maxBodyBytes: env.MCP_MAX_BODY_BYTES,
  rateLimitRps: env.MCP_RATE_LIMIT_RPS,
  rateLimitBurst: env.MCP_RATE_LIMIT_BURST,
  toolCallCost: env.MCP_TOOL_CALL_COST,
  maxInFlight: env.MCP_MAX_IN_FLIGHT,
  maxToolCallsInFlight: env.MCP_MAX_TOOL_CALLS_IN_FLIGHT,
  toolTimeoutMs: env.MCP_TOOL_TIMEOUT_MS,
  corsOrigins: env.MCP_CORS_ORIGINS,
  allowedHosts: env.MCP_ALLOWED_HOSTS,
  ...(env.MCP_CLIENT_IP_HEADER ? { clientIpHeader: env.MCP_CLIENT_IP_HEADER } : {}),
});
server.listen(env.MCP_HTTP_PORT, env.MCP_HTTP_HOST, () => {
  process.stdout.write(JSON.stringify({ t: new Date().toISOString(), msg: 'omega mcp http listening', host: env.MCP_HTTP_HOST, port: env.MCP_HTTP_PORT, endpoint: '/mcp' }) + '\n');
});
const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
