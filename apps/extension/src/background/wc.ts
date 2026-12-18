/**
 * WalletConnect v2 in the extension (wallet side). The SDK client lives in the service worker and only moves
 * encrypted messages; it never sees a key and never decides anything:
 *
 *  - pairing (`wc.pair`, extension pages only) connects to the relay; the app's session proposal becomes a normal
 *    wallet request (`eth_requestAccounts`) and opens the same approval window as a website. Nothing is approved
 *    automatically.
 *  - every signing request (personal_sign, eth_signTypedData_v4, eth_sendTransaction) is screened by the same code as
 *    website requests (WalletService.buildSignRequest), recorded as a pending wallet request and opens the approval
 *    window. Only `walletRequest.decide` signs, with the same rules: account must still be in the session, the wallet
 *    must be unlocked, transactions need the maximum network fee the user saw (`maxFeeWei`) and the worker refuses to
 *    sign above it.
 *  - the app's name and URL are what the app CLAIMS; they are shown as such, with the WalletConnect Verify result
 *    and the same lookalike-domain check websites get.
 *
 * The SDK is created by an injected factory (src/background/wcClient.ts in builds with a project id; a fake in unit
 * tests). With no project id the feature is reported as unavailable ("Coming soon") and nothing connects.
 */
import { getAddress } from 'viem';
import type { BackgroundApp } from './app.ts';
import { MessageError } from '../shared/messages.ts';
import { KEYS, ProfileSchema, WALLET_KEYS, WcSessionsSchema, WcStoreSchema, type WalletRequestRecord, type WcSessionRecord, type WcVia } from '../shared/store.ts';
import { WC_EVENTS, WC_SIGN_METHODS, buildNamespaces, eip155Chain, parseWcUri, peerView, verifyWord, type ProposalNamespaces } from '../shared/walletconnect.ts';

export const ALARM_WC = 'omega.wc.keepalive';

export interface WcProposalEvent {
  id: number;
  pairingTopic: string;
  expiryTimestamp?: number;
  proposer: { metadata?: { name?: string; url?: string; description?: string } };
  requiredNamespaces?: ProposalNamespaces;
  optionalNamespaces?: ProposalNamespaces;
}
export interface WcRequestEvent {
  id: number;
  topic: string;
  params: { request: { method: string; params?: unknown }; chainId: string };
}
export type WcResponse = { id: number; jsonrpc: '2.0'; result: unknown } | { id: number; jsonrpc: '2.0'; error: { code: number; message: string } };
export type WcNamespaces = { eip155: { chains: string[]; methods: string[]; events: string[]; accounts: string[] } };

/** The narrow slice of the SignClient the worker uses. */
export interface WcClientLike {
  onProposal(cb: (p: WcProposalEvent, verify: unknown) => void): void;
  onRequest(cb: (r: WcRequestEvent, verify: unknown) => void): void;
  onSessionGone(cb: (topic: string) => void): void;
  pair(uri: string): Promise<void>;
  approve(id: number, namespaces: WcNamespaces): Promise<{ topic: string; expiry: number }>;
  reject(id: number, reason: { code: number; message: string }): Promise<void>;
  respond(topic: string, response: WcResponse): Promise<void>;
  disconnect(topic: string, reason: { code: number; message: string }): Promise<void>;
  /** Live sessions the SDK knows (topic → namespaces accounts), used to reconcile Omega's list. */
  sessions(): { topic: string; accounts: string[]; expiry: number }[];
  /** Requests the relay delivered while no handler was attached (worker asleep). */
  pendingRequests(): WcRequestEvent[];
}

/** Key-value storage the SDK persists into (one chrome.storage.local key). */
export interface WcKv {
  getKeys(): Promise<string[]>;
  getEntries<T = unknown>(): Promise<[string, T][]>;
  getItem<T = unknown>(key: string): Promise<T | undefined>;
  setItem<T = unknown>(key: string, value: T): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export type WcFactory = (o: { projectId: string; relayUrl?: string; storage: WcKv; metadata: { name: string; description: string; url: string; icons: string[] } }) => Promise<WcClientLike>;

export interface WcOptions {
  projectId?: string;
  relayUrl?: string;
  factory?: WcFactory;
}

// WalletConnect SDK error codes (getSdkError) and EIP-1193 codes.
const USER_REJECTED = { code: 5000, message: 'User rejected.' };
const USER_DISCONNECTED = { code: 6000, message: 'User disconnected.' };
const UNSUPPORTED = { unsupported_chains: 5100, unsupported_namespace: 5104, no_common_chain: 5100 } as const;

export class WalletConnectService {
  private client: Promise<WcClientLike> | null = null;
  private readonly inflight = new Set<string>();
  /** Last pairing problem, shown on the WalletConnect screen (memory only; also in the activity log). */
  problem: { at: number; message: string } | null = null;

