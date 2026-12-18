/**
 * Universal Router and Permit2 calldata decoding: real 4663 calldata (fixtures/ur-4663.json, EOAs replaced by synthetic
 * addresses), hostile variants, trailing bytes, nested plans and multicall around execute.
 */
import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, toFunctionSelector, type Hex } from 'viem';
import fixtures from './fixtures/ur-4663.json' with { type: 'json' };
import { analyzeTransaction, analyzeTypedData, counterparties, VERDICT_TEXT, type AnalysisContext } from './analyze.ts';
import { decodeCalldata, flattenCalls, KNOWN_ABI, MAX_UINT160 } from './decode.ts';
import { describePlan, UR_ABI, UR_ADDRESS_THIS, UR_MSG_SENDER } from './universalRouter.ts';

const UR = fixtures.router as `0x${string}`;
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3' as const;
const USER = '0x000000000000000000000000000000000000de30' as const; // synthetic (demo address)
const ATTACKER = '0x00000000000000000000000000000000000a77ac' as const; // synthetic
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as const; // public contract on 4663
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const; // public contract on 4663
const NOW = 1_797_200_000_000; // 2026-12-14, near the fixture blocks
const ctx = (extra: Partial<AnalysisContext> = {}): AnalysisContext => ({ chainId: 4663, now: NOW, ...extra });
const fx = (name: string) => fixtures.fixtures.find((f) => f.name === name)!;
const run = (data: Hex, extra: Partial<AnalysisContext> = {}, value = 0n, to: `0x${string}` = UR) => analyzeTransaction({ from: USER, to, data, value }, ctx(extra));
const cats = (r: { findings: { category: string; severity: string }[] }) => r.findings.map((f) => `${f.category}/${f.severity}`);

// ---- encoders for synthetic plans (layouts from Dispatcher.sol)
const E = {
  swap: (recipient: string, amountIn: bigint, minOut: bigint, path: Hex, payerIsUser = true) => encodeAbiParameters(parseAbiParameters('address, uint256, uint256, bytes, bool'), [recipient as Hex, amountIn, minOut, path, payerIsUser]),
  v2: (recipient: string, amountIn: bigint, minOut: bigint, path: string[], payerIsUser = true) => encodeAbiParameters(parseAbiParameters('address, uint256, uint256, address[], bool'), [recipient as Hex, amountIn, minOut, path as Hex[], payerIsUser]),
  tra: (token: string, recipient: string, amount: bigint) => encodeAbiParameters(parseAbiParameters('address, address, uint256'), [token as Hex, recipient as Hex, amount]),
  ra: (recipient: string, amount: bigint) => encodeAbiParameters(parseAbiParameters('address, uint256'), [recipient as Hex, amount]),
  permit: (token: string, amount: bigint, expiration: number, spender: string, sigDeadline: bigint) =>
    encodeAbiParameters(parseAbiParameters('((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline), bytes'), [{ details: { token: token as Hex, amount, expiration, nonce: 0 }, spender: spender as Hex, sigDeadline }, `0x${'11'.repeat(65)}`]),
  permitBatch: (items: [string, bigint, number][], spender: string, sigDeadline: bigint) =>
    encodeAbiParameters(parseAbiParameters('((address token, uint160 amount, uint48 expiration, uint48 nonce)[] details, address spender, uint256 sigDeadline), bytes'), [{ details: items.map(([token, amount, expiration]) => ({ token: token as Hex, amount, expiration, nonce: 0 })), spender: spender as Hex, sigDeadline }, `0x${'22'.repeat(65)}`]),
  transferBatch: (items: [string, string, bigint, string][]) => encodeAbiParameters(parseAbiParameters('(address from, address to, uint160 amount, address token)[]'), [items.map(([from, to, amount, token]) => ({ from: from as Hex, to: to as Hex, amount, token: token as Hex }))]),
  plan: (commands: number[], inputs: Hex[]) => encodeAbiParameters(parseAbiParameters('bytes, bytes[]'), [`0x${commands.map((c) => c.toString(16).padStart(2, '0')).join('')}`, inputs]),
  v4: (actions: number[], params: Hex[]) => encodeAbiParameters(parseAbiParameters('bytes, bytes[]'), [`0x${actions.map((c) => c.toString(16).padStart(2, '0')).join('')}`, params]),
};
const v3path = (a: string, b: string) => `0x${a.slice(2)}0001f4${b.slice(2)}` as Hex;
const exec = (commands: number[], inputs: Hex[], deadline: bigint | null = BigInt(NOW / 1000 + 600)) =>
  deadline === null
    ? encodeFunctionData({ abi: UR_ABI, functionName: 'execute', args: [`0x${commands.map((c) => c.toString(16).padStart(2, '0')).join('')}`, inputs] })
    : encodeFunctionData({ abi: UR_ABI, functionName: 'execute', args: [`0x${commands.map((c) => c.toString(16).padStart(2, '0')).join('')}`, inputs, deadline] });

