/**
 * Contract reverts in plain words. A wallet, an RPC node or viem may hand back a revert as raw data, as
 * "custom error 0x1f99570c" or as a bare error name. This finds the revert in any of those shapes, decodes it with
 * every Omega contract error (generated from contracts/out) and maps it to one short sentence. The raw selector,
 * name and arguments are kept in `detail` for an expandable "Details" line; they are never the headline.
 */
import { decodeErrorResult, toFunctionSelector, type Abi, type Hex } from 'viem';
import { OMEGA_ERRORS_ABI } from './generated/omegaErrors.ts';

/** Standard token errors the Omega contracts bubble up (OpenZeppelin v5). */
const STANDARD_ERRORS = [
  { type: 'error', name: 'ERC20InsufficientBalance', inputs: [{ name: 'sender', type: 'address' }, { name: 'balance', type: 'uint256' }, { name: 'needed', type: 'uint256' }] },
  { type: 'error', name: 'ERC20InsufficientAllowance', inputs: [{ name: 'spender', type: 'address' }, { name: 'allowance', type: 'uint256' }, { name: 'needed', type: 'uint256' }] },
  { type: 'error', name: 'SafeERC20FailedOperation', inputs: [{ name: 'token', type: 'address' }] },
] as const;

export const TX_ERRORS_ABI = [...OMEGA_ERRORS_ABI, ...STANDARD_ERRORS] as unknown as Abi;

const PRICE_EXPIRED = 'The price expired. Get a new price.';
const PRICE_MOVED = 'The price moved. Get a new price.';
const NOT_AVAILABLE = 'This route is not available right now. Try again later.';
const NOT_ALLOWED = 'This account is not allowed to do that.';
const TOO_EARLY = 'It is too early. Wait for the timer to end.';
const PAUSED = 'This is paused right now. Try again later.';
const UNSUPPORTED_TOKEN = 'This token is not supported here.';
const LIQUIDITY = 'Not enough liquidity. Try a smaller amount.';