  constructor(private readonly app: BackgroundApp, private readonly o: WcOptions = {}) {}

  get available(): boolean {
    return !!(this.o.projectId && this.o.factory);
  }

  private now() {
    return this.app.env.now();
  }

  // ------------------------------------------------------------------ Omega's session list (chrome.storage.local)
  async sessions(): Promise<WcSessionRecord[]> {
    const t = this.now();
    return (await this.app.local.readOr(WALLET_KEYS.wcSessions, WcSessionsSchema)).sessions.filter((s) => s.expiresAt > t);
  }

  async session(topic: string): Promise<WcSessionRecord | undefined> {
    return (await this.sessions()).find((s) => s.topic === topic);
  }

  async sessionHas(topic: string, account: string | undefined): Promise<boolean> {
    if (!account) return false;
    const s = await this.session(topic);
    return !!s?.accounts.some((a) => a.toLowerCase() === account.toLowerCase());
  }

  private async dropSession(topic: string) {
    await this.app.local.update(WALLET_KEYS.wcSessions, WcSessionsSchema, (cur) => ({ next: { sessions: cur.sessions.filter((s) => s.topic !== topic) }, result: undefined }));
  }

  async view() {
    return { available: this.available, sessions: await this.sessions(), ...(this.problem ? { problem: this.problem } : {}) };
  }

  // ------------------------------------------------------------------ SDK client
  /** SDK storage over one chrome.storage.local key (serialized writes; values are JSON). */
  private kv(): WcKv {
    const local = this.app.local;
    const read = async () => (await local.readOr(WALLET_KEYS.wcStore, WcStoreSchema)).items;
    return {
      getKeys: async () => Object.keys(await read()),
      getEntries: async <T,>() => Object.entries(await read()) as [string, T][],
      getItem: async <T,>(k: string) => (await read())[k] as T | undefined,
      setItem: async (k: string, v: unknown) => local.update(WALLET_KEYS.wcStore, WcStoreSchema, (cur) => ({ next: { items: { ...cur.items, [k]: JSON.parse(JSON.stringify(v ?? null)) } }, result: undefined })),
      removeItem: async (k: string) =>
        local.update(WALLET_KEYS.wcStore, WcStoreSchema, (cur) => {
          const items = { ...cur.items };
          delete items[k];
          return { next: { items }, result: undefined };
        }),
    };
  }

  ensure(): Promise<WcClientLike> {
    if (!this.available) return Promise.reject(new MessageError('unavailable', 'WalletConnect is coming soon to this version of Omega'));
    if (!this.client) {
      const base = this.app.env.build.webAppUrl ?? 'https://omegavault.tech';
      this.client = this.o.factory!({
        projectId: this.o.projectId!,
        ...(this.o.relayUrl ? { relayUrl: this.o.relayUrl } : {}),
        storage: this.kv(),
        metadata: { name: 'Omega', description: 'Omega wallet for Robinhood Chain', url: new URL(base).origin, icons: [] },
      }).then(
        async (c) => {
          c.onProposal((p, v) => void this.onProposal(p, v).catch(() => undefined));
          c.onRequest((r, v) => void this.onRequest(r, v).catch(() => undefined));
          c.onSessionGone((topic) => void this.onSessionGone(topic).catch(() => undefined));
          await this.reconcile(c);
          for (const r of c.pendingRequests()) void this.onRequest(r, undefined).catch(() => undefined);
          return c;
        },
        (e) => {
          this.client = null;
          throw new MessageError('unavailable', `could not reach WalletConnect: ${e instanceof Error ? e.message.slice(0, 120) : 'unknown error'}`);
        },
      );
    }
    return this.client;
  }

