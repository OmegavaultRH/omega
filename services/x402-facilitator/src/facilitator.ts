/**
 * The x402 facilitator logic: verify and settle `exact` payments on Base (USDC) and Robinhood Chain (USDG), for x402
 * versions 1 and 2, with two transfer methods:
 *
 *  - eip3009: the payer signs an EIP-712 TransferWithAuthorization; the facilitator checks it (ECDSA for EOAs,
 *    ERC-1271 isValidSignature for contract wallets), simulates it, and on settle sends transferWithAuthorization
 *    (the `bytes signature` overload) from the settlement account, which pays the gas. A settle counts only when the
 *    receipt holds the token's Transfer(from, payTo, value) log: USDG answers an already-used nonce with success and
 *    an AuthorizationAlreadyUsed event, moving nothing, so a successful status alone is never taken as payment.
 *  - direct-transfer: the payer already sent the token on chain; the facilitator checks the Transfer log of that
 *    transaction and on settle marks its hash as used, so each transfer pays for exactly one request.
 *
 * Answers follow the x402 VerifyResponse / SettleResponse shapes. `invalidMessage` / `errorMessage` add a short human
 * text; they never contain RPC URLs, node error messages or keys.
 */
import { decodeFunctionResult, encodeFunctionData, hashTypedData, recoverAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CallReverted, viemChainIO, type ChainIO, type LogLite, type ReceiptLite } from './chainio.ts';
import { CHAIN_IDS, EIP3009_ABI, ERC1271_ABI, ERC1271_MAGIC, NETWORKS, networkName, REVERT_REASONS, TRANSFER_TOPIC, TRANSFER_WITH_AUTHORIZATION_TYPES, type ChainId, type TokenInfo } from './chains.ts';
import { consumedKey, createConsumedStore, type ConsumedStore } from './consumed.ts';
import { parsePaymentRequest, type DirectPayload, type Eip3009Payload, type PaymentRequest, type TransferMethod } from './protocol.ts';

export interface VerifyResponse {
  isValid: boolean;
  invalidReason?: string;
  invalidMessage?: string;
  payer?: string;
}

export interface SettleResponse {
  success: boolean;
  errorReason?: string;
  errorMessage?: string;
  payer?: string;
  transaction: string;
  network: string;
  amount?: string;
}

export interface SupportedKind {
  x402Version: 1 | 2;
  scheme: 'exact';
  network: string;
  extra: { assetTransferMethods: TransferMethod[]; assets: { address: Address; symbol: string; decimals: number; name: string; version: string }[] };
}
export interface SupportedResponse {
  kinds: SupportedKind[];
  extensions: string[];
  signers: Record<string, Address[]>;
}

export interface ChainConfig {
  /** JSON-RPC URL (a secret if it carries a key). Default: the chain's public RPC. */
  rpcUrl?: string;
  /** A ready chain (tests). Takes precedence over rpcUrl; its `sendTransaction` settles. */
  io?: ChainIO;
}

export interface FacilitatorOptions {
  /** Chains to serve (default: 8453 and 4663, on their public RPCs). 42161 and 10 when listed. */
  chains?: Partial<Record<ChainId, ChainConfig>>;
  /** The settlement account's private key (pays gas for eip3009 settles). Required unless verifyOnly. */
  settlementKey?: Hex;
  /** No settlement key: eip3009 settles answer an error; direct-transfer still settles. */
  verifyOnly?: boolean;
  /** JSON-lines file of consumed direct-transfer hashes (must be on persistent storage). Unset: memory only. */
  consumedStorePath?: string;
  /** A store to use instead (tests). */
  consumedStore?: ConsumedStore;
  /** Clock, milliseconds. */
  now?: () => number;
  /** Confirmations a direct transfer needs (default 1: mined). */
  minConfirmations?: number;
  /** Oldest direct transfer accepted, seconds (default 3600). */
  maxTransferAgeSeconds?: number;
  /** validBefore must be at least this far in the future, seconds (default 6). */
  validBeforeMarginSeconds?: number;
  /** How long a settle waits for its receipt before answering settlement_pending (default 30 s). */
  settleTimeoutMs?: number;
  /** RPC request timeout for the default chains (default 10 s). */
  rpcTimeoutMs?: number;
  /**
   * Payees served (verify and settle). Unset or empty: any payee. An open facilitator pays the gas of every eip3009
   * settle, so anyone can move dust between two addresses of their own through it and drain the settlement account
   * (red team X402-05): set this, or a bearer token on the server, before taking public traffic.
   */
  allowedPayTo?: readonly string[];
  /**
   * A contract wallet's signature that fails ERC-1271 is checked once more after this pause (default 1500 ms; 0: never).
   * Omega agent wallets register a payment on chain just before they pay; an RPC node a block behind (load-balanced
   * public RPCs) does not see the registration yet. Seen live on Base, 2026-12-22.
   */
  contractSignatureRecheckMs?: number;
  /** Pause used by the recheck (tests). */
  sleep?: (ms: number) => Promise<void>;
}

