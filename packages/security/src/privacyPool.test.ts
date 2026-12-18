/** OMEGA privacy-pool and shielded-action calls: decoding (address-gated or exact shape) and findings. */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeFunctionData, toFunctionSelector, type Hex } from 'viem';
import {
  PRIVACY_POOL_CALL_ABI,
  PRIVACY_REGISTRY_CALL_ABI,
  SHIELDED_BATCH_CALL_ABI,
  SHIELDED_BATCH_INTENT_PARAMS,
  SHIELDED_EXIT_CALL_ABI,
  SHIELDED_SEND_ACTION_PARAMS,
  SHIELDED_SWAP_ACTION_PARAMS,
} from '@omega/chain';
// The SDK depends on this package, so its encoders are imported by path (tests only): payloads are built exactly as
// the app builds them.
import { encodeShieldedBridge, encodeShieldedSendNote, encodeShieldedSendStealth, encodeShieldedSwap } from '../../sdk/src/shielded.ts';
import { decodeCalldata, flattenCalls } from './decode.ts';
import { analyzeTransaction, type AnalysisContext, type AnalysisReport } from './analyze.ts';
import { decodeShieldedPayload, type PrivacyKnownAddresses } from './privacyPool.ts';

const USER = '0x1111111111111111111111111111111111111111' as const;
const RELAYER = '0x2222222222222222222222222222222222222222' as const;
const POOL = '0x3333333333333333333333333333333333333333' as const;
const POOL2 = '0x3333333333333333333333333333333333333334' as const;
const TOKEN = '0x4444444444444444444444444444444444444444' as const;
const SWAP = '0x5555555555555555555555555555555555555551' as const;
const SEND = '0x5555555555555555555555555555555555555552' as const;
const BRIDGE = '0x5555555555555555555555555555555555555553' as const;
const BATCH = '0x5555555555555555555555555555555555555554' as const;
const REGISTRY = '0x6666666666666666666666666666666666666666' as const;
const STRANGER = '0x7777777777777777777777777777777777777777' as const;
const L1 = '0x8888888888888888888888888888888888888888' as const;
const ETH_POOL = '0x9999999999999999999999999999999999999999' as const;
const ZERO = '0x0000000000000000000000000000000000000000' as const;
const EXIT = `0x${'ab'.repeat(32)}` as Hex;
const ZERO32 = `0x${'00'.repeat(32)}` as Hex;
const G = '0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' as Hex;
const NOW_MS = 1_800_000_000_000;
const NOW = BigInt(NOW_MS / 1000);

const KNOWN: PrivacyKnownAddresses = {
  pools: [
    { address: POOL, asset: TOKEN, symbol: 'TKN', decimals: 6 },
    { address: POOL2, asset: TOKEN, symbol: 'TKN', decimals: 6 },
    { address: ETH_POOL, asset: ZERO, symbol: 'ETH', decimals: 18 },
  ],
  registry: REGISTRY,
  adapters: { swap: SWAP, send: SEND, bridge: BRIDGE, batch: BATCH },
};
const ctx = (extra: Partial<AnalysisContext> = {}): AnalysisContext => ({ chainId: 31337, now: NOW_MS, privacy: KNOWN, ...extra });

// PLONK proof: uint256[24]
const PROOF = Array.from({ length: 24 }, () => 0n) as unknown as readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
function withdrawData(p: { recipient: `0x${string}`; data?: Hex; relayFee?: bigint; withdrawn?: bigint; feeRecipient?: `0x${string}`; pq?: boolean }): Hex {
  const w = { processor: RELAYER, recipient: p.recipient, feeRecipient: p.feeRecipient ?? RELAYER, relayFee: p.relayFee ?? 0n, data: p.data ?? '0x' };
  const pub = [1n, 2n, p.withdrawn ?? 1_000_000n, 3n, 4n, 5n];
  if (p.pq) return encodeFunctionData({ abi: PRIVACY_POOL_CALL_ABI, functionName: 'withdraw', args: [w, PROOF as never, [...pub, 6n] as never, '0x01', '0x02'] });
  return encodeFunctionData({ abi: PRIVACY_POOL_CALL_ABI, functionName: 'withdraw', args: [w, PROOF as never, pub as never] });
}
const swapData = (o: Partial<{ minAmountOut: bigint; deadline: bigint; outputPool: `0x${string}`; exitCommitment: Hex; router: `0x${string}`; maxFeeBps: number }> = {}) =>
  encodeAbiParameters(SHIELDED_SWAP_ACTION_PARAMS, [{ router: o.router ?? SWAP, poolFee: 3000, minAmountOut: o.minAmountOut ?? 5n, deadline: o.deadline ?? NOW + 600n, outputPool: o.outputPool ?? POOL2, outputPrecommitment: 7n, exitCommitment: o.exitCommitment ?? EXIT, maxFeeBps: o.maxFeeBps ?? 50 }]);