  /** Worker woke up (boot or keep-alive alarm): reconnect when there are sessions to serve. */
  async wake(): Promise<void> {
    if (!this.available) return;
    const n = (await this.sessions()).length;
    await this.keepAlive(n > 0);
    if (n > 0) await this.ensure().catch(() => undefined);
  }

  private async keepAlive(on: boolean) {
    if (on) await this.app.env.alarms.create(ALARM_WC, { periodInMinutes: 0.5 });
    else await this.app.env.alarms.clear(ALARM_WC);
  }

  /** Drop sessions the SDK no longer has (deleted or expired while the worker slept). */
  private async reconcile(c: WcClientLike) {
    const live = new Set(c.sessions().map((s) => s.topic));
    await this.app.local.update(WALLET_KEYS.wcSessions, WcSessionsSchema, (cur) => ({ next: { sessions: cur.sessions.filter((s) => live.has(s.topic) && s.expiresAt > this.now()) }, result: undefined }));
  }

  // ------------------------------------------------------------------ pairing
  async pair(uri: string): Promise<{ paired: true }> {
    if (!this.available) throw new MessageError('unavailable', 'WalletConnect is coming soon to this version of Omega');
    if (!(await this.app.wallet.store.record())) throw new MessageError('invalid_payload', 'create or import a wallet first');
    let parsed;
    try {
      parsed = parseWcUri(uri);
    } catch (e) {
      throw new MessageError('invalid_payload', (e as Error).message);
    }
    if (parsed.expiryTimestamp && parsed.expiryTimestamp * 1000 <= this.now()) throw new MessageError('expired', 'this WalletConnect link has expired. Ask the app for a new one');
    this.problem = null;
    const c = await this.ensure();
    try {
      await c.pair(uri.trim());
    } catch (e) {
      const m = e instanceof Error ? e.message : '';
      throw new MessageError('conflict', /exist|already/i.test(m) ? 'this link was already used. Ask the app for a new one' : `pairing failed: ${m.slice(0, 120) || 'unknown error'}`);
    }
    await this.app.audit('site', 'WalletConnect: paired with an app; waiting for its connection request', 'site');
    return { paired: true };
  }

  private async onProposal(p: WcProposalEvent, verifyCtx: unknown) {
    const c = await this.ensure();
    const peer = peerView(p.proposer?.metadata);
    const verify = verifyWord(verifyCtx);
    const rec = await this.app.wallet.store.record();
    const refuse = async (code: number, message: string) => {
      this.problem = { at: this.now(), message };
      await c.reject(p.id, { code, message }).catch(() => undefined);
      await this.app.audit('site', `WalletConnect: refused ${peer.name} (${message})`, 'site');
    };
    if (!rec) return refuse(5000, 'No wallet on this device.');
    const profile = (await this.app.local.readOr(KEYS.profile, ProfileSchema)).chainId;
    const plan = buildNamespaces(p.requiredNamespaces ?? {}, p.optionalNamespaces ?? {}, this.app.wallet.signChains(), rec.accounts[0]!.address, profile);
    if (!plan.ok) return refuse(UNSUPPORTED[plan.reason], plan.message);
    const via: WcVia = { kind: 'walletconnect', topic: p.pairingTopic.toLowerCase(), rpcId: p.id, peer: { name: peer.name, url: peer.url, description: peer.description }, verify };
    const reqChains = Object.entries(p.requiredNamespaces ?? {}).flatMap(([k, v]) => (k.includes(':') ? [k] : Array.isArray(v?.chains) ? v.chains : [])).map(eip155Chain).filter((x): x is number => x !== null);
    const out = await this.app.wallet.promptFrom(
      { origin: peer.origin, tabId: -1 },
      {
        method: 'eth_requestAccounts',
        chainId: plan.chains[0]!,
        proposal: { chains: plan.chains, requiredChains: [...new Set(reqChains)].slice(0, 16), methods: plan.namespaces.eip155.methods.slice(0, 32) },
        screening: { verdict: verify === 'scam' || verify === 'invalid' ? 'high' : 'ok', findings: [...verifyFindings(verify, peer.url), { code: 'connect', severity: 'info', message: 'The app will see the account you choose and its public balances and history. It cannot move funds without asking you again here.' }] },
      },
      via,
      p.expiryTimestamp ? p.expiryTimestamp * 1000 : undefined,
    );
    if ('rpcError' in out) await refuse(USER_REJECTED.code, out.rpcError.message);
  }