describe('selectors and command ids (from the Uniswap sources cited in universalRouter.ts)', () => {
  it('execute and Permit2 selectors match the canonical signatures', () => {
    expect(toFunctionSelector('execute(bytes,bytes[],uint256)')).toBe('0x3593564c');
    expect(toFunctionSelector('execute(bytes,bytes[])')).toBe('0x24856bc3');
    expect(toFunctionSelector('permit(address,((address,uint160,uint48,uint48),address,uint256),bytes)')).toBe('0x2b67b570');
    expect(toFunctionSelector('permit(address,((address,uint160,uint48,uint48)[],address,uint256),bytes)')).toBe('0x2a2d80d1');
    expect(toFunctionSelector('transferFrom(address,address,uint160,address)')).toBe('0x36c78516');
    expect(toFunctionSelector('transferFrom((address,address,uint160,address)[])')).toBe('0x0d58b1db');
    expect(toFunctionSelector('approve(address,address,uint160,uint48)')).toBe('0x87517c45');
    expect(toFunctionSelector('lockdown((address,address)[])')).toBe('0xcc53287f');
  });
  it('every fixture is execute(bytes,bytes[],uint256) on the 4663 router', () => {
    for (const f of fixtures.fixtures) {
      expect(f.input.slice(0, 10)).toBe('0x3593564c');
      expect(f.to).toBe(UR);
      expect(f.input).not.toMatch(/958e7275769da357975b042c0f5488ba514e8613|51eb3c5ac90b64cbec804c43c3dd6e6915630596/); // EOAs replaced
    }
  });
});