const intentData = (o: Partial<{ minAmountOut: bigint; exitCommitment: Hex; refund: bigint; outputPool: `0x${string}` }> = {}) =>
  encodeAbiParameters(SHIELDED_BATCH_INTENT_PARAMS, [{ epoch: 42n, router: SWAP, poolFee: 3000, outputPool: o.outputPool ?? POOL2, minAmountOut: o.minAmountOut ?? 5n, outputPrecommitment: 7n, refundPrecommitment: o.refund ?? 8n, exitCommitment: o.exitCommitment ?? EXIT }]);

const cats = (r: AnalysisReport) => r.findings.map((f) => f.category);
const titles = (r: AnalysisReport) => r.findings.map((f) => f.title);
const all: AnalysisReport[] = [];
const run = (tx: { to: `0x${string}`; data: Hex; value?: bigint; from?: `0x${string}` }, c: AnalysisContext = ctx()) => {
  const r = analyzeTransaction({ from: tx.from ?? USER, to: tx.to, data: tx.data, value: tx.value ?? 0n }, c);
  all.push(r);
  return r;
};

describe('ABIs match the compiled contracts', () => {
  const out = fileURLToPath(new URL('../../../contracts/out/', import.meta.url));
  const ids = (name: string): Record<string, string> => JSON.parse(readFileSync(`${out}${name}.sol/${name}.json`, 'utf8')).methodIdentifiers;
  it.skipIf(!existsSync(`${out}OmegaPrivacyPool.sol/OmegaPrivacyPool.json`))('every decoded selector exists in contracts/out', () => {
    const have = new Set([...Object.values(ids('OmegaPrivacyPool')), ...Object.values(ids('QuantumAuthPrivacyPool')), ...Object.values(ids('PrivacyPoolRegistry')), ...Object.values(ids('ShieldedBatchSwap'))].map((x) => `0x${x}`));
    for (const abi of [PRIVACY_POOL_CALL_ABI, PRIVACY_REGISTRY_CALL_ABI, SHIELDED_EXIT_CALL_ABI, SHIELDED_BATCH_CALL_ABI]) {
      for (const f of abi) if (f.type === 'function') expect(have, f.name).toContain(toFunctionSelector(f));
    }
  });
});

describe('deposit', () => {
  const dep = (asset: `0x${string}`, value: bigint, pre = 7n) => encodeFunctionData({ abi: PRIVACY_POOL_CALL_ABI, functionName: 'deposit', args: [asset, value, pre] });

  it('decodes at a known pool and explains what becomes public', () => {
    const d = decodeCalldata(POOL, dep(TOKEN, 1_500_000n), 0n, 0, { privacy: KNOWN });
    expect(d).toMatchObject({ kind: 'privacy_deposit', token: TOKEN, amount: 1_500_000n, privacy: { recognizedBy: 'known_address', poolListed: true } });
    const r = run({ to: POOL, data: dep(TOKEN, 1_500_000n) });
    expect(r.verdict).toBe('no_known_risk');
    const f = r.findings.find((x) => x.category === 'privacy_disclosure')!;
    expect(f.explanation).toMatch(/1\.5 TKN/);
    expect(f.explanation).toMatch(/depositor/);
  });

  it('without a list: decoded by exact shape only, and says so', () => {
    const d = decodeCalldata(STRANGER, dep(TOKEN, 5n));
    expect(d.kind).toBe('privacy_deposit');
    expect(d.privacy?.recognizedBy).toBe('call_shape');
    const r = run({ to: STRANGER, data: dep(TOKEN, 5n) }, ctx({ privacy: undefined }));
    expect(titles(r)).toContain('Recognized as an OMEGA privacy call by its shape only');
    expect(r.verdict).toBe('review');
  });

  it('a generic deposit(address,uint256,uint256) is not claimed (precommitment out of field, extra bytes)', () => {
    expect(decodeCalldata(STRANGER, dep(TOKEN, 5n, 0n)).kind).toBe('unknown');
    expect(decodeCalldata(STRANGER, dep(TOKEN, 5n, 1n << 255n)).kind).toBe('unknown');
    expect(decodeCalldata(STRANGER, `${dep(TOKEN, 5n)}00` as Hex).kind).toBe('unknown');
  });

  it('unlisted pool is high risk; wrong asset and value mismatches are flagged', () => {
    expect(run({ to: STRANGER, data: dep(TOKEN, 5n) }).findings.some((f) => f.category === 'unknown_privacy_contract' && f.severity === 'high')).toBe(true);
    expect(titles(run({ to: POOL, data: dep(STRANGER, 5n) }))).toContain('Wrong asset for this pool');
    expect(titles(run({ to: ETH_POOL, data: dep(ZERO, 5n), value: 4n }))).toContain('Native amount does not match the deposit');
    expect(titles(run({ to: POOL, data: dep(TOKEN, 5n), value: 1n }))).toContain('Native currency sent with a token deposit');
    expect(run({ to: ETH_POOL, data: dep(ZERO, 5n), value: 5n }).verdict).toBe('no_known_risk');
  });
});

