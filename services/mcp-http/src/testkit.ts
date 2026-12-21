/** Test helpers: stub tools and in-process servers on ephemeral ports (closed after each test file). */
import { afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { OmegaTools } from '@omega/mcp';
import { createMcpHttpServer, type McpHttpConfig } from './server.ts';

export const D = '0x000000000000000000000000000000000000dEaD';

export function stubTools(calls: string[], behave: Record<string, (...a: unknown[]) => unknown> = {}): OmegaTools {
  return new Proxy({}, {
    get: (_t, k: string) => async (...a: unknown[]) => {
      calls.push(`${k}:${JSON.stringify(a)}`);
      if (behave[k]) return behave[k]!(...a);
      return { ok: true, tool: k };
    },
  }) as unknown as OmegaTools;
}

const servers: Server[] = [];
export async function start(cfg: Partial<McpHttpConfig> = {}) {
  const s = createMcpHttpServer({ log: () => {}, rateLimitRps: 1_000, rateLimitBurst: 10_000, ...cfg });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
afterAll(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});

