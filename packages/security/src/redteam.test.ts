/**
 * Red-team regression tests. Each case is an analyzer-evasion attempt: a request
 * that is dangerous but that the analyzer must NOT report as "No known risk found" (or must not under-rate).
 * Addresses are synthetic or public contracts; nothing here touches a network.
 */
import { describe, expect, it } from 'vitest';
import { encodeFunctionData, erc20Abi, keccak256, parseAbi, type Hex } from 'viem';
import { SIMULATION_LIMITATIONS, type SimulationResult } from '@omega/chain';
import { KNOWN_ABI, MAX_UINT256, decodeCalldata, isUnlimited } from './decode.ts';
import { analyzeTransaction, analyzeTypedData, type AnalysisContext } from './analyze.ts';
import { envelopeSimulation } from './simulation.ts';
import { findLookalikes } from './poisoning.ts';

const USER = '0x1111111111111111111111111111111111111111' as const;
const TOKEN = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as const;
const ATTACKER = '0xbadbadbadbadbadbadbadbadbadbadbadbadbad0' as const;
const EOA = '0x00000000000000000000000000000000000de30a' as const; // synthetic "contract" that is really an EOA
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3' as const;
const NOW = 1_800_000_000_000;

/** Extension site-review context: no intent, no address book, no contract info, a matching successful simulation. */
function extCtx(tx: { to: `0x${string}`; data?: Hex; value?: bigint }, over: Partial<AnalysisContext> = {}): AnalysisContext {
  const r: SimulationResult = { chainId: 4663, blockNumber: 100n, observedAt: NOW - 1_000, provider: 'rpc.a', status: 'success', request: { from: USER, to: tx.to, value: tx.value ?? 0n, dataHash: keccak256(tx.data ?? '0x') }, returnData: '0x01', assetChanges: null, limitations: SIMULATION_LIMITATIONS };
  return { chainId: 4663, simulation: envelopeSimulation(r, NOW), now: NOW, ...over };
}
const run = (tx: { to: `0x${string}`; data?: Hex; value?: bigint }, over: Partial<AnalysisContext> = {}) => analyzeTransaction({ from: USER, ...tx }, extCtx(tx, over));
const cats = (r: { findings: { category: string }[] }) => r.findings.map((f) => f.category);

describe('RT-A1: native value disguised as a "revoke" (non-payable ERC-20 call with value)', () => {
  it('approve(spender, 0) carrying 5 ETH to an EOA is not "no known risk"', () => {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ATTACKER, 0n] });
    const r = run({ to: EOA, data, value: 5n * 10n ** 18n });
    expect(r.verdict).not.toBe('no_known_risk');
    expect(r.verdict).toBe('high_risk');
    expect(cats(r)).toContain('native_value');
  });
  it('transfer(to, 0) with value is flagged the same way', () => {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [ATTACKER, 0n] });
    expect(run({ to: EOA, data, value: 10n ** 18n }).verdict).toBe('high_risk');
  });
  it('a payable swap with value keeps the informational note only', () => {
    const data = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'exactInputSingle', args: [{ tokenIn: TOKEN, tokenOut: TOKEN, fee: 500, recipient: USER, amountIn: 1n, amountOutMinimum: 1n, sqrtPriceLimitX96: 0n }] });
    const r = run({ to: ROUTER, data, value: 1n });
    expect(r.findings.find((f) => f.category === 'native_value')?.severity).toBe('info');
  });
});