describe('withdraw', () => {
  it('plain classical withdrawal: public facts, no action', () => {
    const d = decodeCalldata(POOL, withdrawData({ recipient: USER }), 0n, 0, { privacy: KNOWN });
    expect(d).toMatchObject({ kind: 'privacy_withdraw', recipient: USER, amount: 1_000_000n, token: TOKEN, privacy: { poolKind: 'classical' } });
    expect(d.children).toBeUndefined();
    const r = run({ to: POOL, data: withdrawData({ recipient: USER, relayFee: 10_000n }) });
    expect(r.verdict).toBe('no_known_risk');
    expect(r.findings.find((f) => f.category === 'privacy_disclosure')!.explanation).toMatch(/relayer/);
  });

  it('QuantumAuth withdraw (uint256[7], pq key, pq signature) decodes', () => {
    const d = decodeCalldata(POOL, withdrawData({ recipient: USER, pq: true }), 0n, 0, { privacy: KNOWN });
    expect(d.privacy).toMatchObject({ poolKind: 'quantum_auth', signals: { authKeyHash: 6n } });
    expect(run({ to: POOL, data: withdrawData({ recipient: USER, pq: true }) }).findings.find((f) => f.category === 'privacy_disclosure')!.explanation).toMatch(/ML-DSA/);
  });

  it('relay fee: >= 10 % medium, >= 50 % high, above the amount would revert', () => {
    const r1 = run({ to: POOL, data: withdrawData({ recipient: USER, relayFee: 200_000n }) });
    expect(r1.findings.find((f) => f.category === 'relay_fee')).toMatchObject({ severity: 'medium', title: 'Relay fee is 20.00 % of the amount withdrawn' });
    expect(run({ to: POOL, data: withdrawData({ recipient: USER, relayFee: 600_000n }) }).findings.find((f) => f.category === 'relay_fee')!.severity).toBe('high');
    expect(titles(run({ to: POOL, data: withdrawData({ recipient: USER, relayFee: 2_000_000n }) }))).toContain('Relay fee exceeds the amount withdrawn');
    expect(titles(run({ to: POOL, data: withdrawData({ recipient: USER, relayFee: 1n, feeRecipient: ZERO }) }))).toContain('Relay fee goes to the zero address');
  });

  it('EOA / adapter mismatch between recipient and data', () => {
    // Data present, recipient not a listed adapter.
    expect(run({ to: POOL, data: withdrawData({ recipient: USER, data: encodeShieldedBridge({ l1Recipient: L1 }) }) }).findings.some((f) => f.title === 'Action data sent to an address that is not a known adapter' && f.severity === 'high')).toBe(true);
    // Data present, recipient known to be an EOA (no list).
    expect(titles(run({ to: POOL, data: withdrawData({ recipient: USER, data: encodeShieldedBridge({ l1Recipient: L1 }) }) }, ctx({ privacy: undefined, accountKind: () => 'eoa' })))).toContain('Action data sent to an ordinary account');
    // No data, recipient is an adapter: funds stuck.
    expect(run({ to: POOL, data: withdrawData({ recipient: SWAP }) }).findings.some((f) => f.title === 'Plain withdrawal paid to an adapter contract' && f.severity === 'high')).toBe(true);
    // No data, recipient is some contract.
    expect(titles(run({ to: POOL, data: withdrawData({ recipient: STRANGER }) }, ctx({ accountKind: () => 'contract' })))).toContain('Plain withdrawal to a contract');
  });

  it('unlisted pool, native value and extra bytes at a known pool are flagged', () => {
    expect(run({ to: STRANGER, data: withdrawData({ recipient: USER }) }).findings.some((f) => f.category === 'unknown_privacy_contract')).toBe(true);
    expect(run({ to: POOL, data: withdrawData({ recipient: USER }), value: 1n }).verdict).toBe('high_risk');
    const tampered = `${withdrawData({ recipient: USER })}ff` as Hex;
    expect(decodeCalldata(POOL, tampered, 0n, 0, { privacy: KNOWN })).toMatchObject({ kind: 'privacy_withdraw', malformed: true });
    expect(decodeCalldata(STRANGER, tampered).kind).toBe('unknown');
    expect(decodeCalldata(POOL, withdrawData({ recipient: USER }).slice(0, 200) as Hex, 0n, 0, { privacy: KNOWN }).malformed).toBe(true);
  });
});

