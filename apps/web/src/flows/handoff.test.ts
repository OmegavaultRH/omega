import { describe, expect, it } from 'vitest';
import { encodeErrorResult, parseAbi } from 'viem';
import { TX_GAS_CAP } from '@omega/chain';
import { checkExtensionId, configuredExtensionIds, handoffGasLimit, HANDOFF_GAS_LIMIT_CAP, kindFor, markUsed, needsHandoffGas, parseHandoffFragment, payloadCommitment, prepareHandoffGas, sendToExtension, usedRecord, validateHandoff } from './handoff.ts';
import { baseHandoffOffered } from './multichain.ts';
import type { KV } from '../lib/persist.ts';

const P = { jobId: 'job_abcdef12', token: 'a'.repeat(32), ext: 'b'.repeat(32) };
const data = (over: Record<string, unknown> = {}) => ({
  jobId: 'job_abcdef12',
  tx: { to: '0x5FC5360D0400A0FD4F2AF552ADD042D716F1D168', data: '0x095ea7b3' + '0'.repeat(128), value: '0', chainId: 4663 },
  from: '0x1111111111111111111111111111111111111111',
  summary: 'Approve 25 USDG',
  expiresAt: 2_000,
  reviewedDigest: '0x' + 'c'.repeat(64),
  ...over,
});
const mem = (): KV => {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
};

