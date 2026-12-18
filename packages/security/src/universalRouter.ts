/**
 * Uniswap Universal Router command-stream decoder.
 *
 * Source of truth (read 2026-12-14):
 *   - github.com/Uniswap/universal-router @ 96d0a4c (main): contracts/libraries/Commands.sol (command ids, the 0x80
 *     allow-revert flag), contracts/base/Dispatcher.sol (input layouts per command, `map()` recipient sentinels),
 *     contracts/UniversalRouter.sol (`execute(bytes,bytes[])`, `execute(bytes,bytes[],uint256)` with deadline).
 *   - github.com/Uniswap/v4-periphery @ 109d583 (main): src/libraries/Actions.sol (V4 action ids),
 *     src/V4Router.sol (`_handleAction`: which actions the router accepts and their parameter layouts),
 *     src/libraries/ActionConstants.sol (MSG_SENDER = address(1), ADDRESS_THIS = address(2)).
 * Verified against real `execute(bytes,bytes[],uint256)` calldata sent to the Universal Router on Robinhood Chain
 * (4663, 0x8876789976decbfcbbbe364623c63652db8c0904), read with read-only RPC; see `fixtures/ur-4663.json`.
 *
 * Version notes that matter for safety:
 *   - Released v1.x/v2.0 mask the command byte with 0x3f; main masks with 0x7f and puts 3rd-party commands at 0x40+.
 *     A byte with 0x40 set therefore means different things on different deployments, so it is decoded as UNKNOWN.
 *   - v1.x used 0x10..0x1f and 0x22+ for NFT market commands (Seaport, LooksRare, …). Those ids are V4 / position
 *     manager commands in v2. We decode the v2 meaning, which is what the 4663 deployment runs (its calldata contains
 *     V4_SWAP = 0x10 steps); anything we cannot attribute is UNKNOWN, which is never "No known risk".
 *   - Newer swap inputs carry a trailing `minHopPriceX36` array (word 5). Decoding the first five fields of the ABI
 *     layout reads both the old and new form; extra words are ignored the same way the router ignores them.
 *
 * Decoding tells us what a command claims to do; the router at `target` may not be the real Universal Router.
 */
import { decodeAbiParameters, decodeFunctionData, parseAbi, parseAbiParameters, type Hex } from 'viem';
import { MAX_MULTICALL_DEPTH, type DecodedCall } from './decode.ts';

export const UR_ALLOW_REVERT_FLAG = 0x80;
/** The 0x40 bit is only defined on newer deployments (3rd-party commands); see version notes above. */
export const UR_VERSION_DEPENDENT_BIT = 0x40;

export const UR_COMMANDS: Readonly<Record<number, string>> = {
  0x00: 'V3_SWAP_EXACT_IN',
  0x01: 'V3_SWAP_EXACT_OUT',
  0x02: 'PERMIT2_TRANSFER_FROM',
  0x03: 'PERMIT2_PERMIT_BATCH',
  0x04: 'SWEEP',
  0x05: 'TRANSFER',
  0x06: 'PAY_PORTION',
  0x07: 'PAY_PORTION_FULL_PRECISION',
  0x08: 'V2_SWAP_EXACT_IN',
  0x09: 'V2_SWAP_EXACT_OUT',
  0x0a: 'PERMIT2_PERMIT',
  0x0b: 'WRAP_ETH',
  0x0c: 'UNWRAP_WETH',
  0x0d: 'PERMIT2_TRANSFER_FROM_BATCH',
  0x0e: 'BALANCE_CHECK_ERC20',
  0x10: 'V4_SWAP',
  0x11: 'V3_POSITION_MANAGER_PERMIT',
  0x12: 'V3_POSITION_MANAGER_CALL',
  0x13: 'V4_INITIALIZE_POOL',
  0x14: 'V4_POSITION_MANAGER_CALL',
  0x21: 'EXECUTE_SUB_PLAN',
};

