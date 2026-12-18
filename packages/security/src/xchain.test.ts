/** Omega bridge (contracts/src/xchain) calls decode to what they move, and the analyzer says it plainly. Synthetic. */
import { describe, expect, it } from 'vitest';
import { buildXChainCancel, buildXChainClaim, buildXChainFill, buildXChainOpen, buildXChainRefund, xchainPayload, OMEGA_XCHAIN_ENDPOINT_ABI, type XChainIntent } from '@omega/chain';
import { encodeFunctionData } from 'viem';
import { decodeCalldata } from './decode.ts';
import { analyzeTransaction } from './analyze.ts';

const EP = '0x00000000000000000000000000000000000e0002' as const;
const ME = '0x00000000000000000000000000000000000a11ce' as const;
const TO = '0x00000000000000000000000000000000000b0b0b' as const;
const EVIL = '0x0000000000000000000000000000000000ba0bad' as const;
const NOW = 1_800_000_000;
const p = { inputAsset: null, amount: 10n ** 18n, outputAsset: null, outputAmount: 99n * 10n ** 16n, recipient: TO, fillDeadline: BigInt(NOW + 3600), maxFeeBps: 10, deadline: BigInt(NOW + 1200) };
const it_: XChainIntent = { srcChainId: 4663n, srcEndpoint: EP, dstChainId: 1n, dstEndpoint: '0x00000000000000000000000000000000000e0001', nonce: 1n, depositor: ME, inputAsset: '0x0000000000000000000000000000000000000000', inputAmount: 999n * 10n ** 15n, feeAmount: 10n ** 15n, outputAsset: '0x0000000000000000000000000000000000000000', outputAmount: 99n * 10n ** 16n, recipient: TO, fillDeadline: BigInt(NOW + 3600) };

describe('Omega bridge decoding and screening', () => {
  it('open decodes as a bridge to the recipient with amount, minimum delivered and capped fee', () => {
    const c = buildXChainOpen(4663, EP, p, BigInt(NOW));
    const d = decodeCalldata(c.to, c.data, c.value);
    expect(d).toMatchObject({ kind: 'bridge', functionName: 'open', recipient: TO, amount: 10n ** 18n, amountMin: 99n * 10n ** 16n });
    expect(d.args).toMatchObject({ xchain: 'open', omegaMaxFeeBps: 10 });
    const r = analyzeTransaction({ from: ME, to: c.to, data: c.data, value: c.value }, { chainId: 4663, now: NOW * 1000, intent: { kind: 'other', recipient: TO, amount: 10n ** 18n } });
    expect(r.findings.some((f) => f.title === 'Held by the Omega bridge until delivery')).toBe(true);
    expect(r.findings.some((f) => f.category === 'unexpected_recipient')).toBe(false);
  });

  it('a changed recipient or amount is caught against what the user entered', () => {
    const c = buildXChainOpen(4663, EP, { ...p, recipient: EVIL }, BigInt(NOW));
    const r = analyzeTransaction({ from: ME, to: c.to, data: c.data, value: c.value }, { chainId: 4663, now: NOW * 1000, intent: { kind: 'other', recipient: TO, amount: 10n ** 18n } });
    expect(r.verdict).toBe('high_risk');
    expect(r.findings.some((f) => f.category === 'unexpected_recipient' && /Recipient/.test(f.title))).toBe(true);
    const c2 = buildXChainOpen(4663, EP, { ...p, amount: 2n * 10n ** 18n }, BigInt(NOW));
    const r2 = analyzeTransaction({ from: ME, to: c2.to, data: c2.data, value: c2.value }, { chainId: 4663, now: NOW * 1000, intent: { kind: 'other', recipient: TO, amount: 10n ** 18n } });
    expect(r2.findings.some((f) => f.title === 'Amount is not the one you entered')).toBe(true);
  });

  it('an expired fill deadline is flagged', () => {
    const c = buildXChainOpen(4663, EP, p, BigInt(NOW));
    const r = analyzeTransaction({ from: ME, to: c.to, data: c.data, value: c.value }, { chainId: 4663, now: (NOW + 7200) * 1000 });
    expect(r.findings.some((f) => f.title === 'Fill deadline already passed')).toBe(true);
  });

  it('relayer fill, cancel, refund, claim and rollup-only messages are explained', () => {
    const g = { maxSubmissionCost: 10n ** 15n, gasLimit: 300_000n, maxFeePerGas: 10n ** 8n };
    const f = buildXChainFill(it_, ME, g);
    const fr = analyzeTransaction({ from: ME, to: f.to, data: f.data, value: f.value }, { chainId: 1, now: NOW * 1000 });
    expect(fr.findings.some((x) => x.title === 'You pay a bridge transfer from your own funds' && x.severity === 'medium')).toBe(true);
    expect(decodeCalldata(f.to, f.data, f.value)).toMatchObject({ kind: 'bridge', recipient: TO, amount: it_.outputAmount, destinationChainId: 1n });
    const c = buildXChainCancel(it_, g);
    expect(decodeCalldata(c.to, c.data, c.value)).toMatchObject({ kind: 'bridge', recipient: ME, amount: 10n ** 18n });
    const rf = buildXChainRefund(it_);
    expect(decodeCalldata(rf.to, rf.data).args.xchain).toBe('refund');
    const cl = buildXChainClaim(4663, EP, null, EVIL);
    const clr = analyzeTransaction({ from: ME, to: cl.to, data: cl.data }, { chainId: 4663, now: NOW * 1000 });
    expect(clr.findings.some((x) => x.title === 'Payout goes to another address')).toBe(true);
    const m = encodeFunctionData({ abi: OMEGA_XCHAIN_ENDPOINT_ABI, functionName: 'receiveMessage', args: [1n, xchainPayload(1, `0x${'11'.repeat(32)}`, ME)] });
    const mr = analyzeTransaction({ from: ME, to: EP, data: m }, { chainId: 4663, now: NOW * 1000 });
    expect(mr.findings.some((x) => x.title === 'Only the chains themselves can send this')).toBe(true);
  });
});

describe('RT3-X-01 resendMessage screening', () => {
  it('a resend decodes as an Omega bridge step and is explained, not "unknown call"', async () => {
    const { buildXChainResend } = await import('@omega/chain');
    const intent = { ...it_, srcChainId: 1n, dstChainId: 4663n, srcEndpoint: '0x00000000000000000000000000000000000e0001' as const, dstEndpoint: EP };
    const c = buildXChainResend(intent);
    const d = decodeCalldata(c.to, c.data, c.value);
    expect(d).toMatchObject({ kind: 'bridge', functionName: 'resendMessage' });
    expect(d.args).toMatchObject({ xchain: 'resend' });
    const r = analyzeTransaction({ from: ME, to: c.to, data: c.data, value: c.value }, { chainId: 4663, now: NOW * 1000 });
    expect(r.findings.some((f) => f.title === 'Sends a bridge result again')).toBe(true);
    expect(r.findings.some((f) => f.category === 'unknown_call')).toBe(false);
  });
});