describe('real 4663 calldata', () => {
  it('V3_SWAP_EXACT_IN to MSG_SENDER: decoded, recipient is the caller, no output-to-other finding', () => {
    const f = fx('v3_exact_in');
    const n = decodeCalldata(UR, f.input as Hex);
    expect(n.kind).toBe('router_execute');
    expect(describePlan(n)).toBe('V3_SWAP_EXACT_IN');
    const s = n.children![0]!;
    expect(s).toMatchObject({ kind: 'swap', recipient: UR_MSG_SENDER, token: '0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea', tokenOut: USDG, payerIsUser: true });
    expect(s.amountMin).toBeGreaterThan(0n);
    const r = run(f.input as Hex);
    expect(r.verdictText).toBe(VERDICT_TEXT.no_known_risk);
    expect(r.caveat).not.toBeNull();
    expect(counterparties(n, USER).find((p) => p.sentinel === 'MSG_SENDER')?.address).toBe(USER);
  });

  it('V3_SWAP_EXACT_OUT: exact-out path is output-first, amounts map to amountOut / amountInMax', () => {
    const n = decodeCalldata(UR, fx('v3_exact_out').input as Hex);
    const s = n.children![0]!;
    expect(s.command?.name).toBe('V3_SWAP_EXACT_OUT');
    expect(s.token).toBe(USDG); // pays USDG
    expect(s.tokenOut).toBe('0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3');
    expect(s.amountMin).toBe(1_101_200_000_000_000_000n); // exact amount out
    expect(s.amount).toBe(300_285_427n); // max in
  });

  it('PERMIT2_TRANSFER_FROM → V3 → UNWRAP_WETH: the Permit2 pull is itemized, payout goes to the caller', () => {
    const n = decodeCalldata(UR, fx('permit2_transfer_from_v3_unwrap').input as Hex);
    expect(describePlan(n)).toBe('PERMIT2_TRANSFER_FROM → V3_SWAP_EXACT_IN → UNWRAP_WETH');
    expect(n.children![0]).toMatchObject({ kind: 'permit2_transfer_from', from: UR_MSG_SENDER, recipient: UR_ADDRESS_THIS, amount: 1_905_204_856_778_524_215n });
    expect(n.children![2]).toMatchObject({ kind: 'router_misc', recipient: UR_MSG_SENDER });
    const r = run(fx('permit2_transfer_from_v3_unwrap').input as Hex);
    expect(cats(r)).toContain('token_movement/low');
    expect(cats(r)).not.toContain('unexpected_recipient/medium');
  });

  it('WRAP_ETH → V2_SWAP_EXACT_IN → TRANSFER: a native-currency TRANSFER to a third party is flagged as a payout to another address', () => {
    const f = fx('wrap_v2_transfer_fee');
    const n = decodeCalldata(UR, f.input as Hex, BigInt(f.value));
    expect(describePlan(n)).toBe('WRAP_ETH → V2_SWAP_EXACT_IN → TRANSFER');
    expect(n.children![1]).toMatchObject({ kind: 'swap', recipient: USER, token: WETH });
    expect(n.children![2]).toMatchObject({ kind: 'router_payout', token: '0x0000000000000000000000000000000000000000', recipient: '0x000000000000000000000000000000000000fee5', amount: 30_000_000_000_000n });
    const r = run(f.input as Hex, {}, BigInt(f.value));
    const payout = r.findings.find((x) => x.title === 'Pays tokens to another address');
    expect(payout?.severity).toBe('medium');
    expect(payout?.evidence.command).toContain('TRANSFER');
  });

  it('WRAP_ETH → V3 → V4_SWAP → SWEEP: V4 actions and TAKE recipient decoded, zero minimum flagged', () => {
    const f = fx('wrap_v3_v4_sweep');
    const n = decodeCalldata(UR, f.input as Hex, BigInt(f.value));
    expect(describePlan(n)).toBe('WRAP_ETH → V3_SWAP_EXACT_IN → V4_SWAP → SWEEP');
    const v4 = n.children![2]!;
    expect(v4.kind).toBe('swap_v4');
    expect(v4.actions).toContain('TAKE');
    expect(v4.children!.find((c) => c.functionName === 'V4_SWAP.TAKE')?.recipient).toBe(UR_MSG_SENDER);
    const r = run(f.input as Hex, {}, BigInt(f.value));
    expect(cats(r)).toEqual(expect.arrayContaining(['zero_min_output/medium', 'unknown_call/low']));
    expect(r.verdict).toBe('review');
  });

  it('V4 → V3 → UNWRAP → SWEEP, all payouts to the caller: no output-to-other findings', () => {
    const r = run(fx('v4_v3_unwrap_sweep').input as Hex);
    expect(r.findings.filter((x) => x.category === 'unexpected_recipient')).toEqual([]);
    expect(flattenCalls(r.decoded!).some((c) => c.functionName === 'V4_SWAP.SETTLE_ALL')).toBe(true);
  });

  it('real trailing attribution tag after the encoding is reported as info, not as malformed', () => {
    const n = decodeCalldata(UR, fx('v3_v4_trailing_tag').input as Hex);
    expect(n.trailingBytes).toBe(22);
    expect(n.nonCanonical).toBeUndefined();
    const r = run(fx('v3_v4_trailing_tag').input as Hex);
    expect(r.findings.find((x) => x.title === 'Extra bytes after the call data')?.severity).toBe('info');
  });

  it('PERMIT2_PERMIT → V3: the embedded Permit2 approval is itemized with its spender, amount and expiration', () => {
    const n = decodeCalldata(UR, fx('permit2_permit_v3').input as Hex);
    expect(describePlan(n)).toBe('PERMIT2_PERMIT → V3_SWAP_EXACT_IN');
    expect(n.children![0]).toMatchObject({ kind: 'permit2_permit', spender: UR, token: WETH, amount: 272_116_094_613_341_575n, expiration: 1_797_256_127n });
    const r = run(fx('permit2_permit_v3').input as Hex);
    expect(cats(r)).toEqual(expect.arrayContaining(['approval/low', 'permit_signature/low']));
    expect(cats(r)).not.toContain('unlimited_approval/medium');
    expect(r.verdict).toBe('review');
  });
});