/** V4Router actions (v4-periphery Actions.sol). Only the ones V4Router._handleAction accepts are listed. */
export const V4_ROUTER_ACTIONS: Readonly<Record<number, string>> = {
  0x06: 'SWAP_EXACT_IN_SINGLE',
  0x07: 'SWAP_EXACT_IN',
  0x08: 'SWAP_EXACT_OUT_SINGLE',
  0x09: 'SWAP_EXACT_OUT',
  0x0b: 'SETTLE',
  0x0c: 'SETTLE_ALL',
  0x0d: 'SETTLE_PAIR',
  0x0e: 'TAKE',
  0x0f: 'TAKE_ALL',
  0x10: 'TAKE_PORTION',
  0x11: 'TAKE_PAIR',
  0x12: 'CLOSE_CURRENCY',
  0x13: 'CLEAR_OR_TAKE',
  0x14: 'SWEEP',
  0x15: 'WRAP',
  0x16: 'UNWRAP',
};
/** Actions V4Router (as opposed to the position manager) executes; any other id reverts with UnsupportedAction. */
const V4_ROUTER_SUPPORTED = new Set([0x06, 0x07, 0x08, 0x09, 0x0b, 0x0c, 0x0e, 0x0f, 0x10]);

/** Recipient sentinels mapped by the router (`Dispatcher.map`, `BaseActionsRouter._mapRecipient`). */
export const UR_MSG_SENDER = '0x0000000000000000000000000000000000000001';
export const UR_ADDRESS_THIS = '0x0000000000000000000000000000000000000002';

export const UR_ABI = parseAbi([
  'function execute(bytes commands, bytes[] inputs, uint256 deadline) payable',
  'function execute(bytes commands, bytes[] inputs) payable',
]);

const P = {
  swap: parseAbiParameters('address recipient, uint256 amount, uint256 limit, bytes path, bool payerIsUser'),
  swapV2: parseAbiParameters('address recipient, uint256 amount, uint256 limit, address[] path, bool payerIsUser'),
  tokenRecipientAmount: parseAbiParameters('address token, address recipient, uint256 amount'),
  permitSingle: parseAbiParameters('((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) permit, bytes signature'),
  permitBatch: parseAbiParameters('((address token, uint160 amount, uint48 expiration, uint48 nonce)[] details, address spender, uint256 sigDeadline) permit, bytes signature'),
  recipientAmount: parseAbiParameters('address recipient, uint256 amount'),
  transferBatch: parseAbiParameters('(address from, address to, uint160 amount, address token)[] details'),
  balanceCheck: parseAbiParameters('address owner, address token, uint256 minBalance'),
  subPlan: parseAbiParameters('bytes commands, bytes[] inputs'),
  v4: parseAbiParameters('bytes actions, bytes[] params'),
  v4CurrencyAmount: parseAbiParameters('address currency, uint256 amount'),
  v4CurrencyRecipientAmount: parseAbiParameters('address currency, address recipient, uint256 amount'),
} as const;

/** ERC-721 permit on the V3 NonfungiblePositionManager (EIP-4494 style), carried raw by V3_POSITION_MANAGER_PERMIT. */
const NFPM_PERMIT_ABI = parseAbi(['function permit(address spender, uint256 tokenId, uint256 deadline, uint8 v, bytes32 r, bytes32 s) payable']);

const lc = (a: unknown) => String(a).toLowerCase() as `0x${string}`;
const hexByte = (n: number) => `0x${n.toString(16).padStart(2, '0')}`;

/** Static head size in bytes each fixed-layout command reads with `calldataload`. Shorter input = router reads past it. */
const MIN_INPUT_BYTES: Readonly<Record<number, number>> = {
  0x00: 160, 0x01: 160, 0x02: 96, 0x03: 64, 0x04: 96, 0x05: 96, 0x06: 96, 0x07: 96, 0x08: 160, 0x09: 160,
  0x0a: 224, 0x0b: 64, 0x0c: 64, 0x0d: 32, 0x0e: 96, 0x10: 64, 0x13: 192, 0x21: 64,
};

/** Head words that hold an address (read with calldataload by Dispatcher). */
const ADDRESS_WORDS: Readonly<Record<number, readonly number[]>> = {
  0x00: [0], 0x01: [0], 0x02: [0, 1], 0x04: [0, 1], 0x05: [0, 1], 0x06: [0, 1], 0x07: [0, 1], 0x08: [0], 0x09: [0],
  0x0a: [0, 4], 0x0b: [0], 0x0c: [0], 0x0e: [0, 1],
};

function pathEnds(path: Hex): { first?: `0x${string}`; last?: `0x${string}` } {
  const b = path.slice(2);
  if (b.length < 40) return {};
  return { first: lc(`0x${b.slice(0, 40)}`), last: lc(`0x${b.slice(-40)}`) };
}

interface Ctx {
  target: `0x${string}`;
  depth: number;
}

