/**
 * EIP-1193 provider for the built-in Omega Wallet, offered to the wallet controller as one more DiscoveredWallet
 * (the `extraWallets` path), so every flow (swap, send, bridge, HoodLock, vault, privacy, rewards) works unchanged.
 *
 * Nothing signs without a click:
 *  - eth_sendTransaction, personal_sign and eth_signTypedData_v4 only RECORD a request (screened with @omega/security,
 *    like the extension's approval window) and wait. Only `decide(id, { approve: true, … })`, called by the approval
 *    sheet's button, signs that one request. Reject, expiry (10 min) or removal answer 4001.
 *  - a request is claimed (pending → signing) before signing, so it can never be signed twice.
 *  - transactions: only on WALLET_SIGN_CHAINS, only from the account this app is connected to, never above the network
 *    fee the user approved, sent through the chain's public RPC after it proved its chain id.
 * Keys never leave the keystore; this module sees a viem account only inside `withAccount` while signing.
 */
import { analyzeTransaction, analyzeTypedData, flattenCalls, isKnownAddress, isUnlimited, type AddressBookEntry, type AnalysisReport, type ContractInfo, type DecodedCall, type TypedDataInput } from '@omega/security';
import { explainRevert, getReadableChain, type DiscoveredWallet, type Eip1193Provider, type Eip1193RequestArgs } from '@omega/chain';
import { decodeFunctionResult, formatUnits, getAddress, isAddress, keccak256, parseAbi, type Hex } from 'viem';
import { createStore, type Store } from '../../lib/store.ts';
import { WalletError, type WebKeystore } from './keystore.ts';
import { RpcError, WalletRpc, fillTx, type FetchLike } from './rpc.ts';
import { rpcOverride } from '../../data/rpcOverride.ts';

/** Chains the built-in wallet signs for: the same list as the extension wallet (Robinhood Chain, its testnet, Ethereum). */
/** 8453 = Base: sends signed here after the same checks as on Robinhood Chain (docs/multichain). */
/**
 * 42161 = Arbitrum One, 10 = OP Mainnet: the next networks. The wallet signs there only what a page offers, and a page
 * offers a write there only where its capability cell is usable (@omega/domain networks.ts, read from the network's
 * deployments file) and the write gate allows it (flows/writeGate.ts).
 */
export const WALLET_SIGN_CHAINS = [4663, 46630, 1, 8453, 42161, 10] as const;
export const DEFAULT_CHAIN = 4663;
export const REQUEST_TTL_MS = 10 * 60_000;
const MAX_CALLDATA_HEX = 2 + 48 * 1024 * 2;
const MAX_PENDING = 5;
/** Lookups by hash after a send got no answer. */
const PROBE_TRIES = 3;
const NOT_ANSWERING = 'The network is not answering, so we cannot tell yet if it went through. Try again in a moment.';

export const BUILTIN_WALLET_UUID = '0e9a0000-0000-4000-8000-0000000b1171';
export const BUILTIN_WALLET_RDNS = 'tech.omegavault.web-wallet';
export const BUILTIN_WALLET_NAME = 'Omega Wallet (built in)';
const ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#111"/><path d="M9 23h4.2v-1.6A6.6 6.6 0 0 1 9.4 15.5 6.6 6.6 0 0 1 16 9a6.6 6.6 0 0 1 6.6 6.5 6.6 6.6 0 0 1-3.8 5.9V23H23" fill="none" stroke="#fff" stroke-width="2"/></svg>')}`;

/** Read-only methods forwarded to the chain's public RPC (the app's flows mostly read through their own clients). */
const READ_METHODS = new Set([
  'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory', 'eth_getBalance', 'eth_getCode', 'eth_getStorageAt',
  'eth_getTransactionCount', 'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getLogs',
]);

export type Severity = 'info' | 'low' | 'medium' | 'high' | 'critical';
export interface Screening {
  verdict: 'ok' | 'caution' | 'high';
  verdictText?: string;
  findings: { code: string; severity: Severity | string; message: string }[];
  decoded?: unknown;
}

/**
 * What a transaction does, decoded for the approval sheet. `action` (a plain word) is set only when `to` is a contract
 * we know; any other call is shown as "Contract call" with its selector.
 */
export interface TxSummary {
  kind: string;
  action: string | null;
  /** Name of `to` when it is a known contract or a listed token. */
  contract: string | null;
  selector: Hex | null;
  /** Token contract of a transfer or permission. */
  token?: `0x${string}`;
  recipient?: `0x${string}`;
  spender?: `0x${string}`;
  /** Base units (decimal string). */
  amount?: string;
  unlimited?: boolean;
  /** setApprovalForAll: true grants, false revokes. */
  approved?: boolean;
}

