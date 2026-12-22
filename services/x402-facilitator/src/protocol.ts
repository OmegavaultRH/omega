/**
 * Reading facilitator requests ({ x402Version, paymentPayload, paymentRequirements }, versions 1 and 2) into one
 * checked shape. Everything is validated here before any chain is asked: types, sizes, the network and token
 * allowlist, and that what the payer accepted is what the seller requires.
 */
import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { chainOfNetwork, NETWORKS, networkName, type ChainId, type TokenInfo } from './chains.ts';

export type TransferMethod = 'eip3009' | 'direct-transfer';
export const TRANSFER_METHODS: readonly TransferMethod[] = ['eip3009', 'direct-transfer'];

export interface Eip3009Payload {
  signature: Hex;
  authorization: { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };
}
export interface DirectPayload {
  transaction: Hex;
  from: Address;
  to?: Address;
  value?: bigint;
  asset?: Address;
}

interface Base {
  version: 1 | 2;
  chainId: ChainId;
  /** The network as the caller names it in its version. */
  network: string;
  token: TokenInfo;
  amount: bigint;
  payTo: Address;
}
export type PaymentRequest = (Base & { method: 'eip3009'; payload: Eip3009Payload }) | (Base & { method: 'direct-transfer'; payload: DirectPayload });

export interface Refusal {
  reason: string;
  message: string;
  /** The network when it could be read (echoed in settle answers). */
  network?: string;
  payer?: Address;
}

export type Parsed = { ok: true; req: PaymentRequest } | ({ ok: false } & Refusal);

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const addr = (v: unknown): Address | null => (typeof v === 'string' && v.length === 42 && isAddress(v, { strict: false }) ? getAddress(v.toLowerCase()) : null);
/** A non-negative whole number given as a decimal string (or a safe integer), at most 78 digits. */
function uint(v: unknown): bigint | null {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^\d{1,78}$/.test(v)) {
    const b = BigInt(v);
    return b < 2n ** 256n ? b : null;
  }
  return null;
}
const hexOf = (v: unknown, minBytes: number, maxBytes: number): Hex | null =>
  typeof v === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(v) && (v.length - 2) / 2 >= minBytes && (v.length - 2) / 2 <= maxBytes ? (v.toLowerCase() as Hex) : null;

const fail = (reason: string, message: string, extra: Partial<Refusal> = {}): Parsed => ({ ok: false, reason, message, ...extra });

function methodOf(v: unknown): TransferMethod | null | undefined {
  if (v === undefined || v === null) return undefined;
  return v === 'eip3009' || v === 'direct-transfer' ? v : null;
}