describe('handoff', () => {
  it('accepts only job id, 32-hex token and extension id in the fragment', () => {
    expect(parseHandoffFragment(`#job=${P.jobId}&t=${P.token}&ext=${P.ext}`)).toEqual(P);
    expect(parseHandoffFragment(`#job=${P.jobId}&t=XYZ&ext=${P.ext}`)).toBeNull();
    expect(parseHandoffFragment(`#job=../x&t=${P.token}&ext=${P.ext}`)).toBeNull();
    expect(parseHandoffFragment(`#job=${P.jobId}&t=${P.token}&ext=notanid`)).toBeNull();
  });

  it('re-derives the transaction and flags every problem', () => {
    const ok = validateHandoff(data(), P, 1_000);
    if (!ok.ok) throw new Error(ok.error);
    expect(ok.v.problems).toEqual([]);
    expect(ok.v.tx).toMatchObject({ chainId: 4663, to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', value: 0n });
    expect(ok.v.commitment).toBe(payloadCommitment(ok.v.tx));
    const bad = validateHandoff(data({ jobId: 'job_other123', expiresAt: 500, reviewedDigest: '', tx: { ...data().tx, chainId: 1 } }), P, 1_000);
    if (!bad.ok) throw new Error(bad.error);
    expect(bad.v.problems.sort()).toEqual(['expired', 'job_mismatch', 'not_reviewed', 'unsupported_chain']);
    expect(validateHandoff({ ...data(), extra: 1 }, P, 0)).toMatchObject({ ok: false });
    expect(validateHandoff(data({ tx: { ...data().tx, value: '1.5' } }), P, 0)).toMatchObject({ ok: false });
  });

  it('commitment changes with any byte of the payload', () => {
    const a = validateHandoff(data(), P, 0);
    const b = validateHandoff(data({ tx: { ...data().tx, data: '0x095ea7b3' + '0'.repeat(127) + '1' } }), P, 0);
    if (!a.ok || !b.ok) throw new Error('x');
    expect(a.v.commitment).not.toBe(b.v.commitment);
  });

  it('single use per job: same hash is idempotent, a different hash is refused', () => {
    const s = mem();
    const h1 = `0x${'1'.repeat(64)}` as const;
    expect(usedRecord(P.jobId, s)).toBeNull();
    markUsed(P.jobId, h1, 4663, 1, s);
    markUsed(P.jobId, h1, 4663, 2, s);
    expect(usedRecord(P.jobId, s)).toEqual({ txHash: h1, chainId: 4663, at: 1 });
    expect(() => markUsed(P.jobId, `0x${'2'.repeat(64)}`, 4663, 3, s)).toThrow(/different transaction/);
  });

  it('labels the mirror job from the selector', () => {
    expect(kindFor('0x')).toBe('transfer');
    expect(kindFor('0x095ea7b3')).toBe('approve');
    expect(kindFor('0x25e16063')).toBe('bridge');
    expect(kindFor('0x439370b1')).toBe('bridge');
    expect(kindFor('0x08635a95')).toBe('bridge_claim');
    expect(kindFor('0xeda1122c')).toBe('bridge_redeem');
  });

  it('accepts a parent-chain payload only for a verified canonical-bridge entry point', () => {
    const inbox = validateHandoff(data({ tx: { to: '0x1A07cc4BD17E0118BdB54D70990D2158AbAD7a2D', data: '0x439370b1', value: '1000', chainId: 1 } }), P, 1_000);
    if (!inbox.ok) throw new Error(inbox.error);
    expect(inbox.v.problems).toEqual([]);
    const outbox = validateHandoff(data({ tx: { to: '0xf0ce991ea4A0d2400A4AB49b20ae333f6Dce3DE9', data: '0x08635a95', value: '0', chainId: 1 } }), P, 1_000);
    expect(outbox.ok && outbox.v.problems).toEqual([]);
    // The Bridge contract itself is not an entry point; the mainnet Inbox on Sepolia is not either.
    const bridge = validateHandoff(data({ tx: { to: '0xDf8755334ce7A73cCF6b581C02eA649AE3E864b3', data: '0x', value: '1', chainId: 1 } }), P, 1_000);
    expect(bridge.ok && bridge.v.problems).toEqual(['unsupported_chain']);
    const wrongParent = validateHandoff(data({ tx: { to: '0x1A07cc4BD17E0118BdB54D70990D2158AbAD7a2D', data: '0x439370b1', value: '1', chainId: 11155111 } }), P, 1_000);
    expect(wrongParent.ok && wrongParent.v.problems).toEqual(['unsupported_chain']);
  });

  it('accepts Base (8453) only where this build offers Base, Arbitrum One (42161) once its core is deployed, and refuses every other chain', () => {
    const baseTx = { to: '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc', data: '0x', value: '1', chainId: 8453 };
    const on = validateHandoff(data({ tx: baseTx }), P, 1_000, { base: true });
    if (!on.ok) throw new Error(on.error);
    expect(on.v.problems).toEqual([]);
    expect(on.v.tx.chainId).toBe(8453);
    // The commitment stays over (chainId, to, value, keccak(data)): no gas in it.
    expect(on.v.commitment).toBe(payloadCommitment({ chainId: 8453, to: baseTx.to.toLowerCase() as `0x${string}`, data: '0x', value: 1n }));
    const off = validateHandoff(data({ tx: baseTx }), P, 1_000, { base: false });
    expect(off.ok && off.v.problems).toEqual(['unsupported_chain']);
    for (const chainId of [10, 130, 137, 84532]) {
      const r = validateHandoff(data({ tx: { ...baseTx, chainId } }), P, 1_000, { base: true });
      expect(r.ok && r.v.problems, String(chainId)).toEqual(['unsupported_chain']);
    }
    // Arbitrum One: its core is in contracts/deployments/42161, so the build offers it (remoteHandoffOffered)…
    const arb = validateHandoff(data({ tx: { ...baseTx, chainId: 42161 } }), P, 1_000, { base: true });
    expect(arb.ok && arb.v.problems).toEqual([]);
    // …and refuses it where the build does not.
    const arbOff = validateHandoff(data({ tx: { ...baseTx, chainId: 42161 } }), P, 1_000, { base: true, next: () => false });
    expect(arbOff.ok && arbOff.v.problems).toEqual(['unsupported_chain']);
    // Every other check still applies to a Base payload.
    const bad = validateHandoff(data({ jobId: 'job_other123', expiresAt: 500, reviewedDigest: '', tx: baseTx }), P, 1_000, { base: true });
    expect(bad.ok && bad.v.problems.sort()).toEqual(['expired', 'job_mismatch', 'not_reviewed']);
    // Production and local web builds offer Base sends today, so both offer Base handoffs; the default follows the build.
    expect(baseHandoffOffered('production')).toBe(true);
    expect(baseHandoffOffered('local')).toBe(true);
    expect(validateHandoff(data({ tx: baseTx }), P, 1_000).ok && (validateHandoff(data({ tx: baseTx }), P, 1_000) as { v: { problems: string[] } }).v.problems).toEqual([]);
  });

  it('Base handoff gas: an explicit limit from the estimate, below the 2^24 cap', () => {
    expect(needsHandoffGas(8453)).toBe(true);
    expect(needsHandoffGas(4663)).toBe(false);
    expect(handoffGasLimit(21_000n)).toBe(57_300n);
    expect(handoffGasLimit(13_000_000n)).toBe(HANDOFF_GAS_LIMIT_CAP);
    expect(handoffGasLimit(HANDOFF_GAS_LIMIT_CAP)).toBeNull();
    expect(handoffGasLimit(0n)).toBeNull();
    expect(HANDOFF_GAS_LIMIT_CAP < TX_GAS_CAP).toBe(true);
  });

  it('prepareHandoffGas test-runs from the reviewed sender; a revert is plain words and gives no gas', async () => {
    const tx = { chainId: 8453, to: '0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc' as const, data: '0xabcdef01' as const, value: 0n };
    const from = '0x1111111111111111111111111111111111111111' as const;
    const seen: unknown[] = [];
    const ok = await prepareHandoffGas({ estimateGas: async (a: unknown) => (seen.push(a), 100_000n) } as never, from, tx);
    expect(ok).toEqual({ ok: true, gas: 160_000n, estimate: 100_000n });
    expect(seen[0]).toMatchObject({ account: from, to: tx.to, data: tx.data, value: 0n });
    const revert = encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: ['not the owner'] });
    const failed = await prepareHandoffGas({ estimateGas: async () => { throw Object.assign(new Error('execution reverted'), { cause: { data: revert } }); } } as never, from, tx);
    expect(failed).toMatchObject({ ok: false, message: /would fail: not the owner\. Nothing can be signed/ });
    const proposalGone = encodeErrorResult({ abi: parseAbi(['error ProposalNotPending(bytes32 hash)']), errorName: 'ProposalNotPending', args: [`0x${"7".repeat(64)}`] });
    const agentFail = await prepareHandoffGas({ estimateGas: async () => { throw { data: proposalGone }; } } as never, from, tx);
    expect(agentFail).toMatchObject({ ok: false, message: /would fail: this request is no longer pending/ });
    const tooBig = await prepareHandoffGas({ estimateGas: async () => 16_500_000n } as never, from, tx);
    expect(tooBig).toMatchObject({ ok: false, message: /above what one Base transaction may use/ });
  });

  it('wraps chrome.runtime.sendMessage with validation and lastError handling', async () => {
    const sent: unknown[] = [];
    const rt = { sendMessage: (_e: string, m: unknown, cb: (r: unknown) => void) => (sent.push(m), cb({ ok: true, data: { x: 1 } })) };
    expect(await sendToExtension(rt, P.ext, 'handoff.get', { jobId: P.jobId, token: P.token })).toEqual({ ok: true, data: { x: 1 } });
    expect(sent[0]).toMatchObject({ v: 1, type: 'handoff.get', payload: { jobId: P.jobId } });
    const broken = { lastError: { message: 'Could not establish connection' }, sendMessage: (_e: string, _m: unknown, cb: (r: unknown) => void) => cb(undefined) };
    expect(await sendToExtension(broken, P.ext, 'handoff.get', {})).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });
});