export interface TokenMeta {
  symbol: string;
  decimals: number;
}

export interface SignRequest {
  id: string;
  method: 'eth_sendTransaction' | 'personal_sign' | 'eth_signTypedData_v4';
  chainId: number;
  account: `0x${string}`;
  tx?: { from: `0x${string}`; to: `0x${string}`; data: Hex; value: string; gas?: string };
  summary?: TxSummary;
  message?: { hex: Hex; utf8: string | null };
  typedData?: TypedDataInput;
  screening: Screening;
  receivedAt: number;
  expiresAt: number;
  status: 'pending' | 'signing';
}

export interface FeeQuote {
  gas: string;
  maxFeePerGas: string;
  maxFeeWei: string;
}

export interface ApprovalState {
  requests: readonly SignRequest[];
  /** The app asked to connect while there is no wallet yet (opens the setup sheet). */
  needsSetup: number;
}

type RpcErr = Error & { code: number };
const rpcErr = (code: number, message: string): RpcErr => Object.assign(new Error(message), { code });

export interface BuiltinWalletOptions {
  keystore: WebKeystore;
  /** RPC endpoint per chain. Default: the first RPC of the chain in the Omega registry (4663: the public RPC). */
  rpcUrls?: Record<number, string>;
  fetch?: FetchLike;
  now?: () => number;
  /** Extra chains to sign for (non-production builds: local anvil). */
  extraChains?: readonly number[];
  /** Wait between lookups after a send got no answer (default 1.5 s). */
  probeDelayMs?: number;
  /** Contracts we know (name + verification): labels the action and feeds the analysis. */
  contractInfo?: (chainId: number, address: `0x${string}`) => ContractInfo | undefined;
  /** Listed tokens (symbol + decimals) by chain; others are read on chain. */
  tokenInfo?: (chainId: number, address: `0x${string}`) => TokenMeta | undefined;
  /** The user's saved addresses (plus the app's known ones). The wallet's own accounts are always included. */
  addressBook?: () => readonly AddressBookEntry[];
}

export interface BuiltinWallet {
  provider: Eip1193Provider;
  approvals: Store<ApprovalState>;
  /** Read-only fee preview for a pending transaction (never touches a key). */
  feeQuote(id: string, fresh?: boolean): Promise<FeeQuote>;
  /** The approval sheet's buttons. Only this signs. */
  /** `landedLate`: the send got no answer, but the lookup by hash found the transaction on the network. */
  decide(id: string, d: { approve: boolean; maxFeeWei?: string }): Promise<{ status: 'approved'; result: string; landedLate?: true } | { status: 'rejected' }>;
  signChains(): number[];
  chainId(): number;
  /** Symbol and decimals of a token (listed tokens first, then read on chain). Null when it cannot be read. */
  tokenMeta(chainId: number, token: `0x${string}`): Promise<TokenMeta | null>;
  discovered(): DiscoveredWallet;
}

const hexId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');

export function screeningOf(rep: AnalysisReport, extra: Screening['findings'] = []): Screening {
  const findings = [...extra, ...rep.findings.map((f) => ({ code: f.category, severity: f.severity, message: `${f.title}. ${f.explanation}` }))];
  const high = findings.some((f) => f.severity === 'high' || f.severity === 'critical');
  const verdict: Screening['verdict'] = high || rep.verdict === 'high_risk' ? 'high' : rep.verdict === 'no_known_risk' && !findings.some((f) => f.severity !== 'info') ? 'ok' : 'caution';
  const decoded = rep.decoded ?? rep.decodedTypedData;
  return { verdict, verdictText: rep.verdictText, findings, ...(decoded ? { decoded: JSON.parse(JSON.stringify(decoded, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))) } : {}) };
}

/** Plain words for functions of contracts we know. */
const ACTION_WORD: Record<string, string> = {
  multicall: 'Swap',
  exactInput: 'Swap',
  exactInputSingle: 'Swap',
  exactOutput: 'Swap',
  exactOutputSingle: 'Swap',
  swap: 'Swap',
  execute: 'Swap',
  approve: 'Spending permission',
  increaseAllowance: 'Spending permission',
  permit: 'Spending permission',
  setApprovalForAll: 'Permission for all tokens',
  transfer: 'Token transfer',
  transferFrom: 'Token transfer',
  withdraw: 'Unwrap WETH',
  deposit: 'Wrap ETH',
};

/** Kinds that hand tokens, or the right to move them, to someone. */
const GIVES = new Set(['erc20_transfer', 'erc20_transfer_from', 'erc20_approve', 'erc20_increase_allowance', 'erc2612_permit', 'set_approval_for_all']);