describe('shielded action payloads', () => {
  it('swap (SDK encoder) at the swap adapter', () => {
    const data = encodeShieldedSwap({ router: SWAP, poolFee: 3000, minAmountOut: 9n, deadline: NOW + 600n, outputPool: POOL2, outputPrecommitment: 7n, exitCommitment: EXIT }, NOW);
    const d = decodeCalldata(POOL, withdrawData({ recipient: SWAP, data }), 0n, 0, { privacy: KNOWN });
    expect(d.children?.[0]).toMatchObject({ kind: 'shielded_action', privacy: { action: { matchedBy: 'known_adapter', adapterRole: 'swap', payload: { format: 'swap', minAmountOut: 9n, outputPool: POOL2 } } } });
    const r = run({ to: POOL, data: withdrawData({ recipient: SWAP, data }) });
    expect(r.verdict).toBe('no_known_risk');
    expect(titles(r)).toContain('Shielded swap: what becomes public');
  });

  it('swap tampering: min 0, far deadline, past deadline, zero exit, unknown pool / router', () => {
    const f = (o: Parameters<typeof swapData>[0], c?: AnalysisContext) => run({ to: POOL, data: withdrawData({ recipient: SWAP, data: swapData(o) }) }, c);
    expect(cats(f({ minAmountOut: 0n }))).toContain('zero_min_output');
    expect(f({ deadline: NOW + 86_400n }).findings.find((x) => x.title === 'Swap deadline is far in the future')!.severity).toBe('medium');
    expect(titles(f({ deadline: NOW - 1n }))).toContain('Swap deadline already passed');
    expect(titles(f({ exitCommitment: ZERO32 }))).toContain('No exit path for the new note');
    expect(f({ outputPool: STRANGER }).findings.some((x) => x.category === 'unknown_privacy_contract' && x.severity === 'high')).toBe(true);
    expect(titles(f({ router: STRANGER }, ctx({ privacy: { ...KNOWN, routers: [SWAP] } })))).toContain('Swap router is not a known router');
    // Omega fee cap bound by the proof is shown (info); a cap above the 1 % ceiling is called out.
    expect(titles(f({}))).toContain('Omega private swap fee: at most 0.50%');
    expect(f({ maxFeeBps: 500 }).findings.find((x) => x.title === 'Omega private swap fee: at most 5.00%')!.explanation).toMatch(/never be above 1.00%/);
  });

  it('send note and send stealth (SDK encoders)', () => {
    const note = encodeShieldedSendNote({ chainId: 31337, pool: POOL2, precommitment: 11n, exitCommitment: EXIT });
    const r = run({ to: POOL, data: withdrawData({ recipient: SEND, data: note }) });
    expect(r.verdict).toBe('no_known_risk');
    expect(titles(r)).toContain('Private send to a note: what becomes public');
    const st = encodeShieldedSendStealth({ stealthAddress: STRANGER, ephemeralPubKey: G, viewTag: 3 });
    const d = decodeCalldata(POOL, withdrawData({ recipient: SEND, data: st }), 0n, 0, { privacy: KNOWN });
    expect(flattenCalls(d)[1]).toMatchObject({ recipient: STRANGER, privacy: { action: { payload: { format: 'send_stealth', viewTag: 3 } } } });
    expect(run({ to: POOL, data: withdrawData({ recipient: SEND, data: st }) }).verdict).toBe('no_known_risk');
  });

  it('send tampering: stray fields, bad key, bad mode, unknown target pool, zero exit', () => {
    const raw = (o: Partial<{ mode: number; pool: `0x${string}`; precommitment: bigint; stealthAddress: `0x${string}`; ephemeralPubKey: Hex; viewTag: number; exitCommitment: Hex; maxFeeBps: number }>) =>
      encodeAbiParameters(SHIELDED_SEND_ACTION_PARAMS, [{ mode: 1, pool: POOL2, precommitment: 11n, stealthAddress: ZERO, ephemeralPubKey: '0x', viewTag: 0, exitCommitment: EXIT, maxFeeBps: 10, ...o }]);
    const f = (data: Hex) => titles(run({ to: POOL, data: withdrawData({ recipient: SEND, data }) }));
    expect(f(raw({ stealthAddress: STRANGER }))).toContain('Send data mixes note and stealth fields');
    expect(f(raw({ mode: 2, pool: ZERO, precommitment: 0n, exitCommitment: ZERO32, stealthAddress: STRANGER, ephemeralPubKey: `0x04${'11'.repeat(32)}` }))).toContain('Announcement key is not a valid public key');
    expect(f(raw({ mode: 9 }))).toContain('Unknown send mode');
    expect(f(raw({ pool: STRANGER }))).toContain('Not a known OMEGA privacy pool');
    expect(f(raw({ exitCommitment: ZERO32 }))).toContain('No exit path for the new note');
    expect(f(raw({}))).toContain('Omega private send fee: at most 0.10%');
  });

  it('bridge (SDK encoder): final recipient is checked against the intent', () => {
    const data = encodeShieldedBridge({ l1Recipient: L1 });
    const d = decodeCalldata(ETH_POOL, withdrawData({ recipient: BRIDGE, data }), 0n, 0, { privacy: KNOWN });
    expect(d.children?.[0]).toMatchObject({ recipient: L1, privacy: { action: { payload: { format: 'bridge', l1Token: ZERO } } } });
    expect(run({ to: ETH_POOL, data: withdrawData({ recipient: BRIDGE, data }) }, ctx({ intent: { kind: 'other', recipient: L1 } })).verdict).toBe('no_known_risk');
    expect(run({ to: ETH_POOL, data: withdrawData({ recipient: BRIDGE, data }) }, ctx({ intent: { kind: 'other', recipient: STRANGER } })).verdict).toBe('high_risk');
    // Token pool without an L1 token: the adapter would revert.
    expect(titles(run({ to: POOL, data: withdrawData({ recipient: BRIDGE, data }) }))).toContain('Ethereum token missing');
    expect(run({ to: POOL, data: withdrawData({ recipient: BRIDGE, data }) }).findings.find((f) => f.category === 'privacy_disclosure' && f.title.startsWith('Bridge-out'))!.explanation).toMatch(/openly linked/);
  });

  it('batch intent join', () => {
    const d = decodeCalldata(POOL, withdrawData({ recipient: BATCH, data: intentData() }), 0n, 0, { privacy: KNOWN });
    expect(d.children?.[0]?.privacy?.action?.payload).toMatchObject({ format: 'batch_intent', epoch: 42n });
    expect(run({ to: POOL, data: withdrawData({ recipient: BATCH, data: intentData() }) }).verdict).toBe('no_known_risk');
    const f = (o: Parameters<typeof intentData>[0]) => run({ to: POOL, data: withdrawData({ recipient: BATCH, data: intentData(o) }) });
    expect(cats(f({ minAmountOut: 0n }))).toContain('zero_min_output');
    expect(titles(f({ exitCommitment: ZERO32 }))).toContain('No exit path for the new note');
    expect(titles(f({ refund: 7n }))).toContain('Output and refund precommitments are the same');
    expect(f({ outputPool: STRANGER }).verdict).toBe('high_risk');
  });

  it('payload in the wrong format for the adapter, or extra bytes, is not decoded', () => {
    const r = run({ to: POOL, data: withdrawData({ recipient: SWAP, data: encodeShieldedBridge({ l1Recipient: L1 }) }) });
    expect(titles(r)).toContain('Action data does not match the adapter');
    expect(decodeShieldedPayload(`${swapData()}00` as Hex).payload.format).toBe('undecoded');
    expect(decodeShieldedPayload(swapData())).toMatchObject({ matchedBy: 'shape', payload: { format: 'swap' } });
    expect(decodeShieldedPayload(intentData()).payload.format).toBe('batch_intent');
    const unknown = run({ to: POOL, data: withdrawData({ recipient: STRANGER, data: '0xdeadbeef' }) }, ctx({ privacy: undefined }));
    expect(titles(unknown)).toEqual(expect.arrayContaining(['Action data could not be decoded', 'Adapter not checked']));
  });
});