describe('extension id allow-list (threat model G-W4)', () => {
  const DEV = 'bljndhadbeejlcaohjggpojmhlkjcikf';
  const PUB = 'abcdefghijklmnopabcdefghijklmnop';
  it('production builds use only VITE_EXTENSION_IDS; the dev unpacked id is ignored there', () => {
    expect(configuredExtensionIds({ MODE: 'production', VITE_EXTENSION_IDS: '', VITE_EXTENSION_DEV_ID: DEV })).toEqual([]);
    expect(configuredExtensionIds({ MODE: 'production', VITE_EXTENSION_IDS: ` ${PUB} , not-an-id`, VITE_EXTENSION_DEV_ID: DEV })).toEqual([PUB]);
  });
  it('dev and devnet builds add the unpacked dev id', () => {
    expect(configuredExtensionIds({ MODE: 'development', VITE_EXTENSION_DEV_ID: DEV })).toEqual([DEV]);
    expect(configuredExtensionIds({ MODE: 'devnet', VITE_EXTENSION_IDS: PUB, VITE_EXTENSION_DEV_ID: DEV })).toEqual([PUB, DEV]);
  });
  it('refuses an id that is not on the list, and refuses everything when the list is empty', () => {
    expect(checkExtensionId(PUB, [PUB])).toEqual({ ok: true });
    const other = checkExtensionId('ponmlkjihgfedcbaponmlkjihgfedcba', [PUB]);
    expect(other.ok).toBe(false);
    expect(!other.ok && other.reason).toBe('unknown_id');
    expect(!other.ok && other.message).toMatch(/not an OMEGA extension known to this build/);
    const none = checkExtensionId(PUB, []);
    expect(!none.ok && none.reason).toBe('none_configured');
  });
});