/** The decoded fields the approval sheet shows. */
export function summarize(decoded: DecodedCall | undefined, data: Hex, known: string | null): TxSummary {
  const selector = data.length >= 10 ? (data.slice(0, 10) as Hex) : null;
  const fn = decoded?.functionName ?? null;
  const kind = data === '0x' ? 'native_transfer' : (decoded?.kind ?? 'unknown');
  const action = data === '0x' ? 'Plain transfer' : known ? (ACTION_WORD[fn ?? ''] ?? fn ?? 'Contract call') : null;
  const out: TxSummary = { kind, action, contract: known, selector };
  if (!decoded || !GIVES.has(decoded.kind)) return out;
  if (decoded.token) out.token = decoded.token;
  if (decoded.recipient) out.recipient = decoded.recipient;
  if (decoded.spender) out.spender = decoded.spender;
  if (decoded.amount !== undefined) {
    out.amount = decoded.amount.toString();
    if (decoded.kind !== 'erc20_transfer' && decoded.kind !== 'erc20_transfer_from') out.unlimited = isUnlimited(decoded.kind, decoded.amount);
  }
  if (decoded.approved !== undefined) out.approved = decoded.approved;
  return out;
}

/**
 * Token transfers and permissions to someone who is not in the address book, not one of your accounts and not a
 * contract we know: at least "Check carefully".
 */
export function counterpartyFindings(addresses: { role: 'recipient' | 'spender'; address: `0x${string}` }[], book: readonly AddressBookEntry[], contractInfo?: (a: `0x${string}`) => ContractInfo | undefined): Screening['findings'] {
  const out: Screening['findings'] = [];
  const seen = new Set<string>();
  for (const { role, address } of addresses) {
    const a = address.toLowerCase() as `0x${string}`;
    if (seen.has(`${role}|${a}`)) continue;
    seen.add(`${role}|${a}`);
    if (isKnownAddress(a, book) || contractInfo?.(a)) continue;
    out.push({ code: role === 'spender' ? 'new_spender' : 'new_recipient', severity: 'medium', message: role === 'spender' ? `New spender. ${a} is not in your address book or known contracts.` : `New recipient. ${a} is not in your address book or known contracts.` });
  }
  return out;
}

function givesTo(decoded: DecodedCall): { role: 'recipient' | 'spender'; address: `0x${string}` }[] {
  const out: { role: 'recipient' | 'spender'; address: `0x${string}` }[] = [];
  for (const n of flattenCalls(decoded)) {
    if (!GIVES.has(n.kind)) continue;
    // A zero allowance or setApprovalForAll(false) takes a permission away.
    if ((n.kind === 'erc20_approve' || n.kind === 'erc2612_permit') && n.amount === 0n) continue;
    if (n.kind === 'set_approval_for_all' && n.approved === false) continue;
    if (n.spender) out.push({ role: 'spender', address: n.spender });
    else if (n.recipient) out.push({ role: 'recipient', address: n.recipient });
  }
  return out;
}

/** 1234567.5 → "1,234,567.5" (exact: from the decimal string, never through a float). */
const group = (x: string) => {
  const [i, f] = x.split('.');
  return `${i!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${f ? `.${f}` : ''}`;
};

/** Amount in the token's own units with its symbol; raw units when the token cannot be read. */
export function tokenAmountText(raw: string, meta: TokenMeta | null | undefined, token?: string): string {
  if (!meta) return `${group(raw)} units${token ? ` of ${token.slice(0, 6)}…${token.slice(-4)}` : ''}`;
  return `${group(formatUnits(BigInt(raw), meta.decimals))}${meta.symbol ? ` ${meta.symbol}` : ''}`;
}

const ERC20_META = parseAbi(['function decimals() view returns (uint8)', 'function symbol() view returns (string)']);

