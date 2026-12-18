/**
 * Red-team PoC: the settlement CLI printed viem error messages verbatim,
 * which include the full RPC URL and therefore any API key in it. Runs the real CLI against a closed local port.
 */
import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));

describe('SET-01 settlement CLI error output', () => {
  it('does not print the RPC URL path/credentials when the RPC fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omega-set-rt-'));
    try {
      writeFileSync(join(dir, 'econ.json'), JSON.stringify({ chainId: 31337, startBlock: 0, contracts: { FeeCollector: '0x00000000000000000000000000000000000000f1' } }));
      const env = { ...process.env, OMEGA_DB_PATH: join(dir, 'db.sqlite'), SETTLEMENT_ECONOMICS_CONFIG: join(dir, 'econ.json'), SETTLEMENT_RPC_URL: 'http://user:pw@127.0.0.1:9/v2/SUPERSECRETKEY?apikey=ALSOSECRET' };
      const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const p = execFile(process.execPath, [cli, 'reconcile'], { env, timeout: 30_000 }, (err, _out, se) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stderr: se }));
        void p;
      });
      expect(code).not.toBe(0);
      expect(stderr).toContain('settlement:');
      for (const secret of ['SUPERSECRETKEY', 'ALSOSECRET', 'user:pw']) expect(stderr).not.toContain(secret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
