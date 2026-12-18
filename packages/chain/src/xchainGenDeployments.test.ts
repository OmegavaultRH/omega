/**
 * Round 3 red team, track A (RT3-D-05): merging the add-on deployment files in gen-deployments.mjs.
 * The rule "an add-on never overwrites a non-zero core key" held (attempts below). But any add-on file could fill ANY
 * zero core key: an xchain.json naming `privacyPoolRegistry` (zero in the live core file) put an arbitrary address
 * where the app looks up the privacy registry. Now each add-on may only write its own keys, and the xchain file's
 * copies of core addresses must equal the core ones. Synthetic chain 31337 and addresses; `--check` writes nothing.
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

const file = (contracts: Record<string, string>) => ({
  format: 'omega-deployments/1',
  chainId: 31337,
  deployer: A(0xde9),
  planHash: '0x01',
  configSha256: '0x02',
  deployedAt: '2026-12-15T00:00:00Z',
  contracts,
  transactions: [],
});
const CORE = { feeConfig: FEE_CONFIG, bridgeFeeSink: BRIDGE_SINK, feeCollector: A(0xfee3), privacyPoolRegistry: Z, shieldedSwapAdapter: Z };

let dir = '';
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

function run(addOns: { xchain?: Record<string, string>; privacy?: Record<string, string> }) {
  dir = mkdtempSync(path.join(os.tmpdir(), 'rt3-gen-'));
  writeFileSync(path.join(dir, 'omega.json'), JSON.stringify(file(CORE)));
  if (addOns.xchain) writeFileSync(path.join(dir, 'xchain.json'), JSON.stringify(file(addOns.xchain)));
  if (addOns.privacy) writeFileSync(path.join(dir, 'privacy.json'), JSON.stringify(file(addOns.privacy)));
  const r = spawnSync(process.execPath, [GEN, '--chain', '31337', '--file', path.join(dir, 'omega.json'), '--check'], { encoding: 'utf8' });
  return `${r.stdout}${r.stderr}`;
}
// Reaching the --check comparison means the merge was accepted (the 31337 TS file does not exist, so it is "out of date").
const accepted = (out: string) => /out of date|up to date/.test(out);

describe('RT3-D-05 gen-deployments add-on merge', { timeout: 300_000 }, () => {
  it('refuted: an add-on cannot overwrite a non-zero core key (xchain or privacy file)', () => {
    expect(accepted(run({ xchain: { feeCollector: A(0xbad) } }))).toBe(false);
    expect(accepted(run({ privacy: { feeConfig: A(0xbad) } }))).toBe(false);
  });

  it('refuted: two add-ons cannot both set the same key', () => {
    expect(accepted(run({ privacy: { privacyPoolRegistry: A(0x9) }, xchain: { xchainEndpoint: A(0xe1), privacyPoolRegistry: A(0xbad) } }))).toBe(false);
  });

  it('RT3-D-05: the xchain file cannot fill a zero core key that belongs to the privacy add-on', () => {
    const out = run({ xchain: { xchainEndpoint: A(0xe1), privacyPoolRegistry: A(0xbad) } });
    expect(accepted(out)).toBe(false);
    expect(out).toMatch(/does not belong to the xchain add-on/);
  });

  it('RT3-D-05: the privacy file cannot add cross-chain keys', () => {
    expect(accepted(run({ privacy: { privacyPoolRegistry: A(0x9), xchainEndpoint: A(0xbad) } }))).toBe(false);
  });

  it("RT3-D-05: the xchain file's fee config / fee sink must be the core ones", () => {
    expect(accepted(run({ xchain: { xchainEndpoint: A(0xe1), xchainFeeConfig: A(0xbad), xchainFeeSink: BRIDGE_SINK } }))).toBe(false);
    expect(accepted(run({ xchain: { xchainEndpoint: A(0xe1), xchainFeeConfig: FEE_CONFIG, xchainFeeSink: A(0xbad) } }))).toBe(false);
  });

  it('the real shapes are accepted (xchain file as DeployOmegaXChain writes it, privacy filling its zero keys)', () => {
    expect(accepted(run({ xchain: { xchainEndpoint: A(0xe1), xchainFeeConfig: FEE_CONFIG, xchainFeeSink: BRIDGE_SINK } }))).toBe(true);
    expect(accepted(run({ privacy: { privacyPoolRegistry: A(0x9), shieldedSwapAdapter: A(0xa), privacyPoolEth: A(0xb) } }))).toBe(true);
  });
});