  /** Called by WalletService.decide after the user approved a proposal. */
  async approveProposal(r: WalletRequestRecord, account: string): Promise<WcSessionRecord> {
    if (!r.via || !r.proposal) throw new MessageError('invalid_payload', 'not a WalletConnect proposal');
    const c = await this.ensure();
    const acct = getAddress(account);
    const ns: WcNamespaces = { eip155: { chains: r.proposal.chains.map((x) => `eip155:${x}`), methods: r.proposal.methods, events: [...WC_EVENTS], accounts: r.proposal.chains.map((x) => `eip155:${x}:${acct}`) } };
    const s = await c.approve(r.via.rpcId, ns);
    const peer = peerView(r.via.peer);
    const rec: WcSessionRecord = { topic: s.topic.toLowerCase(), peer: r.via.peer, origin: peer.origin, accounts: [acct], chains: r.proposal.chains, connectedAt: this.now(), expiresAt: s.expiry * 1000, verify: r.via.verify };
    await this.app.local.update(WALLET_KEYS.wcSessions, WcSessionsSchema, (cur) => ({ next: { sessions: [...cur.sessions.filter((x) => x.topic !== rec.topic), rec].slice(-50) }, result: undefined }));
    await this.keepAlive(true);
    await this.app.audit('site', `WalletConnect: connected ${r.via.peer.name} (${r.origin}) to your account ${acct}`, 'site');
    return rec;
  }

  async rejectProposal(r: WalletRequestRecord): Promise<void> {
    if (!r.via) return;
    const c = await this.ensure().catch(() => null);
    await c?.reject(r.via.rpcId, USER_REJECTED).catch(() => undefined);
  }

  // ------------------------------------------------------------------ requests
  private async respondTo(topic: string, id: number, out: { result: unknown } | { error: { code: number; message: string } }) {
    const c = await this.ensure();
    await c.respond(topic, 'error' in out ? { id, jsonrpc: '2.0', error: out.error } : { id, jsonrpc: '2.0', result: out.result });
  }

  private async onRequest(ev: WcRequestEvent, verifyCtx: unknown) {
    const topic = String(ev.topic).toLowerCase();
    const key = `${topic}:${ev.id}`;
    if (this.inflight.has(key)) return;
    this.inflight.add(key);
    try {
      // Already recorded (delivered again after a worker restart): the approval window is open or answered.
      if ((await this.app.wallet.requests()).some((r) => r.via?.topic === topic && r.via.rpcId === ev.id)) return;
      const s = await this.session(topic);
      if (!s) return await this.respondTo(topic, ev.id, { error: { code: 4100, message: 'This session is not connected to Omega' } });
      const method = String(ev.params?.request?.method ?? '').slice(0, 64);
      const params = Array.isArray(ev.params?.request?.params) ? (ev.params.request.params as unknown[]).slice(0, 4) : [];
      const chainId = eip155Chain(ev.params?.chainId);
      if (chainId === null || !s.chains.includes(chainId)) return await this.respondTo(topic, ev.id, { error: { code: 4901, message: 'This network is not approved for this session' } });
      const own = new Set(((await this.app.wallet.store.record())?.accounts ?? []).map((a) => a.address.toLowerCase()));
      const accounts = s.accounts.filter((a) => own.has(a.toLowerCase()));
      switch (method) {
        case 'eth_accounts':
        case 'eth_requestAccounts':
          return await this.respondTo(topic, ev.id, { result: accounts });
        case 'eth_chainId':
          return await this.respondTo(topic, ev.id, { result: `0x${chainId.toString(16)}` });
        case 'net_version':
          return await this.respondTo(topic, ev.id, { result: String(chainId) });
        case 'wallet_switchEthereumChain': {
          const raw = (params[0] as { chainId?: unknown } | undefined)?.chainId;
          const want = typeof raw === 'string' && /^0x[0-9a-fA-F]{1,8}$/.test(raw) ? Number(BigInt(raw)) : NaN;
          return await this.respondTo(topic, ev.id, s.chains.includes(want) ? { result: null } : { error: { code: 4902, message: 'This network is not approved for this session' } });
        }
      }
      if (!(WC_SIGN_METHODS as readonly string[]).includes(method)) return await this.respondTo(topic, ev.id, { error: { code: 4200, message: `Omega does not support ${method}` } });
      if (!accounts.length) return await this.respondTo(topic, ev.id, { error: { code: 4100, message: 'No Omega account is connected to this session' } });
      const verify = verifyCtx === undefined ? s.verify : verifyWord(verifyCtx);
      // The app's URL is a claim unless WalletConnect Verify confirmed it for this request (or the session) (RT3-EXT-01).
      const built = await this.app.wallet.buildSignRequest(method as (typeof WC_SIGN_METHODS)[number], params, accounts, chainId, s.origin, verify === 'valid');
      if ('rpcError' in built) return await this.respondTo(topic, ev.id, { error: built.rpcError });
      const extra = verifyFindings(verify, s.peer.url);
      const screening = built.screening ? { ...built.screening, findings: [...extra, ...built.screening.findings], verdict: extra.some((f) => f.severity === 'high') ? ('high' as const) : built.screening.verdict } : built.screening;
      const out = await this.app.wallet.promptFrom({ origin: s.origin, tabId: -1 }, { ...built, ...(screening ? { screening } : {}) }, { kind: 'walletconnect', topic, rpcId: ev.id, peer: s.peer, verify });
      if ('rpcError' in out) await this.respondTo(topic, ev.id, { error: out.rpcError });
    } finally {
      this.inflight.delete(key);
    }
  }

