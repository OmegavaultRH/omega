/**
 * Wallet message handlers: internal `wallet.*`, `walletRequest.*`, `jobs.signLocal`, and the dApp provider's content
 * requests (`dapp.rpc`, `dapp.poll`).
 *
 * Nothing is signed unless the user approved it in an extension window:
 *  - extension flows: a job must be `authorizing` (the reviewed digest matched) and its stored transaction must still
 *    match the reviewed material; `jobs.signLocal` then signs and broadcasts it.
 *  - dApps: `dapp.rpc` only RECORDS a request and opens `dashboard.html#/approve/<id>`. Only `walletRequest.decide`
 *    (internal channel = extension pages only) can sign, and only for that request. The page collects the result with
 *    `dapp.poll`, which answers only the origin + tab that created the request.
 *  - a request claimed for signing is marked `signing` first, so two decides (or a decide after a worker restart)
 *    can never sign twice. A request stuck in `signing` after a worker death fails closed.
 */
import { analyzeTransaction, analyzeTypedData, type AddressBookEntry, type AnalysisReport, type TypedDataInput } from '@omega/security';
import { stealthKeysFromWalletSignature, stealthKeysTypedData, viewerOf, wipe, wipeStealthKeys } from '@omega/crypto';
import { materialDigest } from '@omega/domain';
import { bytesToHex, getAddress, isAddress, keccak256, type Hex } from 'viem';
import type { BackgroundApp } from './app.ts';
import { MAX_CALLDATA_HEX, WALLET_REQUEST_TTL_MS, WALLET_RESULT_TTL_MS, WALLET_SIGN_CHAINS } from '../shared/constants.ts';
import { MessageError, type PayloadOf, type RequestType } from '../shared/messages.ts';
import { checkOrigin } from '../shared/phishing.ts';
import type { SenderInfo } from '../shared/sender.ts';
import { JobsSchema, KEYS, ProfileSchema, SettingsSchema, WALLET_KEYS, WalletConnectionsSchema, WalletRequestsSchema, WalletSigningSchema, type WalletRequestRecord, type WcVia } from '../shared/store.ts';
import { WalletStore } from '../shared/wallet.ts';
import { RpcError, WalletRpc, dataFee, fillTx, type FetchLike } from '../shared/walletRpc.ts';
import { remoteJobChains, rpcUrlFor } from '../shared/baseNetwork.ts';

export const WALLET_INTERNAL_TYPES: ReadonlySet<RequestType> = new Set<RequestType>([
  'wallet.create', 'wallet.import', 'wallet.unlock', 'wallet.lock', 'wallet.revealPhrase', 'wallet.backupVerify', 'wallet.addAccount', 'wallet.importKey',
  'wallet.selectAccount', 'wallet.renameAccount', 'wallet.remove', 'wallet.stealthKeys', 'wallet.connections.list', 'wallet.connections.revoke', 'walletRequest.get', 'walletRequest.decide', 'jobs.signLocal', 'wallet.feeQuote',
  'dapp.rpc', 'dapp.poll', 'wc.pair', 'wc.sessions', 'wc.disconnect',
]);

export interface WalletOptions {
  /** Override RPC endpoints per chain (tests, local anvil). */
  rpcUrls?: Record<number, string>;
  fetch?: FetchLike;
  /** How long `dapp.poll` waits for a decision before answering `pending` (long poll). Default 20 s. */
  pollWaitMs?: number;
}

type RpcOut = { result: unknown } | { pending: string } | { rpcError: { code: number; message: string } };
type RpcErrOut = { rpcError: { code: number; message: string } };
const rpcErr = (code: number, message: string): RpcErrOut => ({ rpcError: { code, message } });
const SIGNING_STALE_MS = 2 * 60_000;
const MAX_PENDING_PER_ORIGIN = 5;
const MAX_PENDING_TOTAL = 20;
const hexId = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');

export class WalletService {
  readonly store: WalletStore;
  private readonly rpcs = new Map<number, WalletRpc>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly signingJobs = new Set<string>();

  constructor(private readonly app: BackgroundApp, private readonly o: WalletOptions & { kdf?: import('@omega/crypto').KdfParams; allowWeakKdf?: boolean } = {}) {
    this.store = new WalletStore({ local: app.local, session: app.session, alarms: app.env.alarms, now: app.env.now, ...(o.kdf ? { kdf: o.kdf } : {}), ...(o.allowWeakKdf ? { allowWeakKdf: true } : {}) });
  }

  private now() {
    return this.app.env.now();
  }

  // ------------------------------------------------------------------ chains / rpc
  /** Chains websites and WalletConnect apps may use (Robinhood Chain, its testnet, Ethereum; 31337 in dev builds). */
  signChains(): number[] {
    const dev = this.app.env.build.flavour === 'dev';
    const local = dev && (this.o.rpcUrls?.[31337] ?? this.app.env.build.devRpcUrl) ? [31337] : [];
    return [...WALLET_SIGN_CHAINS, ...local];
  }

  /**
   * Chains the extension's OWN reviewed jobs may be signed on: the dApp chains plus Base where this build offers Base
   * sends or swaps (capability matrix, src/shared/baseNetwork.ts). Websites never get Base: their requests are checked
   * against signChains().
   */
  jobChains(): number[] {
    // Base and the next networks (Arbitrum One, OP Mainnet, Ethereum) where this build offers their sends or swaps.
    return [...new Set([...this.signChains(), ...remoteJobChains(this.app.env.build.flavour)])];
  }

  private rpcFor(chainId: number): WalletRpc {
    if (!this.jobChains().includes(chainId)) throw new MessageError('invalid_payload', `the wallet does not sign for chain ${chainId}`);
    let r = this.rpcs.get(chainId);
    if (r) return r;
    const url = this.o.rpcUrls?.[chainId] ?? (chainId === 31337 ? this.app.env.build.devRpcUrl : rpcUrlFor(chainId, this.app.env.build));
    if (!url) throw new MessageError('unavailable', `no network endpoint for chain ${chainId}`);
    r = new WalletRpc(url, chainId, this.o.fetch);
    this.rpcs.set(chainId, r);
    return r;
  }