const RQ_PROOF = Array.from({ length: 24 }, (_, i) => BigInt(i + 1)) as unknown as readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];

describe('ragequit, exits, registry, batch settlement', () => {
  it('both ragequit overloads', () => {
    // classical: circuit revision 2 (RT2-P-07), ragequit(proof, [commitment, nullifierHash, value, label, context])
    const c = encodeFunctionData({ abi: PRIVACY_POOL_CALL_ABI, functionName: 'ragequit', args: [RQ_PROOF, [1n, 2n, 5n, 6n, 9n]] });
    const q = encodeFunctionData({ abi: PRIVACY_POOL_CALL_ABI, functionName: 'ragequit', args: [5n, 6n, 7n, 8n, '0x01', '0x02'] });
    expect(decodeCalldata(POOL, c, 0n, 0, { privacy: KNOWN }).privacy).toMatchObject({ poolKind: 'classical', ragequit: { value: 5n, label: 6n } });
    expect(decodeCalldata(STRANGER, q).privacy).toMatchObject({ poolKind: 'quantum_auth', recognizedBy: 'call_shape' });
    const r = run({ to: POOL, data: c });
    expect(r.verdict).toBe('review');
    const why = r.findings.find((f) => f.category === 'privacy_disclosure')!.explanation;
    expect(why).toMatch(/openly linked/);
    expect(why).toMatch(/proof instead of the note's secrets/);
    expect(why).not.toMatch(/publishes the note's nullifier and secret/);
  });

  it('exitRagequit / exitRagequitPQ at an adapter', () => {
    const e = encodeFunctionData({ abi: SHIELDED_EXIT_CALL_ABI, functionName: 'exitRagequit', args: [POOL, RQ_PROOF, [1n, 2n, 5n, 6n, 9n], EXIT] });
    const q = encodeFunctionData({ abi: SHIELDED_EXIT_CALL_ABI, functionName: 'exitRagequitPQ', args: [POOL, 5n, 6n, 7n, 8n, '0x01', '0x02', EXIT] });
    expect(decodeCalldata(SEND, e, 0n, 0, { privacy: KNOWN })).toMatchObject({ kind: 'shielded_exit', privacy: { pool: POOL, poolListed: true, recognizedBy: 'known_address', poolKind: 'classical', ragequit: { value: 5n, label: 6n, salt: EXIT } } });
    expect(decodeCalldata(BATCH, q, 0n, 0, { privacy: KNOWN })).toMatchObject({ kind: 'shielded_exit', privacy: { poolKind: 'quantum_auth' } });
    expect(run({ to: SEND, data: e }).verdict).toBe('review');
    expect(titles(run({ to: STRANGER, data: e }))).toContain('Not a known OMEGA adapter');
    expect(titles(run({ to: SEND, data: encodeFunctionData({ abi: SHIELDED_EXIT_CALL_ABI, functionName: 'exitRagequit', args: [STRANGER, RQ_PROOF, [1n, 2n, 5n, 6n, 9n], EXIT] }) }))).toContain('Not a known OMEGA privacy pool');
  });

  it('registry createPool / createQuantumAuthPool / markFull', () => {
    const cfg = { asset: TOKEN, vettingFeeBps: 50, feeSink: USER, aspPostman: RELAYER, minDeposit: 10n };
    const cp = encodeFunctionData({ abi: PRIVACY_REGISTRY_CALL_ABI, functionName: 'createPool', args: [cfg] });
    const cq = encodeFunctionData({ abi: PRIVACY_REGISTRY_CALL_ABI, functionName: 'createQuantumAuthPool', args: [cfg] });
    const mf = encodeFunctionData({ abi: PRIVACY_REGISTRY_CALL_ABI, functionName: 'markFull', args: [POOL] });
    expect(decodeCalldata(REGISTRY, cp, 0n, 0, { privacy: KNOWN }).privacy).toMatchObject({ poolKind: 'classical', poolConfig: { vettingFeeBps: 50 } });
    expect(titles(run({ to: REGISTRY, data: cq }))).toContain('Creates a new QuantumAuth privacy pool');
    expect(run({ to: REGISTRY, data: mf }).verdict).toBe('no_known_risk');
    expect(titles(run({ to: STRANGER, data: cp }))).toContain('Not the known OMEGA pool registry');
    expect(titles(run({ to: REGISTRY, data: encodeFunctionData({ abi: PRIVACY_REGISTRY_CALL_ABI, functionName: 'createPool', args: [{ ...cfg, vettingFeeBps: 2000 }] }) }))).toContain('High deposit fee');
    // markFull(address) is generic: only decoded at the known registry.
    expect(decodeCalldata(STRANGER, mf).kind).toBe('unknown');
  });

  it('batch execute / refundExpired / retry only at the known batch contract', () => {
    const id = `0x${'cd'.repeat(32)}` as Hex;
    const ex = encodeFunctionData({ abi: SHIELDED_BATCH_CALL_ABI, functionName: 'execute', args: [id, [true, false]] });
    const rf = encodeFunctionData({ abi: SHIELDED_BATCH_CALL_ABI, functionName: 'refundExpired', args: [id] });
    const rt = encodeFunctionData({ abi: SHIELDED_BATCH_CALL_ABI, functionName: 'retry', args: [id, 1n] });
    for (const d of [ex, rf, rt]) {
      expect(decodeCalldata(BATCH, d, 0n, 0, { privacy: KNOWN }).kind).toBe('shielded_batch');
      expect(decodeCalldata(STRANGER, d).kind).toBe('unknown');
      expect(run({ to: BATCH, data: d }).verdict).toBe('no_known_risk');
    }
    expect(run({ to: BATCH, data: ex }).findings.find((f) => f.category === 'privacy_disclosure')!.explanation).toMatch(/1 of 2 intents are excluded/);
    expect(titles(run({ to: BATCH, data: encodeFunctionData({ abi: SHIELDED_BATCH_CALL_ABI, functionName: 'execute', args: [id, [false]] }) }))).toContain('No intent included');
  });

  it('batch claimOwed (red team 2 RT2-P-01): decoded only at the batch contract, flagged as a public claim', () => {
    const id = `0x${'cd'.repeat(32)}` as Hex;
    const co = encodeFunctionData({ abi: SHIELDED_BATCH_CALL_ABI, functionName: 'claimOwed', args: [id, 2n, `0x${'11'.repeat(32)}` as Hex] });
    const d = decodeCalldata(BATCH, co, 0n, 0, { privacy: KNOWN });
    expect(d.kind).toBe('shielded_batch');
    expect(d.privacy?.batch).toMatchObject({ id, index: 2n, claim: true });
    expect(decodeCalldata(STRANGER, co).kind).toBe('unknown');
    expect(titles(run({ to: BATCH, data: co }))).toContain('Batch claim: takes an owed amount in public');
  });

  it('existing decoders keep their meaning (withdraw(uint256), approve at a pool)', () => {
    const weth = encodeFunctionData({ abi: [{ type: 'function', name: 'withdraw', inputs: [{ type: 'uint256', name: 'x' }], outputs: [], stateMutability: 'nonpayable' }], functionName: 'withdraw', args: [1n] });
    expect(decodeCalldata(POOL, weth, 0n, 0, { privacy: KNOWN }).kind).toBe('unknown');
    const approve = encodeFunctionData({ abi: [{ type: 'function', name: 'approve', inputs: [{ type: 'address', name: 's' }, { type: 'uint256', name: 'a' }], outputs: [{ type: 'bool', name: '' }], stateMutability: 'nonpayable' }], functionName: 'approve', args: [POOL, 5n] });
    expect(decodeCalldata(TOKEN, approve, 0n, 0, { privacy: KNOWN }).kind).toBe('erc20_approve');
  });
});

describe('wording', () => {
  it('no finding claims more than the pool gives', () => {
    expect(all.length).toBeGreaterThan(40);
    const text = all.flatMap((r) => r.findings.map((f) => `${f.title} ${f.explanation}`)).join('\n');
    expect(text).not.toMatch(/anonymous|untraceable|invisible|quantum-proof/i);
  });
});