export function createBuiltinWallet(o: BuiltinWalletOptions): BuiltinWallet {
  const ks = o.keystore;
  const now = o.now ?? Date.now;
  const probeDelayMs = o.probeDelayMs ?? 1_500;
  const approvals = createStore<ApprovalState>({ requests: [], needsSetup: 0 });
  const waiters = new Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
  const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
  const rpcs = new Map<number, WalletRpc>();
  let chainId: number = DEFAULT_CHAIN;
  let connected = false;
  let lastAccounts = '';

  const signChains = () => [...WALLET_SIGN_CHAINS, ...(o.extraChains ?? [])];
  const emit = (e: string, ...a: unknown[]) => {
    for (const l of [...(listeners.get(e) ?? [])]) {
      try {
        l(...a);
      } catch {
        /* a listener's error must not break the wallet */
      }
    }
  };
  const rpcFor = (id: number): WalletRpc => {
    if (!signChains().includes(id)) throw new WalletError('invalid_payload', `The wallet does not sign for chain ${id}.`);
    let r = rpcs.get(id);
    if (r) return r;
    const url = o.rpcUrls?.[id] ?? rpcOverride(id) ?? getReadableChain(id)?.rpcUrls[0];
    if (!url) throw new WalletError('internal', `No network endpoint for chain ${id}.`);
    r = new WalletRpc(url, id, o.fetch);
    rpcs.set(id, r);
    return r;
  };

  const ensureLoaded = async () => {
    if (!ks.store.get().loaded) await ks.refresh();
    return ks.store.get();
  };
  const exposed = (): `0x${string}`[] => {
    const v = ks.store.get();
    return connected && v.exists && v.selected ? [v.selected.toLowerCase() as `0x${string}`] : [];
  };

  // Account changes in the keystore (select, remove) become accountsChanged for the app.
  ks.store.subscribe(() => {
    const now = exposed().join();
    if (now === lastAccounts) return;
    lastAccounts = now;
    if (!ks.store.get().exists && connected) {
      connected = false;
      lastAccounts = '';
      // Removing the wallet answers every waiting request.
      for (const r of approvals.get().requests) settle(r.id, { error: rpcErr(4001, 'The wallet was removed.') });
      emit('accountsChanged', []);
      emit('disconnect', rpcErr(4900, 'The wallet was removed.'));
      return;
    }
    emit('accountsChanged', exposed());
  });

  const setRequests = (f: (l: readonly SignRequest[]) => readonly SignRequest[]) => approvals.set((s) => ({ ...s, requests: f(s.requests) }));

  function settle(id: string, out: { result?: unknown; error?: unknown }) {
    const w = waiters.get(id);
    lastSent.delete(id);
    setRequests((l) => l.filter((r) => r.id !== id));
    if (!w) return;
    waiters.delete(id);
    clearTimeout(w.timer);
    if (out.error) w.reject(out.error);
    else w.resolve(out.result);
  }

  async function book(): Promise<AddressBookEntry[]> {
    let extra: readonly AddressBookEntry[] = [];
    try {
      extra = o.addressBook?.() ?? [];
    } catch {
      extra = [];
    }
    return [...ks.store.get().accounts.map((a) => ({ address: a.address as `0x${string}`, label: `Your account (${a.label})`, source: 'user' as const })), ...extra];
  }
  /** A contract we know, or a listed token: the only `to` addresses that get a plain action word. */
  const knownName = (cid: number, a: `0x${string}`): string | null => o.contractInfo?.(cid, a)?.name ?? o.tokenInfo?.(cid, a)?.symbol ?? null;
  const infoOn = (cid: number) => (o.contractInfo ? (a: `0x${string}`) => o.contractInfo!(cid, a) : undefined);

  async function build(method: SignRequest['method'], params: unknown[]): Promise<Omit<SignRequest, 'id' | 'receivedAt' | 'expiresAt' | 'status'>> {
    const accounts = exposed();
    if (!accounts.length) throw rpcErr(4100, 'Connect the Omega Wallet first.');
    if (!signChains().includes(chainId)) throw rpcErr(4901, 'The Omega Wallet does not sign on this network.');
    const isConnected = (a: unknown) => (typeof a === 'string' ? accounts.find((x) => x === a.toLowerCase()) : undefined);
    const t = now();
    if (method === 'eth_sendTransaction') {
      const tx = params[0] as Record<string, unknown> | undefined;
      if (!tx || typeof tx !== 'object') throw rpcErr(-32602, 'Missing transaction.');
      const from = tx.from === undefined ? accounts[0] : isConnected(tx.from);
      if (!from) throw rpcErr(4100, 'That account is not connected.');
      if (typeof tx.to !== 'string' || !isAddress(tx.to, { strict: false })) throw rpcErr(-32602, 'Contract deployment and missing recipients are not supported by the built-in wallet.');
      const data = tx.data ?? tx.input ?? '0x';
      if (typeof data !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(data) || data.length > MAX_CALLDATA_HEX) throw rpcErr(-32602, 'Bad transaction data.');
      const q = (v: unknown): bigint | undefined | null => {
        if (v === undefined || v === null) return undefined;
        if (typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v)) return BigInt(v);
        if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
        return null;
      };
      const value = q(tx.value);
      const gas = q(tx.gas ?? tx.gasLimit);
      const cid = q(tx.chainId);
      if (value === null || gas === null || cid === null) throw rpcErr(-32602, 'Bad quantity.');
      if (cid !== undefined && Number(cid) !== chainId) throw rpcErr(-32602, `The transaction is for chain ${cid}, the wallet is on chain ${chainId}.`);
      const to = getAddress(tx.to);
      const toLc = to.toLowerCase() as `0x${string}`;
      const ab = await book();
      const info = infoOn(chainId);
      const rep = analyzeTransaction({ from, to: toLc, data: data as Hex, value: value ?? 0n }, { chainId, addressBook: ab, now: t, ...(info ? { contractInfo: info } : {}) });
      const extra = rep.decoded ? counterpartyFindings(givesTo(rep.decoded), ab, info) : [];
      const summary = summarize(rep.decoded, data.toLowerCase() as Hex, knownName(chainId, toLc));
      return { method, chainId, account: from, tx: { from, to, data: data.toLowerCase() as Hex, value: (value ?? 0n).toString(), ...(gas !== undefined ? { gas: gas.toString() } : {}) }, summary, screening: screeningOf(rep, extra) };
    }
    if (method === 'personal_sign') {
      let [msg, addr] = params as [unknown, unknown];
      if (typeof msg === 'string' && isAddress(msg) && !(typeof addr === 'string' && isAddress(addr))) [msg, addr] = [addr, msg];
      const account = isConnected(addr);
      if (!account) throw rpcErr(4100, 'That account is not connected.');
      if (typeof msg !== 'string' || msg.length > 32_768) throw rpcErr(-32602, 'Bad message.');
      const bytes = /^0x([0-9a-fA-F]{2})*$/.test(msg) ? Uint8Array.from(msg.slice(2).match(/../g) ?? [], (h) => parseInt(h, 16)) : new TextEncoder().encode(msg);
      let utf8: string | null = null;
      try {
        utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (/[\u0000-\u0008\u000e-\u001f]/.test(utf8)) utf8 = null;
      } catch {
        utf8 = null;
      }
      const hex = `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}` as Hex;
      const findings: Screening['findings'] = [];
      if (bytes.length === 32 && utf8 === null) findings.push({ code: 'blind_hash', severity: 'high', message: 'This is a raw 32-byte hash. You cannot see what it authorizes; it could approve a transaction or a token permit. Reject unless you know exactly what it is.' });
      const siwe = utf8?.match(/(?:^|\s)(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)?(\S+) wants you to sign in with your Ethereum account/);
      if (siwe) {
        const host = typeof location !== 'undefined' ? location.host : '';
        if (siwe[1] !== host) findings.push({ code: 'siwe_domain_mismatch', severity: 'high', message: `This sign-in message is for ${siwe[1]}, not for ${host || 'this app'}. Signing in to another site from here is a phishing pattern.` });
        else findings.push({ code: 'siwe', severity: 'info', message: 'Sign-in message for this app. It does not move funds.' });
      }
      if (!findings.length) findings.push({ code: 'message', severity: 'info', message: 'A plain message signature. It does not send a transaction, but it can be shown to others as proof that you signed it.' });
      return { method, chainId, account, message: { hex, utf8 }, screening: { verdict: findings.some((f) => f.severity === 'high') ? 'high' : 'ok', findings } };
    }
    const account = isConnected(params[0]);
    if (!account) throw rpcErr(4100, 'That account is not connected.');
    let td: unknown = params[1];
    if (typeof td === 'string') {
      if (td.length > 65_536) throw rpcErr(-32602, 'Typed data too large.');
      try {
        td = JSON.parse(td);
      } catch {
        throw rpcErr(-32602, 'Typed data is not valid JSON.');
      }
    }
    const t2 = td as TypedDataInput | undefined;
    if (!t2 || typeof t2 !== 'object' || typeof t2.primaryType !== 'string' || !t2.types || typeof t2.types !== 'object' || !t2.domain || typeof t2.domain !== 'object' || !t2.message || typeof t2.message !== 'object') throw rpcErr(-32602, 'Typed data needs domain, types, primaryType and message.');
    if (!Object.hasOwn(t2.types, t2.primaryType)) throw rpcErr(-32602, 'primaryType is not declared in types.');
    if (t2.domain.chainId !== undefined && Number(t2.domain.chainId) !== chainId) throw rpcErr(-32602, `The typed data is for chain ${String(t2.domain.chainId)}, the wallet is on chain ${chainId}.`);
    let rep: AnalysisReport;
    const ab = await book();
    try {
      const info = infoOn(chainId);
      rep = analyzeTypedData(t2, { chainId, addressBook: ab, now: t, ...(info ? { contractInfo: info } : {}) });
    } catch {
      throw rpcErr(-32602, 'The typed data could not be analyzed.');
    }
    const permits = (rep.decodedTypedData?.approvals ?? []).filter((a) => a.amount !== 0n).map((a) => ({ role: 'spender' as const, address: a.spender }));
    return { method, chainId, account, typedData: t2, screening: screeningOf(rep, counterpartyFindings(permits, ab, infoOn(chainId))) };
  }

  async function ask(method: SignRequest['method'], params: unknown[]): Promise<unknown> {
    const req = await build(method, params);
    if (approvals.get().requests.length >= MAX_PENDING) throw rpcErr(4001, 'Too many requests are waiting. Answer the ones already open.');
    const t = now();
    const r: SignRequest = { ...req, id: `ow_${hexId()}`, receivedAt: t, expiresAt: t + REQUEST_TTL_MS, status: 'pending' };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(r.id, { error: rpcErr(4001, 'The request expired before it was approved.') }), REQUEST_TTL_MS);
      waiters.set(r.id, { resolve, reject, timer });
      setRequests((l) => [...l, r]);
      // Start the network-fee read now, while the approval sheet opens, so "Approve and send" is ready at once.
      if (r.tx) void prefetchFee(r).catch(() => undefined);
    });
  }

  async function request(args: Eip1193RequestArgs): Promise<unknown> {
    const method = args.method;
    const params = Array.isArray(args.params) ? args.params : [];
    switch (method) {
      case 'eth_chainId':
        return `0x${chainId.toString(16)}`;
      case 'net_version':
        return String(chainId);
      case 'eth_accounts':
        await ensureLoaded();
        return exposed();
      case 'eth_requestAccounts': {
        const v = await ensureLoaded();
        if (!v.exists) {
          approvals.set((s) => ({ ...s, needsSetup: s.needsSetup + 1 }));
          throw rpcErr(4001, 'Create or import a wallet first.');
        }
        connected = true;
        lastAccounts = exposed().join();
        return exposed();
      }
      case 'wallet_switchEthereumChain': {
        const want = (params[0] as { chainId?: unknown } | undefined)?.chainId;
        const id = typeof want === 'string' && /^0x[0-9a-fA-F]{1,8}$/.test(want) ? Number(BigInt(want)) : NaN;
        if (!signChains().includes(id)) throw rpcErr(4902, 'The Omega Wallet does not support this network.');
        if (id !== chainId) {
          chainId = id;
          emit('chainChanged', `0x${id.toString(16)}`);
        }
        return null;
      }
      case 'wallet_addEthereumChain': {
        const id = Number(BigInt(String((params[0] as { chainId?: unknown } | undefined)?.chainId ?? '0x0')));
        if (!signChains().includes(id)) throw rpcErr(4200, 'The Omega Wallet does not add networks.');
        return null;
      }
      case 'eth_sendTransaction':
      case 'personal_sign':
      case 'eth_signTypedData_v4':
        return ask(method, params);
      default:
        if (READ_METHODS.has(method)) {
          try {
            return await rpcFor(chainId).call(method, params);
          } catch (e) {
            if (e instanceof RpcError) throw Object.assign(rpcErr(e.rpcCode, e.message), e.data !== undefined ? { data: e.data } : {});
            throw rpcErr(-32603, (e as Error).message);
          }
        }
        throw rpcErr(4200, `The Omega Wallet does not support ${method.slice(0, 64)}.`);
    }
  }

  const provider: Eip1193Provider = {
    request,
    on(e, l) {
      let s = listeners.get(e);
      if (!s) listeners.set(e, (s = new Set()));
      s.add(l);
    },
    removeListener(e, l) {
      listeners.get(e)?.delete(l);
    },
  };

  /** Fee previews per request, reused for 15 s (read-only; the signing path always fills the transaction again). */
  const feeCache = new Map<string, { at: number; p: Promise<FeeQuote> }>();
  function prefetchFee(r: SignRequest, force = false): Promise<FeeQuote> {
    const hit = feeCache.get(r.id);
    if (hit && !force && now() - hit.at < 15_000) return hit.p;
    const p = fillTx(rpcFor(r.chainId), { from: r.tx!.from, to: r.tx!.to, data: r.tx!.data, value: BigInt(r.tx!.value), ...(r.tx!.gas ? { gas: BigInt(r.tx!.gas) } : {}) }).then((f) => ({
      gas: f.gas.toString(),
      maxFeePerGas: f.maxFeePerGas.toString(),
      maxFeeWei: (f.gas * f.maxFeePerGas).toString(),
    }));
    feeCache.set(r.id, { at: now(), p });
    p.catch(() => {
      if (feeCache.get(r.id)?.p === p) feeCache.delete(r.id);
    });
    // Forget it with the request.
    if (feeCache.size > 20) for (const k of [...feeCache.keys()].slice(0, feeCache.size - 20)) feeCache.delete(k);
    return p;
  }

  /** The last transaction signed for each request (hash and nonce), so a retry after "no answer" can see if it landed. */
  const lastSent = new Map<string, { hash: Hex; nonce: number }>();

  /**
   * After a send got no answer: did the signed transaction reach the network? Looks it up by its hash, and at the
   * account's mined nonce, a few times (it may still be on its way).
   *  - 'sent': the network has it (pending or mined).
   *  - 'not_sent': the network answered and does not have it, or its nonce was used by another transaction, so it
   *    can never land. A retry signs again at the account's next nonce.
   *  - 'unknown': the network still does not answer.
   */
  async function whereIsIt(rpc: WalletRpc, hash: Hex, from: string, nonce: number, tries = PROBE_TRIES): Promise<'sent' | 'not_sent' | 'unknown'> {
    let answered = false;
    for (let i = 0; i < tries; i++) {
      if (i) await new Promise((r) => setTimeout(r, probeDelayMs));
      try {
        if (await rpc.call('eth_getTransactionByHash', [hash])) return 'sent';
        const mined = BigInt(await rpc.call<string>('eth_getTransactionCount', [from, 'latest']));
        if (mined > BigInt(nonce)) return (await rpc.call('eth_getTransactionReceipt', [hash])) ? 'sent' : 'not_sent';
        answered = true;
      } catch {
        /* still no answer; look again */
      }
    }
    return answered ? 'not_sent' : 'unknown';
  }

  async function signAndSend(r: SignRequest, maxFeeWei: bigint): Promise<{ hash: Hex; landedLate?: true }> {
    const tx = r.tx!;
    const rpc = rpcFor(r.chainId);
    // A retry after "no answer": if the first one landed after all, that is the answer. Never sign a second one.
    const prev = lastSent.get(r.id);
    if (prev) {
      const where = await whereIsIt(rpc, prev.hash, tx.from, prev.nonce, 1);
      if (where === 'sent') return { hash: prev.hash, landedLate: true };
      if (where === 'unknown') throw new WalletError('conflict', NOT_ANSWERING, `Transaction ${prev.hash}`);
    }
    const f = await fillTx(rpc, { from: tx.from, to: tx.to, data: tx.data, value: BigInt(tx.value), ...(tx.gas ? { gas: BigInt(tx.gas) } : {}) });
    if (f.gas * f.maxFeePerGas > maxFeeWei) throw new WalletError('conflict', 'Network fees rose above the maximum you approved. Nothing was sent. Check the new fee and approve again.');
    const raw = await ks.withAccount(tx.from, (acct) =>
      acct.signTransaction({ type: 'eip1559', chainId: r.chainId, nonce: f.nonce, to: getAddress(tx.to), data: tx.data, value: BigInt(tx.value), gas: f.gas, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas }),
    );
    const hash = keccak256(raw);
    lastSent.set(r.id, { hash, nonce: f.nonce });
    try {
      await rpc.call('eth_sendRawTransaction', [raw]);
    } catch (e) {
      if (e instanceof RpcError && /already known|known transaction/i.test(e.message)) return { hash };
      if (e instanceof RpcError) {
        // "nonce too low" can mean this very transaction already landed (an earlier send that got no answer).
        if (/nonce too low/i.test(e.message) && (await whereIsIt(rpc, hash, tx.from, f.nonce)) === 'sent') return { hash };
        const t = explainRevert(e);
        throw new WalletError('conflict', t?.message ?? 'The network refused this transaction. Nothing was sent.', t?.detail ?? e.message);
      }
      // No answer: the signed transaction may or may not have reached the network. Ask the network by its hash.
      const where = await whereIsIt(rpc, hash, tx.from, f.nonce);
      if (where === 'sent') return { hash, landedLate: true }; // It went through: the app tracks it to confirmed.
      if (where === 'not_sent') throw new WalletError('conflict', 'Nothing was sent. You can try again.');
      // Still no answer. The request stays open; approving again first checks this transaction, so it never goes twice.
      throw new WalletError('conflict', NOT_ANSWERING, `Transaction ${hash}`);
    }
    return { hash };
  }

  /** Token symbol + decimals: listed first, else read on chain (cached; a failed read is retried next time). */
  const metaCache = new Map<string, Promise<TokenMeta | null>>();
  function tokenMeta(cid: number, token: `0x${string}`): Promise<TokenMeta | null> {
    const listed = o.tokenInfo?.(cid, token.toLowerCase() as `0x${string}`);
    if (listed) return Promise.resolve(listed);
    const key = `${cid}:${token.toLowerCase()}`;
    const hit = metaCache.get(key);
    if (hit) return hit;
    const read = async (): Promise<TokenMeta | null> => {
      const rpc = rpcFor(cid);
      const call = (fn: 'decimals' | 'symbol') => rpc.call<Hex>('eth_call', [{ to: token, data: fn === 'decimals' ? '0x313ce567' : '0x95d89b41' }, 'latest']);
      const [d, s] = await Promise.all([call('decimals'), call('symbol').catch(() => '0x' as Hex)]);
      const decimals = Number(decodeFunctionResult({ abi: ERC20_META, functionName: 'decimals', data: d }));
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
      let symbol = '';
      try {
        symbol = String(decodeFunctionResult({ abi: ERC20_META, functionName: 'symbol', data: s }));
      } catch {
        symbol = '';
      }
      // A token picks its own symbol: keep it short and printable.
      symbol = symbol.replace(/[^\x20-\x7e]/g, '').trim().slice(0, 12);
      return { symbol, decimals };
    };
    const p = read().catch(() => null);
    metaCache.set(key, p);
    void p.then((m) => {
      if (!m) metaCache.delete(key);
    });
    return p;
  }

  return {
    provider,
    approvals,
    signChains,
    tokenMeta,
    chainId: () => chainId,
    async feeQuote(id, fresh) {
      const r = approvals.get().requests.find((x) => x.id === id);
      if (!r?.tx) throw new WalletError('not_found', 'That transaction request is no longer waiting.');
      return prefetchFee(r, fresh === true);
    },
    async decide(id, d) {
      const r = approvals.get().requests.find((x) => x.id === id);
      if (!r) throw new WalletError('not_found', 'That request is no longer waiting.');
      if (r.status !== 'pending') throw new WalletError('conflict', 'That request is already being signed.');
      if (!d.approve) {
        settle(id, { error: rpcErr(4001, 'User rejected the request') });
        return { status: 'rejected' };
      }
      if (now() >= r.expiresAt) {
        settle(id, { error: rpcErr(4001, 'The request expired before it was approved.') });
        throw new WalletError('conflict', 'This request expired. Start again from the app.');
      }
      if (r.method === 'eth_sendTransaction' && (d.maxFeeWei === undefined || !/^\d{1,40}$/.test(d.maxFeeWei))) throw new WalletError('invalid_payload', 'Approve a maximum network fee for this transaction.');
      if (!ks.isUnlocked()) throw new WalletError('locked', 'The wallet is locked. Unlock it, then approve again.');
      if (!exposed().includes(r.account)) {
        settle(id, { error: rpcErr(4100, 'The account is no longer connected.') });
        throw new WalletError('conflict', 'That account is no longer the connected one.');
      }
      // Claim: pending → signing. A second click sees "signing" and stops.
      setRequests((l) => l.map((x) => (x.id === id ? { ...x, status: 'signing' } : x)));
      try {
        let result: string;
        let landedLate = false;
        if (r.method === 'personal_sign') {
          result = await ks.withAccount(r.account, (a) => a.signMessage({ message: { raw: r.message!.hex } }));
        } else if (r.method === 'eth_signTypedData_v4') {
          const t = r.typedData!;
          const { EIP712Domain: _d, ...types } = t.types as Record<string, { name: string; type: string }[]>;
          result = await ks.withAccount(r.account, (a) => a.signTypedData({ domain: t.domain as never, types, primaryType: t.primaryType, message: t.message } as never));
        } else {
          const sent = await signAndSend(r, BigInt(d.maxFeeWei!));
          result = sent.hash;
          landedLate = !!sent.landedLate;
        }
        settle(id, { result });
        return landedLate ? { status: 'approved', result, landedLate: true } : { status: 'approved', result };
      } catch (e) {
        // A fee that rose, a locked wallet or a refused send: the request stays open so the user can retry or reject.
        if (e instanceof WalletError && (e.code === 'conflict' || e.code === 'locked' || e.code === 'internal')) {
          setRequests((l) => l.map((x) => (x.id === id ? { ...x, status: 'pending' } : x)));
          throw e;
        }
        settle(id, { error: rpcErr(-32603, e instanceof Error ? e.message.slice(0, 200) : 'Signing failed.') });
        throw e instanceof WalletError ? e : new WalletError('internal', 'Signing failed.');
      }
    },
    discovered: () => ({ info: { uuid: BUILTIN_WALLET_UUID, name: BUILTIN_WALLET_NAME, icon: ICON, rdns: BUILTIN_WALLET_RDNS }, provider, duplicateRdns: false, announcedAt: 0 }),
  };
}