  /** Called by WalletService after a WalletConnect request was approved, rejected or failed. Best effort. */
  async settle(r: WalletRequestRecord, out: { result: unknown } | { error: { code: number; message: string } }): Promise<void> {
    if (!r.via || r.method === 'eth_requestAccounts') return;
    await this.respondTo(r.via.topic, r.via.rpcId, out).catch(() => undefined);
  }

  // ------------------------------------------------------------------ sessions
  async disconnect(topic: string): Promise<void> {
    const s = await this.session(topic);
    await this.dropSession(topic);
    if (this.available) {
      const c = await this.ensure().catch(() => null);
      await c?.disconnect(topic, USER_DISCONNECTED).catch(() => undefined);
    }
    if ((await this.sessions()).length === 0) await this.keepAlive(false);
    await this.app.audit('site', `WalletConnect: disconnected ${s?.peer.name ?? 'an app'}`, 'site');
  }

  async disconnectAll(): Promise<void> {
    for (const s of await this.sessions()) await this.disconnect(s.topic);
    await this.app.local.remove(WALLET_KEYS.wcSessions);
    await this.app.local.remove(WALLET_KEYS.wcStore);
    await this.keepAlive(false);
  }

  private async onSessionGone(topic: string) {
    const s = await this.session(topic.toLowerCase());
    if (!s) return;
    await this.dropSession(s.topic);
    if ((await this.sessions()).length === 0) await this.keepAlive(false);
    await this.app.audit('site', `WalletConnect: ${s.peer.name} ended the session`, 'site');
  }
}

/** What the WalletConnect Verify result means for the person approving. */
export function verifyFindings(v: WcVia['verify'], claimedUrl: string): { code: string; severity: string; message: string }[] {
  const host = (() => {
    try {
      return new URL(claimedUrl).host;
    } catch {
      return claimedUrl || 'an unknown site';
    }
  })();
  if (v === 'scam') return [{ code: 'wc_scam', severity: 'critical', message: `WalletConnect Verify lists ${host} as a known scam. Reject this.` }];
  if (v === 'invalid') return [{ code: 'wc_domain_mismatch', severity: 'high', message: `The app says it is ${host}, but WalletConnect Verify says the request did not come from that site. This is a phishing pattern.` }];
  if (v === 'valid') return [{ code: 'wc_verified', severity: 'info', message: `WalletConnect Verify confirmed the request came from ${host}.` }];
  return [{ code: 'wc_unverified', severity: 'caution', message: `Through WalletConnect, so the browser cannot check where this came from. The app says it is ${host}; make sure you started this from that site.` }];
}