export function parsePaymentRequest(body: unknown): Parsed {
  if (!isObj(body)) return fail('invalid_payload', 'The request body must be a JSON object.');
  const version = body.x402Version;
  if (version !== 1 && version !== 2) return fail('invalid_x402_version', 'x402Version must be 1 or 2.');
  const pp = body.paymentPayload;
  const rq = body.paymentRequirements;
  if (!isObj(rq)) return fail('invalid_payment_requirements', 'paymentRequirements must be an object.');
  if (!isObj(pp)) return fail('invalid_payload', 'paymentPayload must be an object.');
  if (pp.x402Version !== version) return fail('invalid_x402_version', 'paymentPayload.x402Version differs from x402Version.');

  // ---- requirements (the seller's terms)
  if (rq.scheme !== 'exact') return fail('unsupported_scheme', 'Only the "exact" scheme is supported.');
  const chainId = chainOfNetwork(rq.network, version);
  if (!chainId) return fail('invalid_network', `Unsupported network. Supported: ${Object.values(NETWORKS).map((n) => (version === 2 ? n.caip2 : n.v1Name)).join(', ')}.`);
  const network = networkName(chainId, version);
  const token = NETWORKS[chainId].token;
  const asset = addr(rq.asset);
  if (!asset || asset !== token.address) return fail('invalid_payment_requirements', `Unsupported asset on ${NETWORKS[chainId].label}: only ${token.symbol} ${token.address}.`, { network });
  const amount = uint(version === 2 ? rq.amount : (rq.maxAmountRequired ?? rq.amount));
  if (amount === null || amount === 0n || amount > 10n ** 30n) return fail('invalid_payment_requirements', `${version === 2 ? 'amount' : 'maxAmountRequired'} must be a positive whole number of base units.`, { network });
  const payTo = addr(rq.payTo);
  if (!payTo || payTo === '0x0000000000000000000000000000000000000000') return fail('invalid_payment_requirements', 'payTo must be an EVM address.', { network });
  const rqExtra = isObj(rq.extra) ? rq.extra : {};
  const rqMethod = methodOf(rqExtra.assetTransferMethod);
  if (rqMethod === null) return fail('invalid_payment_requirements', 'Unsupported assetTransferMethod (eip3009 or direct-transfer).', { network });

  // ---- what the payer chose
  const inner = pp.payload;
  if (!isObj(inner)) return fail('invalid_payload', 'paymentPayload.payload must be an object.', { network });
  let method: TransferMethod;
  if (version === 2) {
    const acc = pp.accepted;
    if (!isObj(acc)) return fail('invalid_payload', 'paymentPayload.accepted must be an object.', { network });
    const accExtra = isObj(acc.extra) ? acc.extra : {};
    const accMethod = methodOf(accExtra.assetTransferMethod);
    if (accMethod === null) return fail('invalid_payload', 'Unsupported assetTransferMethod in accepted.', { network });
    const same =
      acc.scheme === rq.scheme &&
      chainOfNetwork(acc.network, 2) === chainId &&
      addr(acc.asset) === asset &&
      addr(acc.payTo) === payTo &&
      uint(acc.amount) === amount &&
      (accMethod ?? 'eip3009') === (rqMethod ?? 'eip3009');
    if (!same) return fail('invalid_payload', 'paymentPayload.accepted does not match paymentRequirements.', { network });
    method = rqMethod ?? 'eip3009';
  } else {
    if (pp.scheme !== 'exact') return fail('unsupported_scheme', 'Only the "exact" scheme is supported.', { network });
    if (chainOfNetwork(pp.network, 1) !== chainId) return fail('invalid_network', 'paymentPayload.network differs from paymentRequirements.network.', { network });
    const pm = methodOf(inner.assetTransferMethod);
    if (pm === null) return fail('invalid_payload', 'Unsupported assetTransferMethod in the payload.', { network });
    if ((pm ?? 'eip3009') !== (rqMethod ?? 'eip3009')) return fail('invalid_payload', 'The payload uses a transfer method the requirements do not offer.', { network });
    method = pm ?? 'eip3009';
  }

  const base = { version, chainId, network, token, amount, payTo } as const;
  if (method === 'eip3009') {
    const a = inner.authorization;
    const signature = hexOf(inner.signature, 64, 4096);
    if (!signature) return fail('invalid_exact_evm_payload_signature', 'payload.signature must be hex (64 to 4096 bytes).', { network });
    if (!isObj(a)) return fail('invalid_payload', 'payload.authorization must be an object.', { network });
    const from = addr(a.from);
    const to = addr(a.to);
    const value = uint(a.value);
    const validAfter = uint(a.validAfter);
    const validBefore = uint(a.validBefore);
    const nonce = hexOf(a.nonce, 32, 32);
    if (!from || !to || value === null || validAfter === null || validBefore === null || !nonce) return fail('invalid_payload', 'payload.authorization needs from, to, value, validAfter, validBefore and a 32-byte nonce.', { network, ...(from ? { payer: from } : {}) });
    return { ok: true, req: { ...base, method, payload: { signature, authorization: { from, to, value, validAfter, validBefore, nonce } } } };
  }
  const transaction = hexOf(inner.transaction, 32, 32);
  const from = addr(inner.from);
  if (!transaction || !from) return fail('invalid_payload', 'A direct-transfer payload needs transaction (32-byte hash) and from.', { network });
  const p: DirectPayload = { transaction, from };
  if (inner.to !== undefined) {
    const to = addr(inner.to);
    if (!to) return fail('invalid_payload', 'payload.to is not an address.', { network, payer: from });
    p.to = to;
  }
  if (inner.asset !== undefined) {
    const as = addr(inner.asset);
    if (!as) return fail('invalid_payload', 'payload.asset is not an address.', { network, payer: from });
    p.asset = as;
  }
  if (inner.value !== undefined) {
    const v = uint(inner.value);
    if (v === null) return fail('invalid_payload', 'payload.value is not a whole number.', { network, payer: from });
    p.value = v;
  }
  return { ok: true, req: { ...base, method, payload: p } };
}
