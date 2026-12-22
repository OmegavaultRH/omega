/**
 * The block a local fork starts from. Forks are pinned to one block per chain (tests/fork-blocks.json) so anvil and
 * forge serve repeated runs from their RPC cache (~/.foundry/cache/rpc/<chain>/<block>; anvil keeps one file per upstream URL)
 * instead of downloading the same state again on every run.
 *
 * Overrides (per run):
 *   OMEGA_FORK_BLOCK_<chainId>=latest|pinned|<number>   one chain, e.g. OMEGA_FORK_BLOCK_4663=latest
 *   OMEGA_FORK_BLOCK=latest|pinned|<number>             every chain (a number only makes sense for single-chain runs)
 *
 * Without an override the pinned block is used, except where it could not be served:
 *   - the source is a local node (127.0.0.1 / localhost): that node decides its own block;
 *   - the source is the chain's public RPC and that RPC keeps no old state (Robinhood Chain): latest. The public RPC is
 *     free, so such runs cost nothing; OMEGA_FORK_UPSTREAM (an archive RPC, billed per request) gets the pinned block
 *     and is cached after its first run.
 *
 * Plain TypeScript with erasable types only: imported by .mjs scripts (node strips the types) and by vitest suites.
 */
import { readFileSync } from 'node:fs';

type Pin = { name: string; block: number; publicRpc: string; publicRpcHasOldState: boolean };

export const FORK_PINS: Record<string, Pin> = (() => {
  const raw = JSON.parse(readFileSync(new URL('../fork-blocks.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  const out: Record<string, Pin> = {};
  for (const [k, v] of Object.entries(raw)) if (/^\d+$/.test(k)) out[k] = v as Pin;
  return out;
})();

const norm = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();
const isLocal = (u: string) => /^\w+:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(u.trim());

function parseOverride(name: string, v: string): 'latest' | 'pinned' | bigint {
  const s = v.trim().toLowerCase();
  if (s === 'latest' || s === 'pinned') return s;
  if (/^\d+$/.test(s)) return BigInt(s);
  throw new Error(`${name} must be latest, pinned or a block number`);
}

/**
 * The fork block for `chainId` when forking from `source` (the upstream URL), or undefined for "latest".
 * `env` defaults to process.env.
 */
export function forkBlock(chainId: number | bigint, source: string, env: Record<string, string | undefined> = process.env): bigint | undefined {
  const id = String(chainId);
  const pin = FORK_PINS[id];
  const name = env[`OMEGA_FORK_BLOCK_${id}`] !== undefined ? `OMEGA_FORK_BLOCK_${id}` : 'OMEGA_FORK_BLOCK';
  const raw = env[name];
  if (raw !== undefined && raw.trim() !== '') {
    const o = parseOverride(name, raw);
    if (o === 'latest') return undefined;
    if (typeof o === 'bigint') return o;
    if (!pin) throw new Error(`${name}=pinned, but tests/fork-blocks.json has no block for chain ${id}`);
    return BigInt(pin.block);
  }
  if (!pin || isLocal(source)) return undefined;
  if (!pin.publicRpcHasOldState && norm(source) === norm(pin.publicRpc)) return undefined;
  return BigInt(pin.block);
}

/** anvil arguments for the fork block: ['--fork-block-number', '<n>'], or [] for latest. */
export function forkBlockArgs(chainId: number | bigint, source: string, env: Record<string, string | undefined> = process.env): string[] {
  const b = forkBlock(chainId, source, env);
  return b === undefined ? [] : ['--fork-block-number', b.toString()];
}

/** A short note for logs ("block 73758000 (pinned)" / "latest"); never contains the source URL. */
export function forkBlockNote(chainId: number | bigint, source: string, env: Record<string, string | undefined> = process.env): string {
  const b = forkBlock(chainId, source, env);
  return b === undefined ? 'latest block' : `block ${b}${FORK_PINS[String(chainId)]?.block === Number(b) ? ' (pinned, RPC cache)' : ''}`;
}

/**
 * Stops an anvil child process so that it writes its RPC cache: SIGTERM, then wait for it to exit (SIGKILL after
 * `ms`). A SIGKILL straight away loses the cache of the run.
 */
export async function stopAnvil(proc: { pid?: number | undefined; exitCode: number | null; signalCode?: string | null; kill(sig?: NodeJS.Signals): boolean; once(ev: 'exit', fn: () => void): unknown } | null | undefined, ms = 15_000): Promise<void> {
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode) return;
  const exited = new Promise<void>((res) => proc.once('exit', () => res()));
  proc.kill('SIGTERM');
  const timer = new Promise<'timeout'>((res) => (setTimeout(() => res('timeout'), ms) as unknown as { unref?: () => void }).unref?.());
  if ((await Promise.race([exited, timer])) === 'timeout') proc.kill('SIGKILL');
}