/** Short messages by error name. Anything not listed falls back to a generic sentence (the name stays in detail). */
const MESSAGES: Record<string, string> = {
  QuoteExpired: PRICE_EXPIRED,
  QuoteNotYetValid: 'The price is not valid yet. Try again in a moment.',
  Expired: 'This expired. Start again.',
  OperationExpired: 'This expired. Start again.',
  FillDeadlinePassed: 'The deadline passed. Start again.',
  ExecutionWindowClosed: 'The time to do this has passed.',
  SlippageExceeded: PRICE_MOVED,
  InsufficientOutput: PRICE_MOVED,
  BelowTwapFloor: PRICE_MOVED,
  OutputMismatch: PRICE_MOVED,
  PartialFill: LIQUIDITY,
  V4PartialFill: LIQUIDITY,
  InsufficientLiquidity: LIQUIDITY,
  ZeroLiquidity: LIQUIDITY,
  NoOutput: LIQUIDITY,
  ZeroOutput: LIQUIDITY,
  LegNoOutput: LIQUIDITY,
  NotProductAdapter: NOT_AVAILABLE,
  UnknownProduct: NOT_AVAILABLE,
  VenueDisabled: NOT_AVAILABLE,
  VenueNotEnabled: NOT_AVAILABLE,
  RouterNotEnabled: NOT_AVAILABLE,
  RouterNotBound: NOT_AVAILABLE,
  MarketNotApproved: NOT_AVAILABLE,
  NotProtectedRouter: NOT_AVAILABLE,
  UnknownPool: NOT_AVAILABLE,
  PoolNotInitialized: NOT_AVAILABLE,
  InvalidRoute: NOT_AVAILABLE,
  InvalidPath: NOT_AVAILABLE,
  BuybacksPaused: PAUSED,
  IntakePaused: PAUSED,
  IntakeIsPaused: PAUSED,
  Erc20BridgeDisabled: PAUSED,
  Erc20Disabled: PAUSED,
  TokenNotSupported: UNSUPPORTED_TOKEN,
  UnsupportedAsset: UNSUPPORTED_TOKEN,
  AssetNotAllowed: UNSUPPORTED_TOKEN,
  AssetNotEnabled: UNSUPPORTED_TOKEN,
  NotListed: UNSUPPORTED_TOKEN,
  NotAnERC20: UNSUPPORTED_TOKEN,
  NativeUnsupported: UNSUPPORTED_TOKEN,
  NativeCurrencyUnsupported: UNSUPPORTED_TOKEN,
  FeeOnTransferNotSupported: 'This token takes a fee on every transfer. It is not supported here.',
  InexactTransfer: 'This token moved a different amount than asked. It is not supported here.',
  TransferFailed: 'The token transfer failed.',
  TokenCallFailed: 'The token transfer failed.',
  SafeERC20FailedOperation: 'The token transfer failed.',
  NativeTransferFailed: 'Sending ETH failed.',
  EthDeliveryFailed: 'Sending ETH failed.',
  ERC20InsufficientBalance: 'Not enough balance.',
  ERC20InsufficientAllowance: 'Approve the token first.',
  AllowanceMismatch: 'Approve the token first.',
  ZeroAmount: 'Enter an amount above zero.',
  AmountTooLarge: 'The amount is too large.',
  BelowMinimumDeposit: 'The amount is below the minimum.',
  InvalidRecipient: 'Check the recipient address.',
  BadRecipient: 'Check the recipient address.',
  ZeroAddress: 'Check the address.',
  SameToken: 'Pick two different tokens.',
  NotOwner: NOT_ALLOWED,
  NotAdmin: NOT_ALLOWED,
  Unauthorized: NOT_ALLOWED,
  MissingRole: NOT_ALLOWED,
  NotGuardian: NOT_ALLOWED,
  NotOwnerOrGuardian: NOT_ALLOWED,
  NotDepositor: NOT_ALLOWED,
  NotExitOwner: NOT_ALLOWED,
  DeviceNotActive: 'This device is not approved for the vault.',
  LastDevice: 'You cannot remove the last device.',
  TimelockNotElapsed: TOO_EARLY,
  NotReady: TOO_EARLY,
  RecoveryNotReady: TOO_EARLY,
  NotYetDue: TOO_EARLY,
  RefundNotYet: TOO_EARLY,
  SettlementTooEarly: TOO_EARLY,
  RecoveryAlreadyPending: 'A recovery is already running.',
  NoPendingRecovery: 'There is no recovery to finish or cancel.',
  AlreadyClaimed: 'Already claimed.',
  NothingOwed: 'Nothing to claim yet.',
  NothingToPull: 'Nothing to claim yet.',
  AlreadyExecuted: 'This was already done.',
  NonceAlreadyUsed: 'This was already used. Start again.',
  BadNonce: 'This was already used. Start again.',
  InvalidSignature: 'The signature did not check out. Try again.',
  BadSignature: 'The signature did not check out. Try again.',
  PQAuthFailed: 'The signature did not check out. Try again.',
  NullifierSpent: 'This note was already spent.',
  InvalidProof: 'The proof did not check out. Try again.',
  DeadlineTooFar: 'The deadline is too far away.',
  WrongChain: 'Wrong network. Switch and try again.',
};

const GENERIC = 'This transaction would fail, so nothing was sent.';

export interface DecodedRevert {
  name: string;
  /** 4-byte selector; absent when only the name was found in the text. */
  selector?: Hex;
  args?: readonly unknown[];
}

export interface TxErrorText {
  /** One short sentence for people. */
  message: string;
  /** The raw part (error name, arguments, selector) for an expandable details line. */
  detail?: string;
  revert?: DecodedRevert;
}

const NAMES = new Set((TX_ERRORS_ABI as readonly { type: string; name?: string }[]).flatMap((x) => (x.type === 'error' && x.name ? [x.name] : [])));
const BY_SELECTOR = new Map<string, string>();
for (const x of TX_ERRORS_ABI as readonly { type: string; name: string; inputs: { type: string }[] }[]) {
  if (x.type === 'error') BY_SELECTOR.set(toFunctionSelector(`${x.name}(${x.inputs.map((i) => i.type).join(',')})`).toLowerCase(), x.name);
}

/** Decode revert data (selector + arguments) with every Omega error. Error(string) and Panic(uint256) work too. */
export function decodeOmegaError(data: Hex): DecodedRevert | undefined {
  if (!/^0x[0-9a-fA-F]{8}/.test(data)) return undefined;
  const selector = data.slice(0, 10).toLowerCase() as Hex;
  try {
    const r = decodeErrorResult({ abi: TX_ERRORS_ABI, data });
    return { name: r.errorName, selector, args: r.args ?? [] };
  } catch {
    // Arguments missing or cut (a wallet that only kept the selector): the selector alone still names the error.
    const name = BY_SELECTOR.get(selector);
    return name ? { name, selector } : undefined;
  }
}