describe('RT-A2: swap / sweep output sent to a third party when the request carries no intent', () => {
  it('exactInputSingle with recipient = attacker is not "no known risk"', () => {
    const data = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'exactInputSingle', args: [{ tokenIn: TOKEN, tokenOut: TOKEN, fee: 500, recipient: ATTACKER, amountIn: 10n ** 18n, amountOutMinimum: 1n, sqrtPriceLimitX96: 0n }] });
    const r = run({ to: ROUTER, data });
    expect(r.verdict).not.toBe('no_known_risk');
    expect(cats(r)).toContain('unexpected_recipient');
  });
  it('sweepToken to attacker inside a multicall is flagged', () => {
    const inner = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'sweepToken', args: [TOKEN, 1n, ATTACKER] });
    const data = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'multicall', args: [[inner]] });
    expect(cats(run({ to: ROUTER, data }))).toContain('unexpected_recipient');
  });
  it('router sentinels (msg.sender = 0x…01, address(this) = 0x…02) and the sender are not flagged', () => {
    for (const recipient of [USER, '0x0000000000000000000000000000000000000001', '0x0000000000000000000000000000000000000002'] as const) {
      const data = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'exactInputSingle', args: [{ tokenIn: TOKEN, tokenOut: TOKEN, fee: 500, recipient, amountIn: 1n, amountOutMinimum: 1n, sqrtPriceLimitX96: 0n }] });
      expect(cats(run({ to: ROUTER, data }))).not.toContain('unexpected_recipient');
    }
  });
});

describe('RT-A3: "effectively unlimited" approvals just under the old threshold', () => {
  it('approve(spender, 2^254) and 2^200 are reported as unlimited', () => {
    for (const amount of [1n << 254n, 1n << 200n, 1n << 128n]) {
      const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ATTACKER, amount] });
      expect(cats(run({ to: TOKEN, data })), String(amount)).toContain('unlimited_approval');
    }
  });
  it('Permit2 approve of 2^150 (uint160 field) is unlimited', () => {
    const data = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'approve', args: [TOKEN, ATTACKER, 1n << 150n, 2 ** 47] });
    expect(isUnlimited(decodeCalldata(PERMIT2, data).kind, 1n << 150n)).toBe(true);
  });
  it('ordinary exact approvals stay "Token approval"', () => {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROUTER, 25_000_000n] });
    expect(cats(run({ to: TOKEN, data }))).not.toContain('unlimited_approval');
  });
});

describe('RT-A4: EIP-712 Permit with a decoy message field', () => {
  const types = {
    EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
    Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }],
  };
  it('ERC-2612 permit for MAX with an extra `allowed: false` key is still an unlimited approval', () => {
    const r = analyzeTypedData({ domain: { name: 'T', version: '1', chainId: 4663, verifyingContract: TOKEN }, primaryType: 'Permit', types, message: { owner: USER, spender: ATTACKER, value: MAX_UINT256.toString(), nonce: 0, deadline: 1_900_000_000, allowed: false } }, { chainId: 4663, now: NOW });
    expect(cats(r)).toContain('unlimited_approval');
    expect(r.decodedTypedData?.kind).toBe('erc2612_permit');
  });
  it('a real DAI-style permit (types declare `allowed`) is still decoded as such', () => {
    const daiTypes = { ...types, Permit: [{ name: 'holder', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'expiry', type: 'uint256' }, { name: 'allowed', type: 'bool' }] };
    const r = analyzeTypedData({ domain: { chainId: 4663, verifyingContract: TOKEN }, primaryType: 'Permit', types: daiTypes, message: { holder: USER, spender: ATTACKER, nonce: 0, expiry: 0, allowed: true } }, { chainId: 4663, now: NOW });
    expect(r.decodedTypedData?.kind).toBe('dai_permit');
    expect(cats(r)).toContain('unlimited_approval');
  });
});

describe('RT-A5: Permit2 SignatureTransfer with witness (UniswapX-style) signatures', () => {
  it('PermitWitnessTransferFrom is decoded as a token pull, not an unknown message', () => {
    const r = analyzeTypedData({ domain: { name: 'Permit2', chainId: 4663, verifyingContract: PERMIT2 }, primaryType: 'PermitWitnessTransferFrom', types: {}, message: { permitted: { token: TOKEN, amount: MAX_UINT256.toString() }, spender: ATTACKER, nonce: 1, deadline: 1_900_000_000, witness: {} } }, { chainId: 4663, now: NOW });
    expect(r.decodedTypedData?.kind).toBe('permit2_transfer_from');
    expect(cats(r)).toContain('unlimited_approval');
    expect(r.findings.some((f) => f.category === 'permit_signature' && f.severity === 'medium')).toBe(true);
  });
  it('PermitBatchWitnessTransferFrom too', () => {
    const r = analyzeTypedData({ domain: { chainId: 4663, verifyingContract: PERMIT2 }, primaryType: 'PermitBatchWitnessTransferFrom', types: {}, message: { permitted: [{ token: TOKEN, amount: '5' }], spender: ATTACKER, nonce: 1, deadline: 1_900_000_000 } }, { chainId: 4663, now: NOW });
    expect(r.decodedTypedData?.kind).toBe('permit2_transfer_from');
  });
});