export interface Facilitator {
  verify(body: unknown): Promise<VerifyResponse>;
  settle(body: unknown): Promise<SettleResponse>;
  supported(): SupportedResponse;
  /** The settlement account, when it can settle eip3009 payments. */
  readonly settlementAddress: Address | undefined;
  readonly verifyOnly: boolean;
  /** True when consumed direct-transfer hashes survive a restart. */
  readonly persistentConsumedStore: boolean;
  /** True when only allowlisted payees are served. */
  readonly restrictedPayTo: boolean;
  close(): void;
}

export class FacilitatorConfigError extends Error {}

type Check = { ok: true; payer: Address; amount: bigint } | { ok: false; reason: string; message: string; payer?: Address };
const bad = (reason: string, message: string, payer?: Address): Check => ({ ok: false, reason, message, ...(payer ? { payer } : {}) });

const lower = (a: string) => a.toLowerCase();
const topicAddr = (t: Hex | undefined) => (t && t.length === 66 ? ('0x' + t.slice(26)).toLowerCase() : '');
const logValue = (l: LogLite) => (/^0x[0-9a-fA-F]{1,64}$/.test(l.data) ? BigInt(l.data) : 0n);

/** Transfer(from, to, value) logs of `token` in a receipt. */
export function transfersIn(rc: ReceiptLite, token: TokenInfo, from: Address, to: Address): bigint[] {
  return rc.logs
    .filter((l) => lower(l.address) === lower(token.address) && l.topics.length === 3 && lower(l.topics[0] ?? '') === TRANSFER_TOPIC && topicAddr(l.topics[1]) === lower(from) && topicAddr(l.topics[2]) === lower(to))
    .map(logValue);
}