function commandNode(c: Ctx, index: number, raw: number, input: Hex): DecodedCall {
  const type = raw & 0x7f;
  const allowRevert = (raw & UR_ALLOW_REVERT_FLAG) !== 0;
  const versionDependent = (raw & UR_VERSION_DEPENDENT_BIT) !== 0;
  const name = versionDependent ? `COMMAND_${hexByte(type)}` : (UR_COMMANDS[type] ?? `COMMAND_${hexByte(type)}`);
  const base: DecodedCall = {
    kind: 'unknown',
    target: c.target,
    selector: null,
    functionName: name,
    args: {},
    depth: c.depth,
    standardAssumed: true,
    command: { index, byte: raw, name, allowRevert, known: !versionDependent && UR_COMMANDS[type] !== undefined },
  };
  if (versionDependent || UR_COMMANDS[type] === undefined) {
    return { ...base, error: versionDependent ? `command byte ${hexByte(raw)} has the 0x40 bit set; its meaning depends on the router version` : `unknown Universal Router command ${hexByte(type)}` };
  }
  const bytes = (input.length - 2) / 2;
  const min = MIN_INPUT_BYTES[type];
  if (min !== undefined && bytes < min) {
    return { ...base, malformed: true, error: `${name} input is ${bytes} bytes, shorter than its ${min}-byte layout; the router would read neighbouring calldata` };
  }
  const dirty = (ADDRESS_WORDS[type] ?? []).filter((w) => !/^0{24}$/.test(input.slice(2 + w * 64, 2 + w * 64 + 24)));
  if (dirty.length) {
    // The router reads these words with calldataload and compares the full word against the MSG_SENDER / ADDRESS_THIS
    // sentinels, then truncates when it pays. A decoder that only looks at the low 20 bytes would show "you" while the
    // router pays address(1) (burned), so dirty high bytes are refused outright.
    return { ...base, malformed: true, error: `${name} has non-zero high bytes in an address field (word ${dirty.join(', ')}); a standard encoder never produces this` };
  }
  try {
    return decodeCommand(c, base, type, input);
  } catch (e) {
    return { ...base, kind: 'unknown', malformed: true, error: `${name} input could not be decoded (${(e as Error).message.split('\n')[0]?.slice(0, 120)})` };
  }
}