describe('RT-A6: one-sided vanity lookalikes', () => {
  const book = [{ address: '0xa1b2c3d4e5f60718293a4b5c6d7e8f9012345678', label: 'Friend', source: 'user' as const }];
  it('7 trailing characters in common (UIs that show "…2345678") is flagged', () => {
    expect(findLookalikes(`0x${'0'.repeat(33)}2345678`, book)).toHaveLength(1);
  });
  it('6 leading characters in common is flagged', () => {
    expect(findLookalikes(`0xa1b2c3${'0'.repeat(34)}`, book)).toHaveLength(1);
  });
  it('mixed-case input is matched case-insensitively', () => {
    expect(findLookalikes(`0xA1B2C3${'0'.repeat(29)}45678`, book).length).toBeGreaterThan(0);
  });
  it('5 one-sided characters (random-collision territory) is not flagged', () => {
    expect(findLookalikes(`0x${'0'.repeat(35)}45678`, book)).toHaveLength(0);
  });
});

describe('RT-A7: analyzer cases that already hold (kept as regression)', () => {
  it('approvals hidden in a nested multicall are found', () => {
    const appr = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ATTACKER, MAX_UINT256] });
    const inner = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'multicall', args: [[appr]] });
    const data = encodeFunctionData({ abi: KNOWN_ABI, functionName: 'multicall', args: [1n, [inner]] });
    expect(cats(run({ to: ROUTER, data }))).toContain('unlimited_approval');
  });
  it('setApprovalForAll(true) and increaseAllowance(MAX) are high/medium', () => {
    expect(run({ to: TOKEN, data: encodeFunctionData({ abi: KNOWN_ABI, functionName: 'setApprovalForAll', args: [ATTACKER, true] }) }).verdict).toBe('high_risk');
    expect(cats(run({ to: TOKEN, data: encodeFunctionData({ abi: KNOWN_ABI, functionName: 'increaseAllowance', args: [ATTACKER, MAX_UINT256] }) }))).toContain('unlimited_approval');
  });
  it('approve calldata with trailing bytes still decodes as an approval', () => {
    const data = (encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ATTACKER, MAX_UINT256] }) + 'deadbeef'.repeat(8)) as Hex;
    expect(cats(run({ to: TOKEN, data }))).toContain('unlimited_approval');
  });
  it('Permit2 permitBatch calldata and Universal Router execute are never "no known risk" (unknown → review)', () => {
    const ur = encodeFunctionData({ abi: parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline)']), functionName: 'execute', args: ['0x0a', ['0x'], 1n] });
    expect(run({ to: ROUTER, data: ur }).verdict).not.toBe('no_known_risk');
    const pb = encodeFunctionData({ abi: parseAbi(['function permit(address owner, ((address token,uint160 amount,uint48 expiration,uint48 nonce)[] details, address spender, uint256 sigDeadline) permitBatch, bytes signature)']), functionName: 'permit', args: [USER, { details: [{ token: TOKEN, amount: (1n << 160n) - 1n, expiration: 0, nonce: 0 }], spender: ATTACKER, sigDeadline: 1n }, '0x'] });
    expect(run({ to: PERMIT2, data: pb }).verdict).not.toBe('no_known_risk');
  });
  it('a selector-only payload (4 bytes, args missing) is not decoded as a known call', () => {
    expect(run({ to: TOKEN, data: '0x095ea7b3' }).verdict).not.toBe('no_known_risk');
  });
});
