/**
 * Relay fee wrapper add-on (docs/relay-fee.md): contracts/deployments/<chain>/relayfee.json is merged by
 * gen-deployments.mjs under the same rules as the other add-ons: only its own keys, never over a non-zero core key, and
 * its copies of the core fee table / bridge fee sink must equal the core ones. Synthetic chain 31337; `--check` writes
 * nothing.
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
const FEE_CONFIG = A(0xfee1);
const BRIDGE_SINK = A(0xfee2);
const file = (contracts: Record<string, string>) => ({ format: 'omega-deployments/1', chainId: 31337, deployer: A(0xde9), planHash: '0x01', configSha256: '0x02', deployedAt: '2026-12-16T00:00:00Z', contracts, transactions: [] });
const CORE = { feeConfig: FEE_CONFIG, bridgeFeeSink: BRIDGE_SINK, feeCollector: A(0xfee3), privacyPoolRegistry: Z };

let dir = '';
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

function run(addOns: { relayfee?: Record<string, string>; privacy?: Record<string, string> }) {
  dir = mkdtempSync(path.join(os.tmpdir(), 'relayfee-gen-'));
  writeFileSync(path.join(dir, 'omega.json'), JSON.stringify(file(CORE)));
  if (addOns.relayfee) writeFileSync(path.join(dir, 'relayfee.json'), JSON.stringify(file(addOns.relayfee)));
  if (addOns.privacy) writeFileSync(path.join(dir, 'privacy.json'), JSON.stringify(file(addOns.privacy)));
  const r = spawnSync(process.execPath, [GEN, '--chain', '31337', '--file', path.join(dir, 'omega.json'), '--check'], { encoding: 'utf8' });
  return `${r.stdout}${r.stderr}`;
}
const accepted = (out: string) => /out of date|up to date/.test(out);
const REAL = { relayFeeWrapper: A(0x7e1), relayFeeConfig: FEE_CONFIG, relayFeeSink: BRIDGE_SINK, relayDepository: A(0x4cd0) };

describe('relay fee add-on merge (gen-deployments)', { timeout: 300_000 }, () => {
  it('accepts the shape DeployOmegaRelayFee writes', () => {
    expect(accepted(run({ relayfee: REAL }))).toBe(true);
  });
  it('refuses a key that is not a relay fee key (e.g. a zero core key of another add-on)', () => {
    const out = run({ relayfee: { ...REAL, privacyPoolRegistry: A(0xbad) } });
    expect(accepted(out)).toBe(false);
    expect(out).toMatch(/does not belong to the relayfee add-on/);
  });
  it('refuses fee config / fee sink copies that differ from the core', () => {
    expect(accepted(run({ relayfee: { ...REAL, relayFeeConfig: A(0xbad) } }))).toBe(false);
    expect(accepted(run({ relayfee: { ...REAL, relayFeeSink: A(0xbad) } }))).toBe(false);
  });
  it('the privacy file cannot add relay fee keys', () => {
    expect(accepted(run({ privacy: { privacyPoolRegistry: A(0x9), relayFeeWrapper: A(0xbad) } }))).toBe(false);
  });
});