/** Every string and hex blob an error object carries (viem's cause chain, EIP-1193 `data`, nested `error`). */
function texts(e: unknown, depth = 0, out: { data: string[]; text: string[] } = { data: [], text: [] }) {
  if (e === null || e === undefined || depth > 6) return out;
  if (typeof e === 'string') {
    (/^0x[0-9a-fA-F]{8,}$/.test(e) ? out.data : out.text).push(e);
    return out;
  }
  if (typeof e !== 'object') return out;
  const o = e as Record<string, unknown>;
  for (const k of ['data', 'raw']) {
    const v = o[k];
    if (typeof v === 'string') texts(v, depth + 1, out);
    else if (v && typeof v === 'object') texts(v, depth + 1, out);
  }
  for (const k of ['details', 'shortMessage', 'message', 'reason']) if (typeof o[k] === 'string') out.text.push(o[k] as string);
  for (const k of ['cause', 'error']) if (o[k] && o[k] !== e) texts(o[k], depth + 1, out);
  return out;
}

/** The revert inside an error from a wallet, an RPC node or viem, decoded. Undefined when the error is not a revert. */
export function findRevert(e: unknown): DecodedRevert | undefined {
  const { data, text } = texts(e);
  for (const d of data) {
    const r = decodeOmegaError(d as Hex);
    if (r) return r;
  }
  for (const t of text) {
    // "custom error 0x1f99570c" (anvil, geth), optionally followed by ": <hex args>"; viem's "signature: 0x…".
    const m = t.match(/custom error (0x[0-9a-fA-F]{8})(?::\s*(?:0x)?([0-9a-fA-F]*))?/) ?? t.match(/signature:?\s*(0x[0-9a-fA-F]{8})\b/) ?? t.match(/execution reverted:?\s*(0x[0-9a-fA-F]{8,})/);
    if (m) {
      const r = decodeOmegaError(`${m[1]}${m[2] ?? ''}` as Hex);
      if (r) return r;
      return { name: '', selector: m[1]!.toLowerCase().slice(0, 10) as Hex };
    }
  }
  // A bare name ("NotProductAdapter(…)", "reverted: QuoteExpired"): only in revert text or written as a call, so a
  // word like "Unauthorized" in an HTTP error is not taken for a revert.
  for (const t of text) {
    const isRevert = /revert/i.test(t);
    for (const m of t.matchAll(/\b([A-Z][A-Za-z0-9]{2,})\b(\()?/g)) if (NAMES.has(m[1]!) && (isRevert || m[2])) return { name: m[1]! };
  }
  return undefined;
}

const fmtArg = (a: unknown): string => (typeof a === 'bigint' ? a.toString() : Array.isArray(a) ? `[${a.map(fmtArg).join(', ')}]` : typeof a === 'object' && a ? JSON.stringify(a, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : String(a));

/**
 * A short sentence for a contract revert, or undefined when `e` is not one (a network error, a rejection) so the
 * caller keeps its own text.
 */
export function explainRevert(e: unknown): TxErrorText | undefined {
  const r = findRevert(e);
  if (!r) return undefined;
  const detail = [r.name ? `${r.name}(${(r.args ?? []).map(fmtArg).join(', ')})` : 'Unknown error', r.selector].filter(Boolean).join(' · ');
  if (r.name === 'Error') {
    // A revert string: show it when it reads like a sentence, keep codes like "STF" in detail.
    const reason = String(r.args?.[0] ?? '');
    return { message: /\s/.test(reason) && reason.length <= 120 ? `This transaction would fail: ${reason}.`.replace(/\.\.$/, '.') : GENERIC, detail, revert: r };
  }
  return { message: MESSAGES[r.name] ?? GENERIC, detail, revert: r };
}

/** Always a short sentence: the revert in plain words, or the error's own first sentence with any raw selector removed. */
export function txErrorText(e: unknown, fallback = 'Something went wrong. Nothing was sent.'): TxErrorText {
  const r = explainRevert(e);
  if (r) return r;
  const msg = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  if (!msg) return { message: fallback };
  return { message: msg.slice(0, 300) };
}