describe('hostile Universal Router plans', () => {
  it('unknown, reserved and version-dependent command bytes are "Review before signing", never "No known risk"', () => {
    for (const b of [0x0f, 0x15, 0x22, 0x3f, 0x40, 0x41, 0x8f]) {
      const r = run(exec([b], ['0x']));
      expect(r.verdict, `command 0x${b.toString(16)}`).not.toBe('no_known_risk');
      expect(r.findings.some((f) => f.title === 'Unrecognized router command')).toBe(true);
    }
    // 0x40 masked by released routers (0x3f) is V3_SWAP_EXACT_IN; we refuse to guess.
    expect(decodeCalldata(UR, exec([0x40], [E.swap(ATTACKER, 1n, 1n, v3path(WETH, USDG))])).children![0]!.kind).toBe('unknown');
  });

  it('commands / inputs length mismatch is malformed', () => {
    const r = run(exec([0x00, 0x04], [E.swap(UR_MSG_SENDER, 1n, 1n, v3path(WETH, USDG))]));
    expect(r.findings.find((f) => f.title === 'Router plan is malformed')?.severity).toBe('medium');
  });

  it('a short input (router would read neighbouring calldata) is malformed', () => {
    const short = E.ra(ATTACKER, 5n); // TRANSFER needs 3 words
    const r = run(exec([0x05], [short]));
    expect(cats(r)).toContain('malformed_calldata/medium');
  });

  it('dirty high bytes in a recipient word are refused (low 20 bytes would read as MSG_SENDER)', () => {
    const clean = E.tra(USDG, UR_MSG_SENDER, 0n);
    const dirty = `0x${clean.slice(2, 66)}${'ff'.repeat(12)}${clean.slice(90)}` as Hex;
    const n = decodeCalldata(UR, exec([0x04], [dirty]));
    expect(n.children![0]!.malformed).toBe(true);
    expect(run(exec([0x04], [dirty])).verdict).toBe('review');
  });

  it('a non-boolean payerIsUser word is malformed', () => {
    const s = E.swap(UR_MSG_SENDER, 1n, 1n, v3path(WETH, USDG));
    const bad = `${s.slice(0, 2 + 4 * 64)}${'0'.repeat(63)}2${s.slice(2 + 5 * 64)}` as Hex;
    expect(decodeCalldata(UR, exec([0x00], [bad])).children![0]!.malformed).toBe(true);
  });

  it('SWEEP, UNWRAP_WETH, WRAP_ETH and V2 swap output to another address are flagged', () => {
    const plan = exec([0x08, 0x0c, 0x04, 0x0b], [E.v2(ATTACKER, 10n, 1n, [WETH, USDG]), E.ra(ATTACKER, 1n), E.tra(USDG, ATTACKER, 0n), E.ra(ATTACKER, 1n)]);
    const r = run(plan);
    const flagged = r.findings.filter((f) => f.category === 'unexpected_recipient').map((f) => f.evidence.command);
    expect(flagged).toEqual(expect.arrayContaining([expect.stringContaining('V2_SWAP_EXACT_IN'), expect.stringContaining('UNWRAP_WETH'), expect.stringContaining('SWEEP'), expect.stringContaining('WRAP_ETH')]));
  });

  it('PAY_PORTION to another address reports the exact share', () => {
    const r = run(exec([0x06], [E.tra(USDG, ATTACKER, 25n)]));
    expect(r.findings.find((f) => f.title === 'Pays tokens to another address')?.explanation).toContain('0.25 %');
  });

  it('PERMIT2_PERMIT with max uint160 and a 5-year expiration: unlimited and long-lived, like the EIP-712 path', () => {
    const exp = Math.floor(NOW / 1000) + 5 * 365 * 86400;
    const r = run(exec([0x0a], [E.permit(USDG, MAX_UINT160, exp, ATTACKER, BigInt(NOW / 1000 + 600))]));
    expect(cats(r)).toEqual(expect.arrayContaining(['unlimited_approval/medium', 'expired_or_long_permit/low']));
    expect(r.findings.find((f) => f.category === 'unlimited_approval')?.evidence.spender).toBe(ATTACKER);
    const typed = analyzeTypedData({ domain: { name: 'Permit2', chainId: 4663, verifyingContract: PERMIT2 }, primaryType: 'PermitSingle', types: {}, message: { details: { token: USDG, amount: MAX_UINT160.toString(), expiration: exp, nonce: 0 }, spender: ATTACKER, sigDeadline: NOW / 1000 + 600 } }, ctx());
    const pick = (x: typeof r) => x.findings.filter((f) => f.category === 'unlimited_approval' || f.category === 'expired_or_long_permit').map((f) => `${f.category}/${f.severity}/${f.title}`).sort();
    expect(pick(r)).toEqual(pick(typed));
  });

  it('PERMIT2_PERMIT_BATCH itemizes every token; PERMIT2_TRANSFER_FROM_BATCH every pull', () => {
    const r = run(exec([0x03, 0x0d], [E.permitBatch([[USDG, MAX_UINT160, 0], [WETH, 5n, 0]], ATTACKER, BigInt(NOW / 1000 + 600)), E.transferBatch([[USER, ATTACKER, 5n, WETH], [USER, UR_ADDRESS_THIS, 7n, USDG]])]));
    const kids = flattenCalls(r.decoded!);
    expect(kids.filter((k) => k.kind === 'permit2_permit').map((k) => k.token)).toEqual([USDG, WETH]);
    expect(kids.filter((k) => k.kind === 'permit2_transfer_from').map((k) => k.recipient)).toEqual([ATTACKER, UR_ADDRESS_THIS]);
    expect(cats(r)).toEqual(expect.arrayContaining(['unlimited_approval/medium', 'approval/low', 'token_movement/low']));
    expect(r.findings.filter((f) => f.category === 'permit_signature')).toHaveLength(1);
  });

  it('allow-revert steps are listed; an allow-revert BALANCE_CHECK_ERC20 is medium', () => {
    const r = run(exec([0x8a, 0x00, 0x8e], [E.permit(USDG, 5n, NOW / 1000 + 3600, UR, BigInt(NOW / 1000 + 600)), E.swap(UR_MSG_SENDER, 5n, 1n, v3path(USDG, WETH)), E.tra(USER, WETH, 10n)]));
    expect(r.findings.find((f) => f.category === 'allow_revert' && f.severity === 'info')?.explanation).toMatch(/#0 PERMIT2_PERMIT, #2 BALANCE_CHECK_ERC20/);
    expect(r.findings.find((f) => f.title === 'A balance check is allowed to fail')?.severity).toBe('medium');
  });

  it('EXECUTE_SUB_PLAN: a sweep to an attacker hidden in a nested plan is found', () => {
    const inner = E.plan([0x04], [E.tra(USDG, ATTACKER, 0n)]);
    const r = run(exec([0x00, 0x21], [E.swap(UR_ADDRESS_THIS, 5n, 1n, v3path(WETH, USDG)), E.plan([0x21], [inner])]));
    const sweep = flattenCalls(r.decoded!).find((c) => c.command?.name === 'SWEEP');
    expect(sweep?.recipient).toBe(ATTACKER);
    expect(sweep?.depth).toBeGreaterThan(2);
    expect(r.findings.some((f) => f.category === 'unexpected_recipient' && f.evidence.recipient === ATTACKER)).toBe(true);
  });

  it('sub-plans nested past the depth limit stop with a finding', () => {
    let p = E.plan([0x04], [E.tra(USDG, ATTACKER, 0n)]);
    for (let i = 0; i < 6; i++) p = E.plan([0x21], [p]);
    const r = run(exec([0x21], [p]));
    expect(cats(r)).toContain('nesting_limit/medium');
  });

  it('multicall([execute(...)]) is decoded through to the router commands', () => {
    const mc = encodeFunctionData({ abi: parseAbi(['function multicall(bytes[] data)']), args: [[exec([0x04], [E.tra(USDG, ATTACKER, 0n)])]] });
    const r = run(mc);
    expect(r.decoded?.kind).toBe('multicall');
    expect(flattenCalls(r.decoded!).find((c) => c.command?.name === 'SWEEP')?.recipient).toBe(ATTACKER);
    expect(cats(r)).toContain('unexpected_recipient/medium');
  });

  it('V4_SWAP: action/param mismatch is malformed, TAKE to an attacker is flagged, unsupported actions are not standard', () => {
    expect(cats(run(exec([0x10], [E.v4([0x06, 0x0c], ['0x'])])))).toContain('malformed_calldata/medium');
    const take = encodeAbiParameters(parseAbiParameters('address, address, uint256'), [USDG, ATTACKER, 0n]);
    const r = run(exec([0x10], [E.v4([0x0e], [take])]));
    expect(r.findings.some((f) => f.category === 'unexpected_recipient' && f.evidence.recipient === ATTACKER)).toBe(true);
    const r2 = run(exec([0x10], [E.v4([0x02], ['0x'])]));
    expect(r2.findings.find((f) => f.title === 'V4 swap step is not standard')?.severity).toBe('medium');
  });

  it('V3_POSITION_MANAGER_PERMIT surfaces the position NFT approval; other position calls are not itemized', () => {
    const nfpmPermit = encodeFunctionData({ abi: parseAbi(['function permit(address spender, uint256 tokenId, uint256 deadline, uint8 v, bytes32 r, bytes32 s)']), args: [ATTACKER, 7n, 1n, 27, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`] });
    const r = run(exec([0x11, 0x12], [nfpmPermit, '0x0c49ccbe']));
    expect(r.findings.find((f) => f.title === 'Approves an NFT by signature')?.evidence.spender).toBe(ATTACKER);
    expect(r.findings.some((f) => f.title === 'Liquidity position call not itemized')).toBe(true);
  });

  it('execute without deadline decodes; an expired deadline is reported', () => {
    const n = decodeCalldata(UR, exec([0x00], [E.swap(UR_MSG_SENDER, 1n, 1n, v3path(WETH, USDG))], null));
    expect(n.kind).toBe('router_execute');
    expect(n.deadline).toBeUndefined();
    const r = run(exec([0x00], [E.swap(UR_MSG_SENDER, 1n, 1n, v3path(WETH, USDG))], 1n));
    expect(r.findings.some((f) => f.title === 'Deadline already passed')).toBe(true);
  });

  it('odd offsets (not a standard encoding) are low, trailing bytes after a standard encoding are info', () => {
    const base = exec([0x00], [E.swap(UR_MSG_SENDER, 1n, 1n, v3path(WETH, USDG))]);
    expect(decodeCalldata(UR, `${base}deadbeef` as Hex).trailingBytes).toBe(4);
    // Move the `commands` bytes to the end by rewriting its offset, then append a copy there.
    const body = base.slice(10);
    const cmdOff = parseInt(body.slice(0, 64), 16) * 2;
    const cmdBlob = body.slice(cmdOff, cmdOff + 128);
    const moved = `0x3593564c${(body.length / 2).toString(16).padStart(64, '0')}${body.slice(64)}${cmdBlob}` as Hex;
    const n = decodeCalldata(UR, moved);
    expect(n.children?.[0]?.command?.name).toBe('V3_SWAP_EXACT_IN');
    expect(n.nonCanonical).toBe(true);
    expect(cats(run(moved))).toContain('malformed_calldata/low');
  });

  it('truncated execute calldata is not decodable and never "No known risk"', () => {
    const f = fx('v3_exact_in').input;
    const r = run(f.slice(0, f.length - 64) as Hex);
    expect(r.verdict).not.toBe('no_known_risk');
  });
});

describe('Permit2 calldata', () => {
  const p2 = (fn: string, args: unknown[]) => encodeFunctionData({ abi: KNOWN_ABI, functionName: fn as never, args: args as never });
  const permitSingleAbi = parseAbi(['function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) permitSingle, bytes signature)']);
  const permitBatchAbi = parseAbi(['function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce)[] details, address spender, uint256 sigDeadline) permitBatch, bytes signature)']);
  const transferAbi = parseAbi(['function transferFrom(address from, address to, uint160 amount, address token)', 'function transferFrom((address from, address to, uint160 amount, address token)[] transferDetails)']);
  const far = Math.floor(NOW / 1000) + 3 * 365 * 86400;

  it('permit(PermitBatch) itemizes each approval with unlimited and long-expiration findings', () => {
    const data = encodeFunctionData({ abi: permitBatchAbi, args: [USER, { details: [{ token: USDG, amount: MAX_UINT160, expiration: far, nonce: 0 }, { token: WETH, amount: 10n, expiration: Math.floor(NOW / 1000) + 3600, nonce: 0 }], spender: ATTACKER, sigDeadline: BigInt(NOW / 1000 + 600) }, '0x1234'] });
    expect(data.slice(0, 10)).toBe('0x2a2d80d1');
    const r = run(data, {}, 0n, PERMIT2);
    expect(r.decoded?.kind).toBe('permit2_permit_batch');
    expect(r.decoded?.children?.map((c) => [c.token, c.spender])).toEqual([[USDG, ATTACKER], [WETH, ATTACKER]]);
    expect(cats(r)).toEqual(expect.arrayContaining(['unlimited_approval/medium', 'approval/low', 'expired_or_long_permit/low']));
    expect(r.findings.filter((f) => f.category === 'expired_or_long_permit')).toHaveLength(1);
  });

  it('permit(PermitSingle) keeps working and reports an expired signature deadline', () => {
    const data = encodeFunctionData({ abi: permitSingleAbi, args: [USER, { details: { token: USDG, amount: 5n, expiration: 0, nonce: 0 }, spender: ATTACKER, sigDeadline: 1n }, '0x'] });
    const r = run(data, {}, 0n, PERMIT2);
    expect(r.decoded).toMatchObject({ kind: 'permit2_permit', spender: ATTACKER, amount: 5n, deadline: 1n });
    expect(r.findings.some((f) => f.title === 'Signature deadline already passed')).toBe(true);
  });

  it('transferFrom(from,to,uint160,token) and transferFrom(details[]) itemize the movement', () => {
    const one = encodeFunctionData({ abi: transferAbi, functionName: 'transferFrom', args: [USER, ATTACKER, 9n, USDG] });
    expect(decodeCalldata(PERMIT2, one)).toMatchObject({ kind: 'permit2_transfer_from', from: USER, recipient: ATTACKER, amount: 9n, token: USDG });
    const batch = encodeFunctionData({ abi: transferAbi, functionName: 'transferFrom', args: [[{ from: USER, to: ATTACKER, amount: 1n, token: USDG }, { from: USER, to: ATTACKER, amount: 2n, token: WETH }]] });
    const r = run(batch, {}, 0n, PERMIT2);
    expect(r.decoded?.children?.map((c) => c.amount)).toEqual([1n, 2n]);
    expect(r.findings.filter((f) => f.category === 'token_movement')).toHaveLength(2);
    expect(run(one, { intent: { kind: 'transfer', recipient: USER } }, 0n, PERMIT2).findings.some((f) => f.category === 'unexpected_recipient' && f.severity === 'high')).toBe(true);
  });

  it('approve(token, spender, amount, expiration): unlimited and long expiration, consistent with EIP-712; zero amount is a revoke', () => {
    const r = run(p2('approve', [USDG, ATTACKER, MAX_UINT160, far]), {}, 0n, PERMIT2);
    expect(cats(r)).toEqual(expect.arrayContaining(['unlimited_approval/medium', 'expired_or_long_permit/low']));
    const revoke = run(p2('approve', [USDG, ATTACKER, 0n, 0]), {}, 0n, PERMIT2);
    expect(revoke.findings.find((f) => f.category === 'approval')?.title).toBe('Revokes an approval');
    expect(revoke.findings.some((f) => f.category === 'expired_or_long_permit')).toBe(false);
  });

  it('lockdown lists every revoked pair as information', () => {
    const r = run(p2('lockdown', [[{ token: USDG, spender: ATTACKER }, { token: WETH, spender: UR }]]), {}, 0n, PERMIT2);
    expect(r.findings.filter((f) => f.category === 'revocation').map((f) => f.evidence.spender)).toEqual([ATTACKER, UR]);
    expect(r.findings.every((f) => f.severity === 'info')).toBe(true);
  });

  it('permitTransferFrom (SignatureTransfer) decodes owner, recipient and token', () => {
    const data = p2('permitTransferFrom', [{ permitted: { token: USDG, amount: 100n }, nonce: 1n, deadline: BigInt(NOW / 1000 + 60) }, { to: ATTACKER, requestedAmount: 100n }, USER, '0x']);
    expect(decodeCalldata(PERMIT2, data)).toMatchObject({ kind: 'permit2_transfer_from', from: USER, recipient: ATTACKER, token: USDG, amount: 100n });
  });

  it('native value with a Permit2 call is high (non-payable)', () => {
    const r = run(p2('approve', [USDG, ATTACKER, 5n, Math.floor(NOW / 1000) + 60]), {}, 1n, PERMIT2);
    expect(cats(r)).toContain('native_value/high');
  });
});

describe('poisoning checks on router recipients and spenders', () => {
  const SAVINGS = '0x5afe0000000000000000000000000000c0ffde30'; // synthetic (demo address)
  const LOOKALIKE = '0x5afe1234567890abcdef1234567890abcd12de30'; // synthetic: same first 4 / last 4
  const book = [{ address: SAVINGS, label: 'Savings', source: 'user' as const }];

  it('a SWEEP recipient that looks like a book entry is a high finding naming the role and the entry', () => {
    const r = run(exec([0x04], [E.tra(USDG, LOOKALIKE, 0n)]), { addressBook: book });
    const f = r.findings.find((x) => x.category === 'address_poisoning');
    expect(f?.severity).toBe('high');
    expect(f?.title).toBe('The recipient looks like "Savings", but is a different address');
    expect(f?.evidence.role).toContain('SWEEP');
    expect(r.verdict).toBe('high_risk');
  });

  it('a Permit2 spender lookalike inside execute is caught too; the real entry is not', () => {
    const r = run(exec([0x0a], [E.permit(USDG, 5n, NOW / 1000 + 60, LOOKALIKE, BigInt(NOW / 1000 + 60))]), { addressBook: book });
    expect(r.findings.find((x) => x.category === 'address_poisoning')?.title).toContain('spender');
    const ok = run(exec([0x04], [E.tra(USDG, SAVINGS, 0n)]), { addressBook: book });
    expect(ok.findings.some((x) => x.category === 'address_poisoning')).toBe(false);
  });

  it('router sentinels are never compared against the book', () => {
    const zeroish = [{ address: '0x0000000000000000000000000000000000000003', label: 'odd', source: 'user' as const }];
    const r = run(exec([0x04], [E.tra(USDG, UR_MSG_SENDER, 0n)]), { addressBook: zeroish });
    expect(r.findings.some((x) => x.category === 'address_poisoning')).toBe(false);
  });
});