export function createFacilitator(opts: FacilitatorOptions = {}): Facilitator {
  const now = opts.now ?? Date.now;
  const minConf = Math.max(1, Math.floor(opts.minConfirmations ?? 1));
  const maxAge = BigInt(Math.max(60, Math.floor(opts.maxTransferAgeSeconds ?? 3600)));
  const margin = BigInt(Math.max(0, Math.floor(opts.validBeforeMarginSeconds ?? 6)));
  const settleTimeoutMs = opts.settleTimeoutMs ?? 30_000;
  const recheckMs = Math.max(0, Math.floor(opts.contractSignatureRecheckMs ?? 1_500));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const verifyOnly = opts.verifyOnly === true;
  if (opts.settlementKey !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(opts.settlementKey)) throw new FacilitatorConfigError('The settlement key must be 32 bytes of hex (0x…).');
  const account = !verifyOnly && opts.settlementKey ? privateKeyToAccount(opts.settlementKey) : undefined;

  const configured = opts.chains ?? { 8453: {}, 4663: {} };
  for (const k of Object.keys(configured)) if (!CHAIN_IDS.includes(Number(k) as ChainId)) throw new FacilitatorConfigError(`Chain ${k} is not supported (only ${CHAIN_IDS.join(', ')}).`);
  const chains = new Map<ChainId, ChainIO>();
  for (const id of CHAIN_IDS) {
    const c = configured[id];
    if (!c) continue;
    if (c.io) {
      if (c.io.chainId !== id) throw new FacilitatorConfigError(`Chain ${id} was given an io for chain ${c.io.chainId}.`);
      chains.set(id, c.io);
    } else chains.set(id, viemChainIO(id, c.rpcUrl ?? NETWORKS[id].defaultRpcUrl, account, { timeoutMs: opts.rpcTimeoutMs ?? 10_000 }));
  }
  if (!chains.size) throw new FacilitatorConfigError('No chain configured.');
  const canSend = (io: ChainIO) => !verifyOnly && typeof io.sendTransaction === 'function' && io.sender !== undefined;
  const senders = [...chains.values()].filter(canSend).map((io) => io.sender!);
  if (!verifyOnly && senders.length === 0) throw new FacilitatorConfigError('No settlement key: set one, or run verify-only.');
  const settlementAddress = senders[0];

  const consumed = opts.consumedStore ?? createConsumedStore(opts.consumedStorePath);
  /** eip3009 authorizations being settled now, and recently sent (chain:token:from:nonce). */
  const settling = new Set<string>();
  const settled = new Map<string, number>();
  const remember = (k: string) => {
    const t = now();
    settled.set(k, t);
    if (settled.size > 20_000) for (const [key, at] of settled) if (t - at > 15 * 60_000 || settled.size > 20_000) settled.delete(key);
  };

  const nowSec = () => BigInt(Math.floor(now() / 1000));
  const payToAllowed = new Set((opts.allowedPayTo ?? []).map((a) => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new FacilitatorConfigError('Every allowed payTo must be a 20-byte hex address.');
    return lower(a);
  }));

  // ------------------------------------------------------------------------------------------------ eip3009
  function digestOf(req: PaymentRequest, p: Eip3009Payload): Hex {
    const a = p.authorization;
    return hashTypedData({
      domain: { name: req.token.name, version: req.token.version, chainId: req.chainId, verifyingContract: req.token.address },
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      message: { from: a.from, to: a.to, value: a.value, validAfter: a.validAfter, validBefore: a.validBefore, nonce: a.nonce },
    });
  }

  const transferCall = (p: Eip3009Payload): Hex => {
    const a = p.authorization;
    return encodeFunctionData({ abi: EIP3009_ABI, functionName: 'transferWithAuthorization', args: [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, p.signature] });
  };

  async function checkSignature(io: ChainIO, req: PaymentRequest, p: Eip3009Payload): Promise<boolean> {
    const from = p.authorization.from;
    const digest = digestOf(req, p);
    if (p.signature.length === 132 || p.signature.length === 130) {
      try {
        if (lower(await recoverAddress({ hash: digest, signature: p.signature })) === lower(from)) return true;
      } catch {
        // not an ECDSA signature: maybe a contract wallet's
      }
    }
    const code = await io.getCode(from);
    if (!code || code === '0x') return false;
    const erc1271 = async () => {
      try {
        const r = await io.call({ to: from, data: encodeFunctionData({ abi: ERC1271_ABI, functionName: 'isValidSignature', args: [digest, p.signature] }) });
        // An ABI-encoded bytes4: the magic value left-aligned in one 32-byte word, nothing else.
        return r.length === 66 && lower(r) === ERC1271_MAGIC + '0'.repeat(56);
      } catch (e) {
        if (e instanceof CallReverted) return false;
        throw e;
      }
    };
    if (await erc1271()) return true;
    if (recheckMs <= 0) return false;
    await sleep(recheckMs);
    return erc1271();
  }

  async function verifyEip3009(io: ChainIO, req: PaymentRequest & { method: 'eip3009' }): Promise<Check> {
    const p = req.payload;
    const a = p.authorization;
    const t = nowSec();
    if (lower(a.to) !== lower(req.payTo)) return bad('invalid_exact_evm_payload_recipient_mismatch', 'authorization.to is not the payTo of the requirements.', a.from);
    if (a.value !== req.amount) return bad('invalid_exact_evm_payload_authorization_value_mismatch', 'authorization.value must equal the required amount exactly.', a.from);
    if (a.validAfter > t) return bad('invalid_exact_evm_payload_authorization_valid_after', 'The authorization is not valid yet (validAfter is in the future).', a.from);
    if (a.validBefore <= t + margin) return bad('invalid_exact_evm_payload_authorization_valid_before', 'The authorization has expired or expires within seconds (validBefore).', a.from);
    if (lower(a.from) === lower(a.to)) return bad('invalid_payload', 'Payer and payee are the same address.', a.from);
    if (!(await checkSignature(io, req, p))) return bad('invalid_exact_evm_payload_signature', `The signature is not a valid ${req.token.symbol} TransferWithAuthorization by authorization.from on ${NETWORKS[req.chainId].label}.`, a.from);
    // Checked explicitly: USDG does not revert on a used nonce (it emits AuthorizationAlreadyUsed and moves nothing),
    // so the simulation below would not reveal it.
    const used = decodeFunctionResult({ abi: EIP3009_ABI, functionName: 'authorizationState', data: await io.call({ to: req.token.address, data: encodeFunctionData({ abi: EIP3009_ABI, functionName: 'authorizationState', args: [a.from, a.nonce] }) }) });
    if (used) return bad('invalid_transaction_state', 'This authorization nonce was already used or canceled.', a.from);
    const balance = decodeFunctionResult({ abi: EIP3009_ABI, functionName: 'balanceOf', data: await io.call({ to: req.token.address, data: encodeFunctionData({ abi: EIP3009_ABI, functionName: 'balanceOf', args: [a.from] }) }) });
    if (balance < a.value) return bad('insufficient_funds', `The payer holds less ${req.token.symbol} than the payment.`, a.from);
    try {
      await io.call({ to: req.token.address, data: transferCall(p), ...(io.sender ? { from: io.sender } : {}) });
    } catch (e) {
      if (!(e instanceof CallReverted)) throw e;
      const reason = (e.data && REVERT_REASONS[e.data.slice(0, 10).toLowerCase()]) || 'invalid_transaction_state';
      return bad(reason, 'The transfer would fail on chain (simulation reverted).', a.from);
    }
    return { ok: true, payer: a.from, amount: a.value };
  }

  // ------------------------------------------------------------------------------------------------ direct-transfer
  async function verifyDirect(io: ChainIO, req: PaymentRequest & { method: 'direct-transfer' }): Promise<Check> {
    const p: DirectPayload = req.payload;
    if (p.to && lower(p.to) !== lower(req.payTo)) return bad('invalid_exact_evm_payload_recipient_mismatch', 'payload.to is not the payTo of the requirements.', p.from);
    if (p.asset && lower(p.asset) !== lower(req.token.address)) return bad('invalid_payload', 'payload.asset is not the required asset.', p.from);
    if (consumed.has(consumedKey(req.chainId, p.transaction))) return bad('invalid_transaction_state', 'This transaction was already used to pay.', p.from);
    const rc: ReceiptLite | null = await io.getTransactionReceipt(p.transaction);
    if (!rc) return bad('invalid_transaction_state', `Transaction not found on ${NETWORKS[req.chainId].label} (not mined yet, or another chain).`, p.from);
    if (rc.status !== 'success') return bad('invalid_transaction_state', 'The transaction reverted.', p.from);
    const values = transfersIn(rc, req.token, p.from, req.payTo);
    if (!values.length) return bad('invalid_exact_evm_payload_recipient_mismatch', `The transaction has no ${req.token.symbol} transfer from the payer to payTo.`, p.from);
    const value = values.reduce((m, v) => (v > m ? v : m), 0n);
    if (value < req.amount) return bad('invalid_exact_evm_payload_authorization_value_mismatch', 'The transfer is smaller than the required amount.', p.from);
    const head = await io.getBlockNumber();
    if (head - rc.blockNumber + 1n < BigInt(minConf)) return bad('invalid_transaction_state', `The transfer needs ${minConf} confirmations.`, p.from);
    const ts = await io.getBlockTimestamp(rc.blockNumber);
    if (ts + maxAge < nowSec()) return bad('invalid_transaction_state', `The transfer is older than ${maxAge} seconds.`, p.from);
    return { ok: true, payer: p.from, amount: value };
  }

  // ------------------------------------------------------------------------------------------------ entry points
  function prepare(body: unknown): { ok: true; req: PaymentRequest; io: ChainIO } | { ok: false; reason: string; message: string; network?: string; payer?: Address } {
    const parsed = parsePaymentRequest(body);
    if (!parsed.ok) return parsed;
    const io = chains.get(parsed.req.chainId);
    if (!io) return { ok: false, reason: 'invalid_network', message: 'This facilitator does not serve that network.', network: parsed.req.network };
    if (payToAllowed.size && !payToAllowed.has(lower(parsed.req.payTo))) return { ok: false, reason: 'invalid_payment_requirements', message: 'This facilitator does not serve that payTo.', network: parsed.req.network };
    return { ok: true, req: parsed.req, io };
  }

  const check = (io: ChainIO, req: PaymentRequest): Promise<Check> => (req.method === 'eip3009' ? verifyEip3009(io, req) : verifyDirect(io, req));
  const payerOf = (req: PaymentRequest): Address => (req.method === 'eip3009' ? req.payload.authorization.from : req.payload.from);

  async function verify(body: unknown): Promise<VerifyResponse> {
    const pr = prepare(body);
    if (!pr.ok) return { isValid: false, invalidReason: pr.reason, invalidMessage: pr.message, ...(pr.payer ? { payer: pr.payer } : {}) };
    try {
      const r = await check(pr.io, pr.req);
      return r.ok ? { isValid: true, payer: r.payer } : { isValid: false, invalidReason: r.reason, invalidMessage: r.message, ...(r.payer ? { payer: r.payer } : {}) };
    } catch {
      return { isValid: false, invalidReason: 'unexpected_verify_error', invalidMessage: 'The chain could not be read; try again.', payer: payerOf(pr.req) };
    }
  }

  async function settle(body: unknown): Promise<SettleResponse> {
    const pr = prepare(body);
    if (!pr.ok) return { success: false, errorReason: pr.reason, errorMessage: pr.message, transaction: '', network: pr.network ?? '', ...(pr.payer ? { payer: pr.payer } : {}) };
    const { req, io } = pr;
    const payer = payerOf(req);
    const fail = (errorReason: string, errorMessage: string, transaction = ''): SettleResponse => ({ success: false, errorReason, errorMessage, payer, transaction, network: req.network });

    if (req.method === 'direct-transfer') {
      let r: Check;
      try {
        r = await check(io, req);
      } catch {
        return fail('unexpected_settle_error', 'The chain could not be read; try again.');
      }
      if (!r.ok) return fail(r.reason, r.message);
      let added: boolean;
      try {
        added = consumed.add(consumedKey(req.chainId, req.payload.transaction), { network: networkName(req.chainId, 2), payer, payTo: req.payTo, amount: r.amount.toString() });
      } catch {
        return fail('unexpected_settle_error', 'The payment could not be recorded; it was not consumed.');
      }
      if (!added) return fail('invalid_transaction_state', 'This transaction was already used to pay.');
      return { success: true, payer, transaction: req.payload.transaction, network: req.network, amount: r.amount.toString() };
    }

    if (!canSend(io)) return fail('unexpected_settle_error', 'This facilitator runs verify-only: it does not settle eip3009 authorizations. Use direct-transfer.');
    const a = req.payload.authorization;
    const key = `${req.chainId}:${lower(req.token.address)}:${lower(a.from)}:${lower(a.nonce)}`;
    if (settling.has(key)) return fail('invalid_transaction_state', 'This authorization is being settled by another request.');
    if (settled.has(key)) return fail('invalid_transaction_state', 'This authorization was already settled.');
    settling.add(key);
    try {
      let r: Check;
      try {
        r = await check(io, req);
      } catch {
        return fail('unexpected_settle_error', 'The chain could not be read; try again.');
      }
      if (!r.ok) return fail(r.reason, r.message);
      let hash: Hex;
      try {
        hash = await io.sendTransaction!({ to: req.token.address, data: transferCall(req.payload) });
      } catch {
        return fail('unexpected_settle_error', 'The settlement transaction could not be sent.');
      }
      remember(key);
      let rc: ReceiptLite | null;
      try {
        rc = await io.waitForReceipt(hash, settleTimeoutMs);
      } catch {
        rc = null;
      }
      if (!rc) return fail('settlement_pending', 'Sent, but not confirmed yet: check the transaction before retrying.', hash);
      if (rc.status !== 'success') return fail('invalid_transaction_state', 'The settlement transaction reverted.', hash);
      if (!transfersIn(rc, req.token, a.from, req.payTo).some((v) => v === a.value)) return fail('invalid_transaction_state', 'The settlement transaction moved no funds (the authorization was already used).', hash);
      return { success: true, payer, transaction: hash, network: req.network, amount: a.value.toString() };
    } finally {
      settling.delete(key);
    }
  }

  function supported(): SupportedResponse {
    const kinds: SupportedKind[] = [];
    for (const version of [2, 1] as const) {
      for (const [id, io] of chains) {
        const t = NETWORKS[id].token;
        const methods: TransferMethod[] = canSend(io) ? ['eip3009', 'direct-transfer'] : ['direct-transfer'];
        kinds.push({ x402Version: version, scheme: 'exact', network: networkName(id, version), extra: { assetTransferMethods: methods, assets: [{ address: t.address, symbol: t.symbol, decimals: t.decimals, name: t.name, version: t.version }] } });
      }
    }
    return { kinds, extensions: [], signers: settlementAddress ? { 'eip155:*': [settlementAddress] } : {} };
  }

  return {
    verify,
    settle,
    supported,
    settlementAddress,
    verifyOnly: verifyOnly || !settlementAddress,
    persistentConsumedStore: consumed.persistent,
    restrictedPayTo: payToAllowed.size > 0,
    close: () => consumed.close(),
  };
}
