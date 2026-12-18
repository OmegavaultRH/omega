/**
 * Red team round 3 (2026-12-15), web xchain flow. Synthetic addresses, no network.
 * RT3-WEB-01: the refund / close steps took their target contract from a receipt log read over RPC and labelled it
 * "verified (from the Omega deployments file)". A forged `IntentOpened` log (lying RPC) could name any contract as the
 * destination endpoint, and a lying gas quote could attach any amount of ETH to the close step.
 */
import { describe, expect, it } from 'vitest';
import type { XChainIntent } from '@omega/chain';
import { XCHAIN_MAX_MESSAGE_VALUE_WEI, planXChainCancel, planXChainRefund } from './xchain.ts';

const EP = '0x00000000000000000000000000000000000e0002' as const;
const PEER = '0x00000000000000000000000000000000000e1e01' as const;
const EVIL = '0x00000000000000000000000000000000000bad01' as const;
const ME = '0x00000000000000000000000000000000000a11ce' as const;
const TO = '0x00000000000000000000000000000000000b0b0b' as const;
const NOW = 1_800_000_000_000;
const lookup = (c: number, k: string) => (c === 4663 && k === 'xchainEndpoint' ? EP : c === 1 && k === 'l1XChainEndpoint' ? PEER : undefined);
const base: XChainIntent = { srcChainId: 4663n, srcEndpoint: EP, dstChainId: 1n, dstEndpoint: PEER, nonce: 1n, depositor: ME, inputAsset: '0x0000000000000000000000000000000000000000', inputAmount: 999n, feeAmount: 1n, outputAsset: '0x0000000000000000000000000000000000000000', outputAmount: 990n, recipient: TO, fillDeadline: BigInt(NOW / 1000 - 10) };
const gas = { maxSubmissionCost: 10n ** 14n, gasLimit: 300_000n, maxFeePerGas: 10n ** 8n };
const allOk = (s: { checks: { ok: boolean }[] }) => s.checks.every((c) => c.ok);

describe('RT3-WEB-01 xchain refund / close: endpoints pinned to the deployments file', () => {
  it('honest intent (endpoints from the deployments file) still passes every check', () => {
    expect(allOk(planXChainRefund(base, ME, NOW, lookup))).toBe(true);
    expect(allOk(planXChainCancel(base, ME, gas, NOW, lookup))).toBe(true);
  });

  it('a forged log naming another destination contract cannot pass the close review', () => {
    const c = planXChainCancel({ ...base, dstEndpoint: EVIL }, ME, gas, NOW, lookup);
    expect(c.tx.to).toBe(EVIL.toLowerCase());
    expect(allOk(c)).toBe(false);
    // and the analyzer is not told it is the Omega contract
    expect(JSON.stringify(c.analysis, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain('from the Omega deployments file');
  });

  it('a forged log naming another source contract cannot pass the refund review', () => {
    expect(allOk(planXChainRefund({ ...base, srcEndpoint: EVIL }, ME, NOW, lookup))).toBe(false);
  });

  it('chains that are not the route are refused even with matching-looking endpoints', () => {
    expect(allOk(planXChainCancel({ ...base, dstChainId: 4663n, dstEndpoint: EP }, ME, gas, NOW, lookup))).toBe(false);
  });

  it('nothing deployed: refund and close never pass (default lookup = the real deployments file)', () => {
    const empty = () => undefined;
    expect(allOk(planXChainRefund(base, ME, NOW, empty))).toBe(false);
    expect(allOk(planXChainCancel(base, ME, gas, NOW, empty))).toBe(false);
  });

  it('a lying gas quote cannot attach more than the message cap to the close step', () => {
    const big = { maxSubmissionCost: 5n * 10n ** 18n, gasLimit: 300_000n, maxFeePerGas: 10n ** 8n };
    const c = planXChainCancel(base, ME, big, NOW, lookup);
    expect(c.tx.value > XCHAIN_MAX_MESSAGE_VALUE_WEI).toBe(true);
    expect(allOk(c)).toBe(false);
  });
});