  /**
   * Fill, sign and broadcast. `marker(raw, hash)` is called after signing and BEFORE broadcasting so a caller can
   * persist the hash (a retry then re-broadcasts the same bytes instead of signing a second transaction).
   */
  private async signAndSend(chainId: number, from: string, tx: { to: string; data: string; value: bigint; gas?: bigint }, maxFeeWei: bigint, marker?: (raw: Hex, hash: Hex) => Promise<void>): Promise<Hex> {
    const rpc = this.rpcFor(chainId);
    const f = await fillTx(rpc, { from, ...tx });
    // The user approved a maximum network fee (gas × maxFeePerGas, plus the data fee on OP Stack chains such as Base).
    // Never sign above it (red team EXT-10).
    const l1 = await dataFee(rpc, tx, f);
    if (f.gas * f.maxFeePerGas + l1 > maxFeeWei) throw new MessageError('conflict', 'network fees rose above the maximum you approved; nothing was sent. Check the new fee and approve again');
    const raw = await this.store.withAccount(from, (acct) =>
      acct.signTransaction({ type: 'eip1559', chainId, nonce: f.nonce, to: getAddress(tx.to), data: tx.data as Hex, value: tx.value, gas: f.gas, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas }),
    );
    const hash = keccak256(raw);
    if (marker) await marker(raw, hash);
    await this.broadcast(rpc, raw);
    return hash;
  }

  private async broadcast(rpc: WalletRpc, raw: Hex): Promise<void> {
    try {
      await rpc.call('eth_sendRawTransaction', [raw]);
    } catch (e) {
      if (e instanceof RpcError && /already known|known transaction|nonce too low/i.test(e.message)) return; // same bytes already in the pool / mined
      if (e instanceof RpcError) throw new MessageError('conflict', `the network refused the transaction: ${e.message}`);
      throw e;
    }
  }

  // ------------------------------------------------------------------ snapshot
  async snapshotPart() {
    const [wallet, reqs, conns] = await Promise.all([this.store.view(), this.requests(), this.app.local.readOr(WALLET_KEYS.connections, WalletConnectionsSchema)]);
    return {
      wallet,
      walletChains: this.signChains(),
      walletRequests: reqs.filter((r) => r.status === 'pending').map((r) => ({ id: r.id, origin: r.origin, method: r.method, receivedAt: r.receivedAt, expiresAt: r.expiresAt, ...(r.via ? { via: r.via.kind, app: r.via.peer.name } : {}) })),
      connections: conns.connections.map((c) => ({ origin: c.origin, accounts: c.accounts, grantedAt: c.grantedAt, ...(c.chainId ? { chainId: c.chainId } : {}) })),
      walletConnect: await this.app.wc.view(),
    };
  }

  // ------------------------------------------------------------------ requests store (storage.session)
  private sweep(list: WalletRequestRecord[]): WalletRequestRecord[] {
    const t = this.now();
    return list
      .map((r) => {
        if (r.status === 'pending' && t >= r.expiresAt) return { ...r, status: 'expired' as const, error: { code: 4001, message: 'The request expired before it was approved' }, finishedAt: t };
        if (r.status === 'signing' && t - (r.finishedAt ?? r.receivedAt) >= SIGNING_STALE_MS) return { ...r, status: 'failed' as const, error: { code: 4900, message: 'Omega stopped while signing; check your activity before retrying' }, finishedAt: t };
        return r;
      })
      .filter((r) => r.status === 'pending' || r.status === 'signing' || t - (r.finishedAt ?? r.expiresAt) < WALLET_RESULT_TTL_MS);
  }

  async requests(): Promise<WalletRequestRecord[]> {
    if (!(await this.app.session.hasRaw(WALLET_KEYS.requests))) return [];
    return this.app.session.update(WALLET_KEYS.requests, WalletRequestsSchema, (cur) => {
      const requests = this.sweep(cur.requests);
      return { next: { requests }, result: requests };
    });
  }

  private async updateRequest<R>(id: string, fn: (r: WalletRequestRecord) => { next: WalletRequestRecord; result: R }): Promise<R> {
    const out = await this.app.session.update(WALLET_KEYS.requests, WalletRequestsSchema, (cur) => {
      const requests = this.sweep(cur.requests);
      const r = requests.find((x) => x.id === id);
      if (!r) throw new MessageError('not_found', 'request not found');
      const { next, result } = fn(r);
      return { next: { requests: requests.map((x) => (x.id === id ? next : x)) }, result };
    });
    this.notify(id);
    return out;
  }

  private notify(id: string) {
    const w = this.waiters.get(id);
    if (!w) return;
    this.waiters.delete(id);
    for (const f of w) f();
  }

  private finish(id: string, status: 'approved' | 'rejected' | 'failed', out: { result?: unknown; error?: { code: number; message: string } }) {
    return this.updateRequest(id, (r) => ({ next: { ...r, status, ...(out.result !== undefined ? { result: out.result } : {}), ...(out.error ? { error: out.error } : {}), finishedAt: this.now() }, result: undefined }));
  }

  // ------------------------------------------------------------------ connections
  private async connections() {
    return (await this.app.local.readOr(WALLET_KEYS.connections, WalletConnectionsSchema)).connections;
  }

  async connectionFor(origin: string) {
    return (await this.connections()).find((c) => c.origin === origin);
  }

  async dropConnection(origin: string): Promise<void> {
    await this.app.local.update(WALLET_KEYS.connections, WalletConnectionsSchema, (cur) => ({ next: { connections: cur.connections.filter((c) => c.origin !== origin) }, result: undefined }));
  }

