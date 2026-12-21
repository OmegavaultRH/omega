/**
 * Economics add-ons (docs/economics/go-live.md): contracts/deployments/<chain>/economics.json (buyback + burn) and
 * rewards.json (HoodLock eligibility) are merged by gen-deployments.mjs: only their own keys, filling the zero core
 * keys (burnVerifier, buybackExecutor, eligibilityAdapter), never a non-zero core key. Synthetic chain 31337; `--check`
 * writes nothing.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { deploymentsFileName } from './deployPlan.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const GEN = path.join(ROOT, 'packages/chain/scripts/gen-deployments.mjs');
const Z = '0x0000000000000000000000000000000000000000';
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const file = (contracts: Record<string, string>) => ({ format: 'omega-deployments/1', chainId: 31337, deployer: A(0xde9), planHash: '0x01', configSha256: '0x02', deployedAt: '2026-12-17T00:00:00Z', contracts, transactions: [] });
const CORE = { feeCollector: A(0xfee3), buybackReserve: A(0xb0), rewardDistributor: A(0xd1), burnVerifier: Z, buybackExecutor: Z, eligibilityAdapter: Z };

let dir = '';
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

function run(addOns: Record<string, Record<string, string>>) {
  dir = mkdtempSync(path.join(os.tmpdir(), 'economics-gen-'));
  writeFileSync(path.join(dir, 'omega.json'), JSON.stringify(file(CORE)));
  for (const [name, c] of Object.entries(addOns)) writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(file(c)));
  const r = spawnSync(process.execPath, [GEN, '--chain', '31337', '--file', path.join(dir, 'omega.json'), '--check'], { encoding: 'utf8' });
  return `${r.stdout}${r.stderr}`;
}
const accepted = (out: string) => /out of date|up to date/.test(out);
const ECON = { burnVerifier: A(0xb1), buybackExecutor: A(0xb2), buybackAdapter: A(0xb3) };

describe('economics add-ons merge (gen-deployments)', { timeout: 300_000 }, () => {
  it('accepts the shapes DeployOmegaBuyback / DeployOmegaRewards write (zero core keys filled)', () => {
    expect(accepted(run({ economics: ECON }))).toBe(true);
    expect(accepted(run({ economics: ECON, rewards: { eligibilityAdapter: A(0xe1) } }))).toBe(true);
  });
  it('refuses foreign keys, missing keys and a non-zero core key', () => {
    expect(run({ economics: { ...ECON, buybackReserve: A(0xbad) } })).toMatch(/does not belong to the economics add-on/);
    expect(accepted(run({ economics: { burnVerifier: A(0xb1), buybackExecutor: A(0xb2) } }))).toBe(false);
    expect(accepted(run({ rewards: { eligibilityAdapter: A(0xe1), burnVerifier: A(0xbad) } }))).toBe(false);
    expect(accepted(run({ privacy: { buybackExecutor: A(0xbad) } }))).toBe(false);
  });
  it('the /admin/deploy page names the file after the add-on', () => {
    expect(deploymentsFileName({ phases: [{ id: 'economics' }] } as never)).toBe('economics.json');
    expect(deploymentsFileName({ phases: [{ id: 'rewards' }] } as never)).toBe('rewards.json');
    expect(deploymentsFileName({ phases: [{ id: 'swaprouter' }] } as never)).toBe('swaprouter.json');
    expect(deploymentsFileName({ phases: [{ id: 'core' }, { id: 'deferred' }] } as never)).toBe('omega.json');
    expect(deploymentsFileName({ phases: [{ id: 'remote' }] } as never)).toBe('omega.json');
    expect(deploymentsFileName({ phases: [{ id: 'remote-core' }] } as never)).toBe('omega-core.json');
  });
});