function decodeCommand(c: Ctx, base: DecodedCall, type: number, input: Hex): DecodedCall {
  switch (type) {
    case 0x00:
    case 0x01: {
      const [recipient, amount, limit, path, payerIsUser] = decodeAbiParameters(P.swap, input);
      const ends = pathEnds(path);
      // Exact-in paths run tokenIn → tokenOut; exact-out paths are encoded output-first.
      const tokenIn = type === 0x00 ? ends.first : ends.last;
      const tokenOut = type === 0x00 ? ends.last : ends.first;
      return { ...base, kind: 'swap', recipient: lc(recipient), ...(tokenIn ? { token: tokenIn } : {}), ...(tokenOut ? { tokenOut } : {}), amount: type === 0x00 ? amount : limit, amountMin: type === 0x00 ? limit : amount, payerIsUser, args: { recipient, amount, limit, path, payerIsUser } };
    }
    case 0x08:
    case 0x09: {
      const [recipient, amount, limit, path, payerIsUser] = decodeAbiParameters(P.swapV2, input);
      const tokenIn = path[0] ? lc(path[0]) : undefined;
      const tokenOut = path.length ? lc(path[path.length - 1]) : undefined;
      return { ...base, kind: 'swap', recipient: lc(recipient), ...(tokenIn ? { token: tokenIn } : {}), ...(tokenOut ? { tokenOut } : {}), amount: type === 0x08 ? amount : limit, amountMin: type === 0x08 ? limit : amount, payerIsUser, args: { recipient, amount, limit, path, payerIsUser } };
    }
    case 0x02: {
      const [token, recipient, amount] = decodeAbiParameters(P.tokenRecipientAmount, input);
      // Pulls `amount` of `token` from the caller through their Permit2 allowance to `recipient`.
      return { ...base, kind: 'permit2_transfer_from', token: lc(token), recipient: lc(recipient), from: UR_MSG_SENDER, amount, args: { token, recipient, amount } };
    }
    case 0x0d: {
      const [details] = decodeAbiParameters(P.transferBatch, input);
      return {
        ...base,
        kind: 'permit2_transfer_batch',
        args: { count: details.length },
        children: details.map((d, i) => ({ ...base, functionName: `${base.functionName}[${i}]`, depth: c.depth + 1, kind: 'permit2_transfer_from' as const, token: lc(d.token), from: lc(d.from), recipient: lc(d.to), amount: d.amount, args: { ...d } })),
      };
    }
    case 0x0a: {
      const [permit, signature] = decodeAbiParameters(P.permitSingle, input);
      return { ...base, kind: 'permit2_permit', from: UR_MSG_SENDER, token: lc(permit.details.token), spender: lc(permit.spender), amount: permit.details.amount, expiration: BigInt(permit.details.expiration), deadline: permit.sigDeadline, args: { permit, signatureBytes: (signature.length - 2) / 2 } };
    }
    case 0x03: {
      const [permit] = decodeAbiParameters(P.permitBatch, input);
      return {
        ...base,
        kind: 'permit2_permit_batch',
        spender: lc(permit.spender),
        deadline: permit.sigDeadline,
        args: { count: permit.details.length },
        children: permit.details.map((d, i) => ({ ...base, functionName: `${base.functionName}[${i}]`, depth: c.depth + 1, kind: 'permit2_permit' as const, from: UR_MSG_SENDER, token: lc(d.token), spender: lc(permit.spender), amount: d.amount, expiration: BigInt(d.expiration), deadline: permit.sigDeadline, args: { ...d } })),
      };
    }
    case 0x04: {
      const [token, recipient, amountMin] = decodeAbiParameters(P.tokenRecipientAmount, input);
      return { ...base, kind: 'router_misc', token: lc(token), recipient: lc(recipient), amountMin, args: { token, recipient, amountMin } };
    }
    case 0x05: {
      const [token, recipient, value] = decodeAbiParameters(P.tokenRecipientAmount, input);
      return { ...base, kind: 'router_payout', token: lc(token), recipient: lc(recipient), amount: value, args: { token, recipient, value } };
    }
    case 0x06:
    case 0x07: {
      const [token, recipient, portion] = decodeAbiParameters(P.tokenRecipientAmount, input);
      // PAY_PORTION: basis points (1/10_000). PAY_PORTION_FULL_PRECISION: 1e18 = 100 %.
      return { ...base, kind: 'router_payout', token: lc(token), recipient: lc(recipient), portion: { value: portion, denominator: type === 0x06 ? 10_000n : 10n ** 18n }, args: { token, recipient, portion } };
    }
    case 0x0b: {
      const [recipient, amount] = decodeAbiParameters(P.recipientAmount, input);
      return { ...base, kind: 'router_misc', recipient: lc(recipient), amount, args: { recipient, amount } };
    }
    case 0x0c: {
      const [recipient, amountMin] = decodeAbiParameters(P.recipientAmount, input);
      return { ...base, kind: 'router_misc', recipient: lc(recipient), amountMin, args: { recipient, amountMin } };
    }
    case 0x0e: {
      const [owner, token, minBalance] = decodeAbiParameters(P.balanceCheck, input);
      return { ...base, kind: 'router_check', token: lc(token), from: lc(owner), amountMin: minBalance, args: { owner, token, minBalance } };
    }
    case 0x10:
      return decodeV4(c, base, input);
    case 0x11: {
      // Raw calldata for the V3 position manager. The router only lets `permit` through (_checkV3PermitCall).
      try {
        const d = decodeFunctionData({ abi: NFPM_PERMIT_ABI, data: input });
        const [spender, tokenId, deadline] = d.args;
        return { ...base, kind: 'nft_permit', selector: lc(input.slice(0, 10)), spender: lc(spender), deadline, args: { spender, tokenId, deadline } };
      } catch {
        return { ...base, kind: 'unknown', selector: input.length >= 10 ? lc(input.slice(0, 10)) : null, error: 'V3_POSITION_MANAGER_PERMIT carries a call that is not permit(address,uint256,uint256,uint8,bytes32,bytes32)' };
      }
    }
    case 0x12:
    case 0x14:
      return { ...base, kind: 'position_call', selector: input.length >= 10 ? lc(input.slice(0, 10)) : null, error: `${base.functionName} forwards raw calldata to a liquidity position manager; its effect is not itemized here` };
    case 0x13:
      return { ...base, kind: 'router_misc', args: {} };
    case 0x21: {
      const [commands, inputs] = decodeAbiParameters(P.subPlan, input);
      return decodeUniversalRouterPlan(c.target, commands, inputs, c.depth, base);
    }
  }
  return { ...base, error: `unhandled command ${hexByte(type)}` };
}