  private async chainFor(origin: string): Promise<number> {
    const c = await this.connectionFor(origin);
    if (c?.chainId && this.signChains().includes(c.chainId)) return c.chainId;
    // The extension's own network choice, unless websites cannot use it (Base): then Robinhood Chain.
    const own = (await this.app.local.readOr(KEYS.profile, ProfileSchema)).chainId;
    return this.signChains().includes(own) ? own : 4663;
  }

  private async connectedAccounts(origin: string): Promise<string[]> {
    const [c, rec] = await Promise.all([this.connectionFor(origin), this.store.record()]);
    if (!c || !rec) return [];
    const own = new Set(rec.accounts.map((a) => a.address.toLowerCase()));
    return c.accounts.filter((a) => own.has(a.toLowerCase()));
  }

  private async idleMs() {
    return (await this.app.local.readOr(KEYS.settings, SettingsSchema)).idleLockMinutes * 60_000;
  }

  /** Point the existing read/review flows (which use profile.watch as `from`) at a wallet account. */
  private async setWatch(address: string, label: string) {
    await this.app.local.update(KEYS.profile, ProfileSchema, (cur) => ({ next: { ...cur, demo: false, watch: { address: getAddress(address), label: label.slice(0, 40), addedAt: this.now() } }, result: undefined }));
  }

  private async accountsView() {
    return (await this.store.view())?.accounts ?? [];
  }

  // ------------------------------------------------------------------ dispatch
  async exec(type: RequestType, payload: unknown, info: SenderInfo): Promise<unknown> {
    const p = payload as never;
    switch (type) {
      case 'wallet.create': {
        const { password } = p as PayloadOf<'wallet.create'>;
        const rec = await this.store.create(password, await this.idleMs());
        const first = rec.accounts[0]!;
        await this.setWatch(first.address, first.label);
        await this.app.audit('wallet', 'Wallet created on this device (recovery phrase not backed up yet)');
        return { accounts: await this.accountsView() };
      }
      case 'wallet.import': {
        const { password, kind, secret } = p as PayloadOf<'wallet.import'>;
        const rec = await this.store.importSecret(password, kind, secret, await this.idleMs());
        const first = rec.accounts[0]!;
        await this.setWatch(first.address, first.label);
        await this.app.audit('wallet', kind === 'mnemonic' ? 'Wallet imported from a recovery phrase' : 'Wallet imported from a private key');
        return { accounts: await this.accountsView() };
      }
      case 'wallet.unlock': {
        const { password } = p as PayloadOf<'wallet.unlock'>;
        try {
          await this.store.unlock(password, await this.idleMs());
        } catch (e) {
          if (e instanceof MessageError && e.code === 'bad_passphrase') await this.app.audit('unlock', 'Wallet unlock failed: wrong password');
          throw e;
        }
        await this.app.audit('unlock', 'Wallet unlocked');
        return { state: 'unlocked' };
      }
      case 'wallet.lock':
        await this.store.lock();
        await this.app.audit('lock', 'Wallet locked by you');
        return { state: 'locked' };
      case 'wallet.revealPhrase': {
        const { password } = p as PayloadOf<'wallet.revealPhrase'>;
        try {
          const words = await this.store.revealPhrase(password);
          await this.app.audit('wallet', 'Recovery phrase shown on screen');
          return { words };
        } catch (e) {
          if (e instanceof MessageError && e.code === 'bad_passphrase') await this.app.audit('wallet', 'Recovery phrase not shown: wrong password');
          throw e;
        }
      }
      case 'wallet.backupVerify': {
        const { answers } = p as PayloadOf<'wallet.backupVerify'>;
        const ok = await this.store.backupVerify(answers);
        await this.app.audit('wallet', ok ? 'Recovery phrase backup confirmed' : 'Recovery phrase check did not match');
        return { ok };
      }
      case 'wallet.stealthKeys': {
        if (info.kind !== 'internal') throw new MessageError('forbidden_sender', 'extension pages only');
        const account = getAddress((p as PayloadOf<'wallet.stealthKeys'>).account);
        // The typed data is built here from the account alone; withAccount refuses an address this wallet does not hold.
        const signature = await this.store.withAccount(account, (acct) => acct.signTypedData(stealthKeysTypedData(account) as never));
        await this.store.touch();
        const keys = await stealthKeysFromWalletSignature(account, signature);
        try {
          const v = viewerOf(keys);
          const out = { account, viewingKey: bytesToHex(v.viewingKey), spendingPublicKey: bytesToHex(v.spendingPublicKey), metaAddress: keys.stealthMetaAddress };
          wipe(v.viewingKey);
          await this.app.audit('wallet', 'Private address keys made on this device (the spending key was not kept)');
          return out;
        } finally {
          wipeStealthKeys(keys);
        }
      }
      case 'wallet.addAccount': {
        const { label } = p as PayloadOf<'wallet.addAccount'>;
        await this.store.addAccount(label);
        await this.store.touch();
        return { accounts: await this.accountsView() };
      }
      case 'wallet.importKey': {
        const { password, privateKey, label } = p as PayloadOf<'wallet.importKey'>;
        await this.store.importKey(password, privateKey, label);
        await this.app.audit('wallet', 'Imported an extra account from a private key');
        return { accounts: await this.accountsView() };
      }
      case 'wallet.selectAccount': {
        const { address } = p as PayloadOf<'wallet.selectAccount'>;
        const a = await this.store.select(address);
        await this.setWatch(a.address, a.label);
        return { selected: a.address, accounts: await this.accountsView() };
      }
      case 'wallet.renameAccount': {
        const { address, label } = p as PayloadOf<'wallet.renameAccount'>;
        await this.store.rename(address, label);
        const rec = await this.store.record();
        if (rec?.selected?.toLowerCase() === address.toLowerCase()) await this.setWatch(address, label.trim());
        return { accounts: await this.accountsView() };
      }
      case 'wallet.remove': {
        const { confirmText, backupAcknowledged } = p as PayloadOf<'wallet.remove'>;
        await this.store.remove(confirmText, backupAcknowledged);
        await this.app.wc.disconnectAll().catch(() => undefined);
        await this.app.local.remove(WALLET_KEYS.connections);
        await this.app.session.remove(WALLET_KEYS.requests);
        await this.app.session.remove(WALLET_KEYS.signing);
        await this.app.audit('wallet', 'Wallet removed from this device');
        return this.app.snapshot();
      }
      case 'wallet.connections.list':
        return (await this.snapshotPart()).connections;
      case 'wallet.connections.revoke': {
        const { origin } = p as PayloadOf<'wallet.connections.revoke'>;
        await this.dropConnection(origin);
        await this.app.audit('site', `Wallet disconnected from ${origin}`, 'site');
        return (await this.snapshotPart()).connections;
      }
      case 'walletRequest.get': {
        const { id } = p as PayloadOf<'walletRequest.get'>;
        const r = (await this.requests()).find((x) => x.id === id);
        if (!r) throw new MessageError('not_found', 'request not found or expired');
        return this.requestView(r);
      }
      case 'walletRequest.decide':
        return this.decide(p as PayloadOf<'walletRequest.decide'>);
      case 'jobs.signLocal': {
        const q = p as PayloadOf<'jobs.signLocal'>;
        return this.signLocal(q.jobId, BigInt(q.maxFeeWei));
      }
      case 'wallet.feeQuote':
        return this.feeQuote(p as PayloadOf<'wallet.feeQuote'>);
      case 'wc.pair':
        return this.app.wc.pair((p as PayloadOf<'wc.pair'>).uri);
      case 'wc.sessions':
        return this.app.wc.view();
      case 'wc.disconnect':
        await this.app.wc.disconnect((p as PayloadOf<'wc.disconnect'>).topic);
        return this.app.wc.view();
      case 'dapp.rpc': {
        if (info.kind !== 'content') throw new MessageError('forbidden_sender', 'content only');
        const { method, params } = p as PayloadOf<'dapp.rpc'>;
        return this.rpc(info, method, params ?? []);
      }
      case 'dapp.poll': {
        if (info.kind !== 'content') throw new MessageError('forbidden_sender', 'content only');
        return this.poll(info, (p as PayloadOf<'dapp.poll'>).requestId);
      }
    }
    throw new MessageError('unknown_type', 'unhandled type');
  }

