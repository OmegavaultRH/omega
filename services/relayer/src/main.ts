/**
 * CLI entry: `node src/main.ts`. All configuration is env (see boot.ts, README.md, infra/railway/env/relayer.env.example).
 *   RELAYER_MODE=anvil (default): local anvil 31337 only, anvil unlocked account, no private key.
 *   RELAYER_MODE=live: one chain (RELAYER_CHAIN_ID), local signer from the secret RELAYER_SIGNER_KEY, whose address must
 *   equal RELAYER_PROCESSOR. The process refuses to start on any mismatch.
 */
import { boot, StartRefused } from './boot.ts';
import { createLogger, publicValue } from './log.ts';

const mode = process.env.RELAYER_MODE === 'live' ? 'live' : 'local-prototype';
const log = createLogger(undefined, mode);
try {
  const b = await boot(process.env, { log });
  const port = Number(process.env.RELAYER_PORT ?? '3502');
  const host = process.env.RELAYER_HOST ?? '127.0.0.1';
  b.server.listen(port, host, () => log('listening', { port, mode: b.relayer.mode, chainId: b.relayer.chainId }));
  const shutdown = () => {
    b.stop();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
} catch (e) {
  // Never print the error object itself: only our own messages, which never contain key material.
  if (e instanceof StartRefused) {
    const details = Object.fromEntries(Object.entries(e.details).map(([k, v]) => [k, publicValue(v)]));
    log('refused_start', { reason: e.reason, message: e.message, ...details });
  }
  else log('refused_start', { reason: 'error', message: (e as Error).message?.slice(0, 300) ?? 'unknown' });
  process.exit(1);
}
