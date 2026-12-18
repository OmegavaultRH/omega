/**
 * Swap router add-on (contracts/src/dex/OmegaSwapRouter.sol): contracts/deployments/<chain>/swaprouter.json is merged
 * by gen-deployments.mjs under the same rules as the other add-ons: only its own keys, never over a non-zero core key,
 * and its copy of the payments fee sink must equal the core one. Synthetic chain 31337; `--check` writes nothing.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const GEN = path.join(ROOT, 'packages/chain/scripts/gen-deployments.mjs');
const Z = '0x0000000000000000000000000000000000000000';
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const PAY_SINK = A(0xfee4);
const file = (contracts: Record<string, string>) => ({ format: 'omega-deployments/1', chainId: 31337, deployer: A(0xde9), planHash: '0x01', configSha256: '0x02', deployedAt: '2026-12-16T00:00:00Z', contracts, transactions: [] });
const CORE = { feeConfig: A(0xfee1), paymentsFeeSink: PAY_SINK, feeCollector: A(0xfee3), universalSwapAdapter: A(0xada), ponsV2Venue: A(0x1728), privacyPoolRegistry: Z };

let dir = '';
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

function run(addOns: { swaprouter?: Record<string, string>; privacy?: Record<string, string> }) {
  dir = mkdtempSync(path.join(os.tmpdir(), 'swaprouter-gen-'));
  writeFileSync(path.join(dir, 'omega.json'), JSON.stringify(file(CORE)));
  if (addOns.swaprouter) writeFileSync(path.join(dir, 'swaprouter.json'), JSON.stringify(file(addOns.swaprouter)));
  if (addOns.privacy) writeFileSync(path.join(dir, 'privacy.json'), JSON.stringify(file(addOns.privacy)));
  const r = spawnSync(process.execPath, [GEN, '--chain', '31337', '--file', path.join(dir, 'omega.json'), '--check'], { encoding: 'utf8' });
  return `${r.stdout}${r.stderr}`;
}
const accepted = (out: string) => /out of date|up to date/.test(out);
const REAL = { swapRouter: A(0x5a11), swapRouterFeeSink: PAY_SINK, swapRouterPonsV2Venue: A(0x9e1) };

describe('swap router add-on merge (gen-deployments)', { timeout: 300_000 }, () => {
  it('accepts the shape DeployOmegaSwapRouter writes', () => {
    expect(accepted(run({ swaprouter: REAL }))).toBe(true);
  });
  it('never overwrites a core key (e.g. the core adapter or its Pons venue)', () => {
    const out = run({ swaprouter: { ...REAL, universalSwapAdapter: A(0xbad) } });
    expect(accepted(out)).toBe(false);
    expect(run({ swaprouter: { ...REAL, ponsV2Venue: A(0xbad) } })).toMatch(/does not belong to the swaprouter add-on/);
  });
  it('refuses a fee sink copy that differs from the core payments sink', () => {
    expect(accepted(run({ swaprouter: { ...REAL, swapRouterFeeSink: A(0xbad) } }))).toBe(false);
  });
  it('the privacy file cannot add swap router keys', () => {
    expect(accepted(run({ privacy: { privacyPoolRegistry: A(0x9), swapRouter: A(0xbad) } }))).toBe(false);
  });
});