  private requestView(r: WalletRequestRecord) {
    return {
      id: r.id,
      origin: r.origin,
      method: r.method,
      receivedAt: r.receivedAt,
      expiresAt: r.expiresAt,
      chainId: r.chainId,
      status: r.status,
      ...(r.account ? { account: r.account } : {}),
      ...(r.tx ? { tx: r.tx } : {}),
      ...(r.message ? { message: r.message } : {}),
      ...(r.typedData !== undefined ? { typedData: r.typedData } : {}),
      screening: r.screening,
      originFindings: r.originFindings,
      ...(r.via ? { via: r.via } : {}),
      ...(r.proposal ? { proposal: r.proposal } : {}),
      ...(r.status !== 'pending' && r.result !== undefined ? { result: r.result } : {}),
      ...(r.error ? { error: r.error } : {}),
    };
  }

  // ------------------------------------------------------------------ dApp side
  private async rpc(info: Extract<SenderInfo, { kind: 'content' }>, method: string, params: unknown[]): Promise<RpcOut> {
    const rec = await this.store.record();
    if (!rec) return rpcErr(4200, 'Omega (review only) holds no accounts and never signs. Use your wallet to sign.');
    const origin = info.origin;
    const chainId = await this.chainFor(origin);
    switch (method) {
      case 'eth_chainId':
        return { result: `0x${chainId.toString(16)}` };
      case 'net_version':
        return { result: String(chainId) };
      case 'eth_accounts':
        return { result: await this.connectedAccounts(origin) };
      case 'eth_requestAccounts': {
        const acc = await this.connectedAccounts(origin);
        if (acc.length) return { result: acc };
        return this.promptFrom(info, { method: 'eth_requestAccounts', chainId });
      }
      case 'wallet_switchEthereumChain': {
        const want = (params[0] as { chainId?: unknown } | undefined)?.chainId;
        const id = typeof want === 'string' && /^0x[0-9a-fA-F]{1,8}$/.test(want) ? Number(BigInt(want)) : NaN;
        if (!this.signChains().includes(id)) return rpcErr(4902, 'Omega does not support this network');
        const c = await this.connectionFor(origin);
        if (!c) return rpcErr(4100, 'Connect to Omega first');
        await this.app.local.update(WALLET_KEYS.connections, WalletConnectionsSchema, (cur) => ({ next: { connections: cur.connections.map((x) => (x.origin === origin ? { ...x, chainId: id } : x)) }, result: undefined }));
        return { result: null };
      }
      case 'eth_sendTransaction':
      case 'personal_sign':
      case 'eth_signTypedData_v4': {
        const accounts = await this.connectedAccounts(origin);
        if (!accounts.length) return rpcErr(4100, 'Connect to Omega first');
        const built = await this.buildSignRequest(method, params, accounts, chainId, origin);
        if ('rpcError' in built) return built;
        return this.promptFrom(info, built);
      }
      default:
        return rpcErr(4200, `Omega does not support ${method.slice(0, 64)}`);
    }
  }

  private async book(): Promise<AddressBookEntry[]> {
    const ab = await this.app.addressBook();
    const own = (await this.store.record())?.accounts ?? [];
    return [
      ...ab.entries.map((e) => ({ address: e.address, label: e.label, source: 'user' as const })),
      ...ab.recent.map((e) => ({ address: e.address, label: e.label, source: 'history' as const })),
      ...own.map((a) => ({ address: a.address, label: `Your account (${a.label})`, source: 'user' as const })),
    ];
  }