/** V4_SWAP: header-level decode of (bytes actions, bytes[] params), plus the recipient of every payout action. */
function decodeV4(c: Ctx, base: DecodedCall, input: Hex): DecodedCall {
  const [actions, params] = decodeAbiParameters(P.v4, input);
  const ids = Array.from({ length: (actions.length - 2) / 2 }, (_, i) => parseInt(actions.slice(2 + i * 2, 4 + i * 2), 16));
  const names = ids.map((a) => V4_ROUTER_ACTIONS[a] ?? `ACTION_${hexByte(a)}`);
  const node: DecodedCall = { ...base, kind: 'swap_v4', actions: names, args: { actions: names.join(',') }, children: [] };
  if (ids.length !== params.length) return { ...node, malformed: true, error: `V4_SWAP has ${ids.length} actions but ${params.length} parameter blocks; the router reverts on this mismatch` };
  const unsupported = ids.filter((a) => !V4_ROUTER_SUPPORTED.has(a));
  if (unsupported.length) node.error = `V4_SWAP contains actions the V4 router does not execute (${unsupported.map(hexByte).join(', ')}); the transaction would revert or the target is not the standard router`;
  const child = (i: number, extra: Partial<DecodedCall>): DecodedCall => ({ ...base, functionName: `V4_SWAP.${names[i]}`, depth: c.depth + 1, kind: 'router_misc', args: {}, ...extra });
  ids.forEach((a, i) => {
    const p = params[i]!;
    try {
      if (a === 0x0e || a === 0x10) {
        const [currency, recipient, amount] = decodeAbiParameters(P.v4CurrencyRecipientAmount, p);
        node.children!.push(child(i, { kind: 'router_payout', token: lc(currency), recipient: lc(recipient), ...(a === 0x0e ? { amount } : { portion: { value: amount, denominator: 10_000n } }) }));
      } else if (a === 0x0f) {
        const [currency, minAmount] = decodeAbiParameters(P.v4CurrencyAmount, p);
        node.children!.push(child(i, { kind: 'router_payout', token: lc(currency), recipient: UR_MSG_SENDER, amountMin: minAmount }));
      } else if (a === 0x0c) {
        const [currency, maxAmount] = decodeAbiParameters(P.v4CurrencyAmount, p);
        node.children!.push(child(i, { kind: 'router_misc', token: lc(currency), amount: maxAmount }));
      }
    } catch {
      node.malformed = true;
      node.error = `V4_SWAP action ${names[i]} has parameters that could not be decoded`;
    }
  });
  return node;
}

/**
 * Decodes a (commands, inputs) plan. `parent` is the execute call (or the EXECUTE_SUB_PLAN command) that carries it.
 * Children are one node per command, in order.
 */
export function decodeUniversalRouterPlan(target: `0x${string}`, commands: Hex, inputs: readonly Hex[], depth: number, parent: DecodedCall): DecodedCall {
  const node: DecodedCall = { ...parent, kind: 'router_execute', args: { ...parent.args, commands, inputCount: inputs.length } };
  if (depth >= MAX_MULTICALL_DEPTH) return { ...node, children: [], error: 'Universal Router plan nested too deeply; not analyzed' };
  const raw = Array.from({ length: (commands.length - 2) / 2 }, (_, i) => parseInt(commands.slice(2 + i * 2, 4 + i * 2), 16));
  if (raw.length !== inputs.length) {
    // UniversalRouter.execute reverts with LengthMismatch; a wallet would still show a request, so say so.
    return { ...node, children: [], error: `${raw.length} commands but ${inputs.length} inputs; the router reverts on this mismatch` };
  }
  if (raw.length === 0) return { ...node, children: [], error: 'empty command list' };
  const c: Ctx = { target, depth: depth + 1 };
  return { ...node, children: raw.map((b, i) => commandNode(c, i, b, inputs[i]!)) };
}

/** Human summary of a plan's command names (allow-revert steps marked with "?"). */
export function describePlan(n: DecodedCall): string {
  return (n.children ?? []).map((c) => `${c.command?.name ?? c.functionName ?? '?'}${c.command?.allowRevert ? '?' : ''}`).join(' → ');
}