  private screening(rep: AnalysisReport, extra: { code: string; severity: string; message: string }[] = []) {
    const findings = [...extra, ...rep.findings.map((f) => ({ code: f.category, severity: f.severity, message: `${f.title}. ${f.explanation}` }))];
    const high = findings.some((f) => f.severity === 'high' || f.severity === 'critical');
    const verdict: 'ok' | 'caution' | 'high' = high || rep.verdict === 'high_risk' ? 'high' : rep.verdict === 'no_known_risk' && !findings.some((f) => f.severity !== 'info') ? 'ok' : 'caution';
    const decoded = rep.decoded ?? rep.decodedTypedData;
    return { verdict, findings, ...(decoded ? { decoded: JSON.parse(JSON.stringify(decoded, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))) } : {}) };
  }

  /** Screens a signing request (websites and WalletConnect share this). */
  /**
   * `originVerified`: the origin was checked by the browser (websites) or by WalletConnect Verify. When false (a
   * WalletConnect app's URL is only what the app claims), a sign-in message for that site is not vouched for (RT3-EXT-01).
   */
  async buildSignRequest(method: 'eth_sendTransaction' | 'personal_sign' | 'eth_signTypedData_v4', params: unknown[], accounts: string[], chainId: number, origin: string, originVerified = true): Promise<NewRequest | RpcErrOut> {
    const isConnected = (a: unknown) => typeof a === 'string' && accounts.find((x) => x.toLowerCase() === a.toLowerCase());
    const now = this.now();
    if (method === 'eth_sendTransaction') {
      const t = params[0] as Record<string, unknown> | undefined;
      if (!t || typeof t !== 'object') return rpcErr(-32602, 'missing transaction');
      const from = t.from === undefined ? accounts[0] : isConnected(t.from);
      if (!from) return rpcErr(4100, 'that account is not connected to this site');
      if (typeof t.to !== 'string' || !isAddress(t.to, { strict: false })) return rpcErr(-32602, 'contract deployment and missing recipients are not supported');
      const data = t.data ?? t.input ?? '0x';
      if (typeof data !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(data) || data.length > MAX_CALLDATA_HEX) return rpcErr(-32602, 'bad data');
      const q = (v: unknown): bigint | undefined | null => {
        if (v === undefined || v === null) return undefined;
        if (typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v)) return BigInt(v);
        if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
        return null;
      };
      const value = q(t.value);
      const gas = q(t.gas ?? t.gasLimit);
      const cid = q(t.chainId);
      if (value === null || gas === null || cid === null) return rpcErr(-32602, 'bad quantity');
      if (cid !== undefined && Number(cid) !== chainId) return rpcErr(-32602, `transaction is for chain ${cid}, this site is on chain ${chainId}`);
      if (!this.signChains().includes(chainId)) return rpcErr(4901, 'Omega does not sign on this network');
      const to = getAddress(t.to);
      const rep = analyzeTransaction({ from: from.toLowerCase() as `0x${string}`, to: to.toLowerCase() as `0x${string}`, data: data as Hex, value: value ?? 0n }, { chainId, addressBook: await this.book(), now });
      return { method, chainId, account: getAddress(from), tx: { from: getAddress(from), to, data: data.toLowerCase(), value: (value ?? 0n).toString(), ...(gas !== undefined ? { gas: gas.toString() } : {}) }, screening: this.screening(rep) };
    }
    if (method === 'personal_sign') {
      let [msg, addr] = params as [unknown, unknown];
      if (typeof msg === 'string' && isAddress(msg) && !(typeof addr === 'string' && isAddress(addr))) [msg, addr] = [addr, msg];
      const account = isConnected(addr);
      if (!account) return rpcErr(4100, 'that account is not connected to this site');
      if (typeof msg !== 'string' || msg.length > 32_768) return rpcErr(-32602, 'bad message');
      const bytes = /^0x([0-9a-fA-F]{2})*$/.test(msg) ? Uint8Array.from(msg.slice(2).match(/../g) ?? [], (h) => parseInt(h, 16)) : new TextEncoder().encode(msg);
      let utf8: string | null = null;
      try {
        utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (/[\u0000-\u0008\u000e-\u001f]/.test(utf8)) utf8 = null;
      } catch {
        utf8 = null;
      }
      const hex = `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
      const findings: { code: string; severity: string; message: string }[] = [];
      if (bytes.length === 32 && utf8 === null) findings.push({ code: 'blind_hash', severity: 'high', message: 'This is a raw 32-byte hash. You cannot see what it authorizes; it could approve a transaction or a token permit. Reject unless you know exactly what it is.' });
      // EIP-4361 line "<scheme://>?<domain> wants you to sign in…", found anywhere in the text (a leading "\r", spaces or
      // another line must not hide it: RT3-EXT-02).
      const siwe = utf8?.match(/(?:^|\s)(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)?(\S+) wants you to sign in with your Ethereum account/);
      if (siwe) {
        const host = new URL(origin).host;
        const domain = siwe[1]!;
        if (domain !== host) findings.push({ code: 'siwe_domain_mismatch', severity: 'high', message: `This sign-in message is for ${domain}, but the request comes from ${host}. A site asking you to sign in to another site is a phishing pattern.` });
        else if (!originVerified) findings.push({ code: 'siwe_unverified_app', severity: 'high', message: `This sign-in message would log you in to ${domain} as this account. The app only says it is ${domain}; WalletConnect Verify did not confirm it. Sign only if you started this connection on ${domain} yourself.` });
        else findings.push({ code: 'siwe', severity: 'info', message: 'Sign-in message for this site. It does not move funds.' });
      }
      if (!findings.length) findings.push({ code: 'message', severity: 'info', message: 'A plain message signature. It does not send a transaction, but the site can show it to others as proof that you signed it.' });
      const high = findings.some((f) => f.severity === 'high');
      return { method, chainId, account: getAddress(account), message: { hex, utf8 }, screening: { verdict: high ? 'high' : 'ok', findings } };
    }
    // eth_signTypedData_v4: [address, typedData (JSON string or object)]
    const account = isConnected(params[0]);
    if (!account) return rpcErr(4100, 'that account is not connected to this site');
    let td: unknown = params[1];
    if (typeof td === 'string') {
      if (td.length > 32_768) return rpcErr(-32602, 'typed data too large');
      try {
        td = JSON.parse(td);
      } catch {
        return rpcErr(-32602, 'typed data is not valid JSON');
      }
    }
    const t = td as TypedDataInput | undefined;
    if (!t || typeof t !== 'object' || typeof t.primaryType !== 'string' || !t.types || typeof t.types !== 'object' || !t.domain || typeof t.domain !== 'object' || !t.message || typeof t.message !== 'object') return rpcErr(-32602, 'typed data needs domain, types, primaryType and message');
    if (!Object.hasOwn(t.types, t.primaryType)) return rpcErr(-32602, 'primaryType is not declared in types');
    if (t.domain.chainId !== undefined && Number(t.domain.chainId) !== chainId) return rpcErr(-32602, `typed data is for chain ${String(t.domain.chainId)}, this site is on chain ${chainId}`);
    let rep: AnalysisReport;
    try {
      rep = analyzeTypedData(t, { chainId, addressBook: await this.book(), now });
    } catch {
      return rpcErr(-32602, 'typed data could not be analyzed');
    }
    return { method, chainId, account: getAddress(account), typedData: t, screening: this.screening(rep) };
  }

  /**
   * Record a request and open the approval window. `src` is the page (origin + tab) or, for WalletConnect, the app's
   * claimed origin with tab -1 (no page can ever poll it: content senders always have a real tab).
   */
  async promptFrom(info: { origin: string; tabId: number }, req: NewRequest, via?: WcVia, expiresBy?: number): Promise<RpcOut> {
    const t = this.now();
    // Same origin + tab already waiting to connect: reuse that window instead of opening another.
    if (req.method === 'eth_requestAccounts' && !via) {
      const existing = (await this.requests()).find((r) => r.status === 'pending' && r.method === 'eth_requestAccounts' && r.origin === info.origin && r.tabId === info.tabId);
      if (existing) return { pending: existing.id };
    }
    // A WalletConnect proposal exists only because the user pasted the pairing link here; it does not use the app's
    // window budget. Every other request does (3 windows a minute per site or app).
    const userInitiated = !!via && req.method === 'eth_requestAccounts';
    if (!userInitiated && !this.app.takePrompt(info.origin)) return rpcErr(4001, 'Too many requests from this site; wait a minute');
    const id = `wr_${hexId(16)}`;
    const rec: WalletRequestRecord = {
      id,
      origin: info.origin,
      tabId: info.tabId,
      receivedAt: t,
      expiresAt: Math.min(t + WALLET_REQUEST_TTL_MS, expiresBy && expiresBy > t ? expiresBy : Infinity),
      originFindings: info.origin.startsWith('walletconnect:') ? [] : checkOrigin(info.origin),
      status: 'pending',
      ...(via ? { via } : {}),
      ...req,
      screening: req.screening ?? { verdict: 'ok', findings: [{ code: 'connect', severity: 'info', message: 'The site will see the account you choose and its public balances and history. It cannot move funds without asking you again.' }] },
    };
    const refused = await this.app.session.update(WALLET_KEYS.requests, WalletRequestsSchema, (cur) => {
      const requests = this.sweep(cur.requests);
      const pending = requests.filter((r) => r.status === 'pending');
      if (pending.length >= MAX_PENDING_TOTAL || pending.filter((r) => r.origin === info.origin).length >= MAX_PENDING_PER_ORIGIN) return { next: { requests }, result: true };
      return { next: { requests: [...requests, rec].slice(-100) }, result: false };
    });
    if (refused) return rpcErr(4001, 'Too many open requests; answer the ones already waiting in Omega');
    await this.app.audit('site', `${req.method === 'eth_requestAccounts' ? 'Connection' : 'Signature'} requested by ${via ? `${via.peer.name} via WalletConnect (claims ${info.origin})` : info.origin} (${req.method})`, 'site');
    await this.app.env.openPage(`dashboard.html#/approve/${id}`, { window: true });
    return { pending: id };
  }

  private async poll(info: Extract<SenderInfo, { kind: 'content' }>, id: string): Promise<{ status: 'pending' } | { status: 'done'; result: unknown } | { status: 'done'; rpcError: { code: number; message: string } }> {
    const read = async () => {
      const r = (await this.requests()).find((x) => x.id === id);
      // A request is answered only to the origin AND tab that created it.
      if (!r || r.via || r.origin !== info.origin || r.tabId !== info.tabId) throw new MessageError('not_found', 'request not found');
      return r;
    };
    let r = await read();
    const wait = Math.min(this.o.pollWaitMs ?? 20_000, Math.max(0, r.expiresAt - this.now()));
    if ((r.status === 'pending' || r.status === 'signing') && wait > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, wait);
        let set = this.waiters.get(id);
        if (!set) this.waiters.set(id, (set = new Set()));
        set.add(done);
        function done() {
          clearTimeout(timer);
          resolve();
        }
      });
      r = await read();
    }
    if (r.status === 'pending' || r.status === 'signing') return { status: 'pending' };
    if (r.status === 'approved') return { status: 'done', result: r.result ?? null };
    return { status: 'done', rpcError: r.error ?? { code: 4001, message: 'The request was not approved' } };
  }

  private async decide(d: PayloadOf<'walletRequest.decide'>) {
    const r = (await this.requests()).find((x) => x.id === d.id);
    if (!r) throw new MessageError('not_found', 'request not found');
    if (r.status === 'expired') throw new MessageError('expired', 'this request expired; ask the site to send it again');
    if (r.status !== 'pending') throw new MessageError('conflict', 'this request was already answered');
    if (!d.approve) {
      const error = { code: 4001, message: 'User rejected the request' };
      await this.finish(r.id, 'rejected', { error });
      if (r.via && r.method === 'eth_requestAccounts') await this.app.wc.rejectProposal(r);
      else if (r.via) await this.app.wc.settle(r, { error });
      await this.app.audit('site', `Rejected ${r.method} from ${r.via ? `${r.via.peer.name} (WalletConnect)` : r.origin}`, 'site');
      return { status: 'rejected' };
    }
    const rec = await this.store.requireRecord();
    if (r.method === 'eth_requestAccounts') {
      const chosen = d.account ?? rec.selected ?? rec.accounts[0]?.address;
      const a = rec.accounts.find((x) => x.address.toLowerCase() === chosen?.toLowerCase());
      if (!a) throw new MessageError('invalid_payload', 'choose one of your wallet accounts');
      if (r.via) {
        // WalletConnect: claim first (one approval only), then settle the session with the relay.
        await this.updateRequest(r.id, (x) => {
          if (x.status !== 'pending') throw new MessageError('conflict', 'this request was already answered');
          return { next: { ...x, status: 'signing', finishedAt: this.now() }, result: undefined };
        });
        try {
          await this.app.wc.approveProposal(r, a.address);
        } catch (e) {
          await this.finish(r.id, 'failed', { error: { code: 5000, message: 'The app stopped waiting' } });
          throw e instanceof MessageError ? e : new MessageError('conflict', 'the app stopped waiting for an answer. Start again from the app');
        }
        await this.updateRequest(r.id, (x) => ({ next: { ...x, status: 'approved', account: a.address, result: [a.address], finishedAt: this.now() }, result: undefined }));
        return { status: 'approved', accounts: [a.address] };
      }
      await this.updateRequest(r.id, (x) => {
        if (x.status !== 'pending') throw new MessageError('conflict', 'this request was already answered');
        return { next: { ...x, status: 'approved', account: a.address, result: [a.address], finishedAt: this.now() }, result: undefined };
      });
      await this.app.local.update(WALLET_KEYS.connections, WalletConnectionsSchema, (cur) => {
        const prev = cur.connections.find((c) => c.origin === r.origin);
        const others = cur.connections.filter((c) => c.origin !== r.origin);
        return { next: { connections: [...others, { origin: r.origin, accounts: [a.address], grantedAt: this.now(), ...(prev?.chainId ? { chainId: prev.chainId } : {}) }] }, result: undefined };
      });
      await this.app.audit('site', `Connected ${r.origin} to your account ${a.address}`, 'site');
      return { status: 'approved', accounts: [a.address] };
    }
    if (d.account && d.account.toLowerCase() !== r.account?.toLowerCase()) throw new MessageError('invalid_payload', 'the request is for a different account');
    if (r.method === 'eth_sendTransaction' && d.maxFeeWei === undefined) throw new MessageError('invalid_payload', 'approve a maximum network fee for this transaction');
    if (!(await this.store.isUnlocked())) throw new MessageError('locked', 'unlock the wallet, then approve again');
    const still = r.via ? await this.app.wc.sessionHas(r.via.topic, r.account) : (await this.connectedAccounts(r.origin)).some((a) => a.toLowerCase() === r.account?.toLowerCase());
    if (!still) {
      const error = { code: 4100, message: r.via ? 'The account is no longer connected to this app' : 'The account is no longer connected to this site' };
      await this.finish(r.id, 'failed', { error });
      await this.app.wc.settle(r, { error });
      throw new MessageError('conflict', r.via ? 'this app is no longer connected (the session ended)' : 'the account is no longer connected to this site');
    }
    // Claim: pending → signing, atomically. A second decide (or one after a restart) sees `signing` and stops.
    await this.updateRequest(r.id, (x) => {
      if (x.status !== 'pending') throw new MessageError('conflict', 'this request was already answered');
      return { next: { ...x, status: 'signing', finishedAt: this.now() }, result: undefined };
    });
    try {
      let result: string;
      if (r.method === 'personal_sign') {
        result = await this.store.withAccount(r.account!, (acct) => acct.signMessage({ message: { raw: r.message!.hex as Hex } }));
      } else if (r.method === 'eth_signTypedData_v4') {
        const t = r.typedData as TypedDataInput;
        const { EIP712Domain: _d, ...types } = t.types as Record<string, { name: string; type: string }[]>;
        result = await this.store.withAccount(r.account!, (acct) => acct.signTypedData({ domain: t.domain as never, types, primaryType: t.primaryType, message: t.message } as never));
      } else {
        const tx = r.tx!;
        result = await this.signAndSend(r.chainId, tx.from, { to: tx.to, data: tx.data, value: BigInt(tx.value), ...(tx.gas ? { gas: BigInt(tx.gas) } : {}) }, BigInt(d.maxFeeWei!));
      }
      await this.finish(r.id, 'approved', { result });
      await this.app.wc.settle(r, { result });
      await this.store.touch();
      const who = r.via ? `${r.via.peer.name} (WalletConnect)` : r.origin;
      await this.app.audit('site', r.method === 'eth_sendTransaction' ? `Sent a transaction for ${who} from the Omega wallet: ${result.slice(0, 10)}…` : `Signed a ${r.method === 'personal_sign' ? 'message' : 'typed-data message'} for ${who} in the Omega wallet`, r.method === 'eth_sendTransaction' ? 'chain' : 'site');
      return { status: 'approved', result };
    } catch (e) {
      const m = e instanceof MessageError ? e.message : 'signing failed';
      const error = { code: e instanceof MessageError && e.code === 'locked' ? 4100 : -32603, message: m };
      await this.finish(r.id, 'failed', { error });
      await this.app.wc.settle(r, { error });
      throw e instanceof MessageError ? e : new MessageError('internal', 'signing failed');
    }
  }

  // ------------------------------------------------------------------ extension jobs
  /** Read-only fee preview (fills nonce/gas/fees from the network; never touches a key). */
  private async feeQuote(q: PayloadOf<'wallet.feeQuote'>): Promise<{ chainId: number; gas: string; maxFeePerGas: string; maxPriorityFeePerGas: string; dataFeeWei: string; maxFeeWei: string }> {
    let chainId: number;
    let tx: { from: string; to: string; data: string; value: bigint; gas?: bigint };
    if ('jobId' in q) {
      const s = await this.app.local.readOr(KEYS.jobs, JobsSchema);
      const job = s.jobs[q.jobId];
      const pl = s.payloads[q.jobId];
      if (!job || !pl) throw new MessageError('not_found', 'job not found');
      chainId = pl.chainId;
      tx = { from: job.material.from, to: pl.to, data: pl.data, value: BigInt(pl.value) };
    } else {
      const r = (await this.requests()).find((x) => x.id === q.requestId);
      if (!r?.tx) throw new MessageError('not_found', 'transaction request not found');
      chainId = r.chainId;
      tx = { from: r.tx.from, to: r.tx.to, data: r.tx.data, value: BigInt(r.tx.value), ...(r.tx.gas ? { gas: BigInt(r.tx.gas) } : {}) };
    }
    const rpc = this.rpcFor(chainId);
    const f = await fillTx(rpc, tx);
    // OP Stack chains (Base): the data fee is part of the maximum the user approves (0 elsewhere).
    const l1 = await dataFee(rpc, tx, f);
    return { chainId, gas: f.gas.toString(), maxFeePerGas: f.maxFeePerGas.toString(), maxPriorityFeePerGas: f.maxPriorityFeePerGas.toString(), dataFeeWei: l1.toString(), maxFeeWei: (f.gas * f.maxFeePerGas + l1).toString() };
  }

  private async signLocal(jobId: string, maxFeeWei: bigint): Promise<{ txHash: string; duplicate?: boolean }> {
    if (this.signingJobs.has(jobId)) throw new MessageError('in_progress', 'already signing this job');
    this.signingJobs.add(jobId);
    try {
      const s = await this.app.local.readOr(KEYS.jobs, JobsSchema);
      const job = s.jobs[jobId];
      const pl = s.payloads[jobId];
      if (!job || !pl) throw new MessageError('not_found', 'job not found');
      const marker = (await this.app.session.readOr(WALLET_KEYS.signing, WalletSigningSchema)).jobs[jobId];
      if (job.txHash) throw new MessageError('conflict', 'already submitted; nothing to sign');
      if (job.state !== 'authorizing') throw new MessageError('conflict', 'confirm the review first');
      const m = job.material;
      if (job.reviewedDigest !== materialDigest(m)) throw new MessageError('conflict', 'the transaction changed since you reviewed it; review it again');
      // The stored transaction must be exactly what the reviewed material describes.
      const valueOk = m.valueRaw !== undefined ? pl.value === m.valueRaw : pl.value === '0';
      if (pl.chainId !== m.chainId || pl.to.toLowerCase() !== m.to.toLowerCase() || keccak256(pl.data as Hex) !== m.calldataHash?.toLowerCase() || !valueOk) throw new MessageError('conflict', 'the transaction does not match what you reviewed; review it again');
      if (job.quote && this.now() >= job.quote.expiresAt) throw new MessageError('expired', 'quote expired; review a fresh quote');
      const h = s.handoffs[jobId];
      if (h && (h.fetchedAt !== undefined || Object.keys(h.retiredFetched ?? {}).length)) throw new MessageError('conflict', 'this job was already opened for signing in the web app; finish or reject it there');
      if (!(await this.store.hasAccount(m.from))) throw new MessageError('invalid_payload', 'the sending address is not an account of this wallet');
      if (!this.jobChains().includes(m.chainId)) throw new MessageError('invalid_payload', `the wallet does not sign for chain ${m.chainId}`);
      let txHash: Hex;
      if (marker) {
        // A previous attempt signed this job; re-send exactly those bytes instead of signing again.
        if (marker.raw) await this.broadcast(this.rpcFor(m.chainId), marker.raw as Hex);
        txHash = marker.txHash as Hex;
      } else {
        if (!(await this.store.isUnlocked())) throw new MessageError('locked', 'unlock the wallet first');
        try {
          txHash = await this.signAndSend(m.chainId, m.from, { to: pl.to, data: pl.data, value: BigInt(pl.value) }, maxFeeWei, async (raw, hash) => {
            await this.app.session.update(WALLET_KEYS.signing, WalletSigningSchema, (cur) => ({ next: { jobs: { ...cur.jobs, [jobId]: { at: this.now(), txHash: hash, raw } } }, result: undefined }));
          });
        } catch (e) {
          // Refused by the node (not ambiguous): forget the signed bytes so a fixed retry can sign fresh.
          if (e instanceof MessageError && e.code === 'conflict') await this.clearMarker(jobId);
          throw e;
        }
      }
      const r = await this.app.jobs.localSubmitted(jobId, txHash);
      await this.clearMarker(jobId);
      await this.store.touch();
      if (!r.duplicate) await this.app.audit('job', `Signed in the Omega wallet: ${txHash.slice(0, 10)}…`, 'chain');
      await this.app.ensurePollAlarm();
      return { txHash };
    } finally {
      this.signingJobs.delete(jobId);
    }
  }

  private async clearMarker(jobId: string) {
    await this.app.session.update(WALLET_KEYS.signing, WalletSigningSchema, (cur) => {
      const jobs = { ...cur.jobs };
      delete jobs[jobId];
      return { next: { jobs }, result: undefined };
    });
  }
}

export interface NewRequest {
  method: WalletRequestRecord['method'];
  chainId: number;
  account?: string;
  tx?: WalletRequestRecord['tx'];
  message?: WalletRequestRecord['message'];
  typedData?: unknown;
  screening?: WalletRequestRecord['screening'];
  proposal?: WalletRequestRecord['proposal'];
}

