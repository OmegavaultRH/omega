/**
 * The background "app": one instance per service-worker lifetime. It holds no state that matters across a
 * restart — everything is read from chrome.storage on each request — so a killed worker resumes exactly where it was.
 */
import { remoteJobChains, selectableRemoteChains } from '../shared/baseNetwork.ts';
import { redact } from '@omega/crypto';
import { getAddress } from 'viem';
import type { ExtEnv, MessageSender } from '../platform/ext.ts';
import { ALARM_POLL, ALARM_PRUNE, MESSAGE_VERSION, REVIEW_PROVIDER_NAME } from '../shared/constants.ts';
import { Grants } from '../shared/grants.ts';
import { JobStore, type FinalityProbe } from '../shared/jobs.ts';
import { RequestLedger } from '../shared/ledger.ts';
import { MessageError, MUTATING, NO_LEDGER_PAYLOAD, parseRequest, type ErrResponse, type PayloadOf, type RequestType, type Response } from '../shared/messages.ts';
import { checkOrigin } from '../shared/phishing.ts';
import { RateLimiter } from '../shared/ratelimit.ts';
import { classifyContent, classifyExternal, classifyInternal, type SenderInfo } from '../shared/sender.ts';
import {
  ADDRESS_BOOK_MAX,
  AddressBookSchema,
  AuditSchema,
  KEYS,
  MissionsSchema,
  VaultLinksSchema,
  ProfileSchema,
  RecoverySchema,
  ReviewsSchema,
  SessionSchema,
  SettingsSchema,
  TypedStore,
  WALLET_KEYS,
  type AuditEntry,
} from '../shared/store.ts';
import { VaultSession } from '../shared/vaultSession.ts';
import { VaultWords } from '../shared/vaultWords.ts';
import { WALLET_INTERNAL_TYPES, WalletService, type WalletOptions } from './wallet.ts';
import { ALARM_WC, WalletConnectService, type WcOptions } from './wc.ts';
import { ALARM_WALLET_LOCK, WALLET_PROVIDER_NAME } from '../shared/constants.ts';
import type { KdfParams } from '@omega/crypto';

export interface AppOptions {
  probe?: FinalityProbe;
  kdf?: KdfParams;
  allowWeakKdf?: boolean;
  /** Built-in wallet: RPC overrides (tests / local anvil), fetch, long-poll wait. */
  wallet?: WalletOptions;
  /** WalletConnect: project id (build config), relay URL override (tests) and the SDK factory. */
  wc?: WcOptions;
}

type Channel = 'internal' | 'content' | 'external';

export class BackgroundApp {
  readonly local: TypedStore;
  readonly session: TypedStore;
  readonly vault: VaultSession;
  readonly words: VaultWords;
  readonly jobs: JobStore;
  readonly grants: Grants;
  readonly ledger: RequestLedger;
  readonly wallet: WalletService;
  readonly wc: WalletConnectService;
  private readonly limits = {
    internal: new RateLimiter(60, 30, () => this.env.now()),
    content: new RateLimiter(10, 0.5, () => this.env.now()),
    review: new RateLimiter(3, 3 / 60, () => this.env.now()),
    external: new RateLimiter(20, 2, () => this.env.now()),
    unlock: new RateLimiter(5, 1 / 30, () => this.env.now()),
    /** Wallet provider: cheap reads (eth_chainId, eth_accounts) and result polls get their own buckets. */
    rpc: new RateLimiter(40, 10, () => this.env.now()),
    poll: new RateLimiter(20, 2, () => this.env.now()),
    /** Approval windows a site may open, per origin (like review). */
    prompt: new RateLimiter(3, 3 / 60, () => this.env.now()),
  };

  constructor(readonly env: ExtEnv, private readonly opts: AppOptions = {}) {
    this.local = new TypedStore(env.local);
    this.session = new TypedStore(env.session);
    this.vault = new VaultSession({ local: this.local, session: this.session, alarms: env.alarms, now: env.now, ...(opts.kdf ? { kdf: opts.kdf } : {}), ...(opts.allowWeakKdf ? { allowWeakKdf: true } : {}) });
    this.jobs = new JobStore(this.local, env.now);
    this.grants = new Grants(this.local, env.permissions, () => env.scripting, env.build.flavour === 'dev', env.now);
    this.ledger = new RequestLedger(env.session, env.now);
    this.wallet = new WalletService(this, { ...(opts.wallet ?? {}), ...(opts.kdf ? { kdf: opts.kdf } : {}), ...(opts.allowWeakKdf ? { allowWeakKdf: true } : {}) });
    this.wc = new WalletConnectService(this, opts.wc ?? {});
    this.words = new VaultWords({ session: this.session, now: env.now, walletPhrase: (fn) => this.wallet.store.withPhrase(fn), deviceKeyHash: async () => (await this.vault.record())?.keyHash });
  }

  /** Chains a pairing offer may name: Robinhood Chain (4663); the local devnet (31337) only in dev builds. */
  pairingChains(): number[] {
    return this.env.build.flavour === 'dev' ? [4663, 31337] : [4663];
  }

  /** One approval window per origin bucket (wallet provider). */
  takePrompt(origin: string): boolean {
    return this.limits.prompt.take(`prompt:${origin}`);
  }

  /** Called at worker start (every wake-up). Idempotent. */
  async boot(): Promise<void> {
    await this.env.session.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
    await this.vault.onAlarm(); // lock if the session timed out while the worker slept
    await this.wallet.store.onAlarm();
    await this.grants.reconcile().catch(() => []);
    await this.ensurePollAlarm();
    await this.env.alarms.create(ALARM_PRUNE, { periodInMinutes: 30 });
    // Reconnect WalletConnect sessions in the background (never blocks a message).
    void this.wc.wake().catch(() => undefined);
  }

  async onAlarm(name: string): Promise<void> {
    if (name === 'omega.autolock') {
      if ((await this.vault.onAlarm()) === 'locked') await this.audit('lock', 'Device key locked after inactivity');
    } else if (name === ALARM_WALLET_LOCK) {
      if ((await this.wallet.store.onAlarm()) === 'locked') await this.audit('lock', 'Wallet locked after inactivity');
    } else if (name === ALARM_POLL) {
      await this.pollNow();
    } else if (name === ALARM_PRUNE) {
      await this.ledger.prune();
    } else if (name === ALARM_WC) {
      await this.wc.wake();
    }
  }

  async pollNow(): Promise<number> {
    if (!this.opts.probe) return 0;
    const remaining = await this.jobs.poll(this.opts.probe);
    await this.ensurePollAlarm();
    return remaining;
  }

  async ensurePollAlarm() {
    const pending = this.jobs.pending(await this.jobs.all()).length;
    if (pending > 0) await this.env.alarms.create(ALARM_POLL, { delayInMinutes: 0.5, periodInMinutes: 0.5 });
    else await this.env.alarms.clear(ALARM_POLL);
  }

  // ---------------------------------------------------------------- dispatch
  async handle(raw: unknown, sender: MessageSender, channel: Channel): Promise<Response> {
    const rid = typeof raw === 'object' && raw !== null && typeof (raw as { id?: unknown }).id === 'string' ? String((raw as { id: string }).id).slice(0, 64) : 'unknown';
    const err = (code: ErrResponse['error']['code'], message: string): ErrResponse => ({ v: MESSAGE_VERSION, id: rid, ok: false, error: { code, message } });
    let info: SenderInfo;
    if (channel === 'internal') {
      const c = classifyInternal(sender, this.env.runtimeId, this.env.extensionOrigin);
      if ('rejected' in c) return err('forbidden_sender', c.reason);
      info = c;
    } else if (channel === 'content') {
      const c = classifyContent(sender, this.env.runtimeId, await this.grants.originSet(), this.env.build.flavour === 'dev');
      if ('rejected' in c) return err('forbidden_sender', c.reason);
      info = c;
    } else {
      const c = classifyExternal(sender, this.env.build.handoffOrigins, this.env.build.flavour === 'dev');
      if ('rejected' in c) return err('forbidden_sender', c.reason);
      info = c;
    }
    const claimed = typeof raw === 'object' && raw !== null ? (raw as { type?: unknown }).type : undefined;
    // The bucket follows the claimed type; parseRequest below handles the message as exactly that type.
    const limiter = channel === 'content' && claimed === 'dapp.rpc' ? this.limits.rpc : channel === 'content' && claimed === 'dapp.poll' ? this.limits.poll : this.limits[channel];
    if (!limiter.take(info.key)) return err('rate_limited', 'too many requests');

    let req;
    try {
      req = parseRequest(raw, channel);
    } catch (e) {
      return e instanceof MessageError ? err(e.code, e.message) : err('malformed', 'malformed request');
    }
    // Per origin, not per tab: a granted site that opens more tabs must not get more review windows (red team EXT-04).
    if (req.type === 'dapp.review' && !this.limits.review.take(info.kind === 'content' ? `review:${info.origin}` : info.key)) return err('rate_limited', 'too many review requests from this site');
    if ((req.type === 'vault.unlock' || req.type === 'vault.reencrypt') && !this.limits.unlock.take('unlock')) return err('rate_limited', 'too many unlock attempts; wait a moment');
    if ((req.type === 'wallet.unlock' || req.type === 'wallet.revealPhrase' || req.type === 'wallet.importKey') && !this.limits.unlock.take('wallet-unlock')) return err('rate_limited', 'too many password attempts; wait a moment');

    const mutating = MUTATING.has(req.type);
    if (mutating) {
      const prev = await this.ledger.begin(info.key, req.id);
      if (prev?.replay === 'pending') return err('in_progress', 'this request is already being processed; re-read state');
      if (prev?.replay === 'done') return prev.response ?? err('in_progress', 'already processed; re-read state');
    }
    let res: Response;
    try {
      const data = await this.exec(req.type, req.payload, info);
      res = { v: MESSAGE_VERSION, id: req.id, ok: true, data: toWire(data) };
    } catch (e) {
      if (!(e instanceof MessageError) && this.env.build.flavour === 'dev') console.warn('[omega] handler error', req.type, e instanceof Error ? e.message : 'unknown');
      res = e instanceof MessageError ? err(e.code, e.message) : err('internal', 'internal error');
      res.id = req.id;
    }
    if (mutating) await this.ledger.finish(info.key, req.id, NO_LEDGER_PAYLOAD.has(req.type) ? (res.ok ? { ...res, data: null } : res) : res);
    return res;
  }

  private async exec(type: RequestType, payload: unknown, info: SenderInfo): Promise<unknown> {
    const p = payload as never;
    if (WALLET_INTERNAL_TYPES.has(type)) return this.wallet.exec(type, payload, info);
    switch (type) {
      case 'state.get':
        return this.snapshot();
      case 'onboarding.complete': {
        const { choice } = p as PayloadOf<'onboarding.complete'>;
        await this.local.update(KEYS.profile, ProfileSchema, (cur) => ({ next: { ...cur, onboarded: true, choice, demo: choice === 'demo' ? true : cur.demo }, result: undefined }));
        await this.audit('onboarding', `First run finished (${choice})`);
        return this.snapshot();
      }
      case 'demo.set': {
        const { enabled } = p as PayloadOf<'demo.set'>;
        await this.local.update(KEYS.profile, ProfileSchema, (cur) => ({ next: { ...cur, demo: enabled }, result: undefined }));
        return this.snapshot();
      }
      case 'watch.set': {
        const { address, label } = p as PayloadOf<'watch.set'>;
        const checksummed = getAddress(address);
        await this.local.update(KEYS.profile, ProfileSchema, (cur) => ({ next: { ...cur, demo: false, watch: { address: checksummed, ...(label ? { label } : {}), addedAt: this.env.now() } }, result: undefined }));
        await this.audit('watch', `Watching ${checksummed} (read-only)`);
        return this.snapshot();
      }
      case 'watch.clear':
        await this.local.update(KEYS.profile, ProfileSchema, (cur) => {
          const { watch: _w, ...rest } = cur;
          return { next: rest, result: undefined };
        });
        return this.snapshot();
      case 'chain.select': {
        const { chainId } = p as PayloadOf<'chain.select'>;
        // Base only where this build offers it (capability matrix, src/shared/baseNetwork.ts).
        if (![4663, 46630, ...selectableRemoteChains(this.env.build.flavour)].includes(chainId)) throw new MessageError('invalid_payload', 'unsupported chain');
        await this.local.update(KEYS.profile, ProfileSchema, (cur) => ({ next: { ...cur, chainId }, result: undefined }));
        return this.snapshot();
      }
      case 'vault.create': {
        const { passphrase, label } = p as PayloadOf<'vault.create'>;
        const prof = await this.local.readOr(KEYS.profile, ProfileSchema);
        const rec = await this.vault.create(passphrase, label, prof.chainId);
        await this.audit('vault', `Device key "${label}" created on this device (${rec.kdf})`);
        return { keyHash: rec.keyHash, label: rec.label };
      }
      case 'vault.unlock': {
        const { passphrase } = p as PayloadOf<'vault.unlock'>;
        const settings = await this.local.readOr(KEYS.settings, SettingsSchema);
        try {
          await this.vault.unlock(passphrase, settings.idleLockMinutes * 60_000);
        } catch (e) {
          if (e instanceof MessageError && e.code === 'bad_passphrase') await this.audit('unlock', 'Unlock failed: wrong passphrase');
          throw e;
        }
        await this.audit('unlock', 'Device key unlocked');
        return { state: 'unlocked' };
      }
      case 'vault.reencrypt': {
        const { passphrase } = p as PayloadOf<'vault.reencrypt'>;
        const r = await this.vault.reencrypt(passphrase);
        if (r.upgraded) await this.audit('vault', `Device key re-encrypted with current settings (${r.kdf})`);
        return r;
      }
      case 'vault.lock':
        // "Lock now" locks everything: the device key, the built-in wallet and new backup words not used yet.
        await this.vault.lock('user');
        await this.words.clear();
        await this.wallet.store.lock();
        await this.audit('lock', 'Locked by you');
        return { state: await this.vault.state() };
      case 'vault.touch':
        await this.vault.touch();
        await this.wallet.store.touch();
        return { state: await this.vault.state() };
      case 'vault.selfTest':
        return this.vault.selfTest();
      case 'vault.pairAnswer': {
        const { offer, label } = p as PayloadOf<'vault.pairAnswer'>;
        const answer = await this.vault.pairAnswer(offer, label, this.pairingChains());
        await this.vault.touch();
        await this.audit('pair', `Answered a request to link this device's key to vault ${answer.vault} (code ${answer.sas}). Nothing is approved until the other device confirms it on chain.`);
        return answer;
      }
      case 'vault.wipe': {
        const { confirmText, backupAcknowledged } = p as PayloadOf<'vault.wipe'>;
        await this.vault.wipe(confirmText, backupAcknowledged);
        await this.audit('vault', 'Device key erased from this device');
        return this.snapshot();
      }
      case 'vault.signAction': {
        const { chainId: cid, vault: v, action: a } = p as PayloadOf<'vault.signAction'>;
        const action = { ...a, deviceKeyHash: a.deviceKeyHash as `0x${string}`, asset: a.asset as `0x${string}`, recipient: a.recipient as `0x${string}`, target: a.target as `0x${string}`, dataHash: a.dataHash as `0x${string}`, extra: a.extra as `0x${string}`, feeRecipient: a.feeRecipient as `0x${string}`, amount: BigInt(a.amount), maxFee: BigInt(a.maxFee), nonce: BigInt(a.nonce), expiry: BigInt(a.expiry) };
        const r = await this.vault.signAction({ chainId: cid, vault: v.toLowerCase() as `0x${string}` }, action);
        await this.vault.touch();
        await this.audit('vault', `Device key signed vault action type ${a.actionType} (nonce ${a.nonce}) for vault ${v} on chain ${cid}`);
        return r;
      }
      case 'vault.signPossession': {
        const { chainId: cid, vault: v, challengeHash } = p as PayloadOf<'vault.signPossession'>;
        const r = await this.vault.signPossession({ chainId: cid, vault: v.toLowerCase() as `0x${string}` }, challengeHash.toLowerCase() as `0x${string}`);
        await this.vault.touch();
        await this.audit('vault', `Device key proved possession for vault ${v} on chain ${cid}`);
        return r;
      }
      case 'vault.words.new': {
        const words = await this.words.create();
        await this.audit('vault', 'New vault backup words made on this device (shown once; kept in memory until used)');
        return { words };
      }
      case 'vault.words.check': {
        const { answers } = p as PayloadOf<'vault.words.check'>;
        const ok = await this.words.check(answers);
        await this.audit('vault', ok ? 'New vault backup words checked' : 'Vault backup words check did not match');
        return { ok };
      }
      case 'vault.words.clear':
        await this.words.clear();
        return { cleared: true };
      case 'vault.recoveryKey': {
        const { chainId: cid, source } = p as PayloadOf<'vault.recoveryKey'>;
        return this.words.recoveryKey(cid, source);
      }
      case 'vault.signRecoveryPossession': {
        const { chainId: cid, vault: v, challengeHash, source } = p as PayloadOf<'vault.signRecoveryPossession'>;
        const r = await this.words.signPossession({ chainId: cid, vault: v.toLowerCase() as `0x${string}` }, challengeHash.toLowerCase() as `0x${string}`, source);
        await this.audit('vault', `Backup words (${source === 'wallet' ? 'your wallet’s words' : 'new words'}) proved possession for vault ${v} on chain ${cid}`);
        return r;
      }
      case 'vault.signRecoveryRequest': {
        const { chainId: cid, vault: v, recoveryKeyHash, request: q, source } = p as PayloadOf<'vault.signRecoveryRequest'>;
        const request = { newDeviceKeyHash: q.newDeviceKeyHash.toLowerCase() as `0x${string}`, challengeHash: q.challengeHash.toLowerCase() as `0x${string}`, recoveryNonce: BigInt(q.recoveryNonce), expiry: BigInt(q.expiry) };
        const r = await this.words.signRecovery({ chainId: cid, vault: v.toLowerCase() as `0x${string}` }, recoveryKeyHash.toLowerCase() as `0x${string}`, request, source);
        await this.audit('vault', `Backup words signed a recovery of vault ${v} on chain ${cid} to this browser's device key`);
        return r;
      }
      case 'vaults.save': {
        const l = p as PayloadOf<'vaults.save'>;
        await this.local.update(KEYS.vaults, VaultLinksSchema, (cur) => {
          const prev = cur.vaults.find((x) => x.chainId === l.chainId && x.address === l.address);
          const next = { ...prev, ...l, addedAt: prev?.addedAt ?? this.env.now() };
          return { next: { vaults: [next, ...cur.vaults.filter((x) => x !== prev)].slice(0, 16) }, result: undefined };
        });
        await this.audit('vault', `Vault ${l.address} on chain ${l.chainId} saved on this device (${l.origin})`);
        return this.snapshot();
      }
      case 'vaults.remove': {
        const { chainId: cid, address } = p as PayloadOf<'vaults.remove'>;
        await this.local.update(KEYS.vaults, VaultLinksSchema, (cur) => ({ next: { vaults: cur.vaults.filter((x) => !(x.chainId === cid && x.address === address.toLowerCase())) }, result: undefined }));
        await this.audit('vault', `Vault ${address} removed from this device's list (nothing changed on chain)`);
        return this.snapshot();
      }
      case 'recovery.recordKit': {
        const { recoveryKeyHash } = p as PayloadOf<'recovery.recordKit'>;
        await this.local.write(KEYS.recovery, RecoverySchema, { recoveryKeyHash, kitCreatedAt: this.env.now() });
        await this.audit('recovery', 'Recovery kit created (only its public key hash is kept here)');
        return this.snapshot();
      }
      case 'recovery.recordVerified': {
        const { result } = p as PayloadOf<'recovery.recordVerified'>;
        await this.local.update(KEYS.recovery, RecoverySchema, (cur) => ({ next: { ...cur, lastResult: result, ...(result === 'match' ? { verifiedAt: this.env.now() } : {}) }, result: undefined }));
        await this.audit('recovery', result === 'match' ? 'Recovery kit verified on this device' : 'Recovery kit check did not match');
        return this.snapshot();
      }
      case 'jobs.list':
        return this.jobs.list();
      case 'jobs.create': {
        const input = p as PayloadOf<'jobs.create'>;
        const r = await this.jobs.create(input);
        if (r.created) await this.audit('job', `Prepared: ${input.summary}`);
        return { job: r.job, created: r.created, digest: this.jobs.digestOf(r.job) };
      }
      case 'jobs.event': {
        const { jobId, event } = p as PayloadOf<'jobs.event'>;
        const job = await this.jobs.event(jobId, event);
        if (event.type === 'USER_REJECTED') await this.audit('job', 'Rejected by you');
        return { job, digest: this.jobs.digestOf(job) };
      }
      case 'jobs.handoff': {
        const { jobId } = p as PayloadOf<'jobs.handoff'>;
        const base = this.env.build.webAppUrl;
        if (!base) throw new MessageError('unavailable', 'wallet signing needs the Omega website address, which this build does not have');
        if (!this.env.build.handoffOrigins.length) throw new MessageError('unavailable', 'this browser cannot receive the result from the Omega website; sign with the Omega wallet');
        const h = await this.jobs.handoff(jobId, remoteJobChains(this.env.build.flavour));
        // Fragment, not query: never sent to a server. Carries only the job id, a single-use token and our id.
        const url = `${base.replace(/\/$/, '')}/handoff#job=${jobId}&t=${h.token}&ext=${this.env.runtimeId}`;
        return { url, expiresAt: h.expiresAt };
      }
      case 'jobs.dismiss':
        await this.jobs.dismiss((p as PayloadOf<'jobs.dismiss'>).jobId);
        return this.jobs.list();
      case 'permissions.list':
        return this.grantsView();
      case 'permissions.grant': {
        const { origin } = p as PayloadOf<'permissions.grant'>;
        await this.grants.grant(origin);
        await this.audit('site', `Review access granted to ${origin}`, 'site');
        return this.grantsView();
      }
      case 'permissions.revoke': {
        const { origin } = p as PayloadOf<'permissions.revoke'>;
        await this.grants.revoke(origin);
        await this.wallet.dropConnection(origin);
        await this.audit('site', `Access revoked for ${origin}`, 'site');
        return this.grantsView();
      }
      case 'review.get': {
        const { reviewId } = p as PayloadOf<'review.get'>;
        const r = (await this.local.readOr(KEYS.reviews, ReviewsSchema)).reviews.find((x) => x.id === reviewId);
        if (!r) throw new MessageError('not_found', 'review not found');
        return r;
      }
      case 'review.decide': {
        const { reviewId, decision } = p as PayloadOf<'review.decide'>;
        await this.local.update(KEYS.reviews, ReviewsSchema, (cur) => ({ next: { reviews: cur.reviews.map((r) => (r.id === reviewId ? { ...r, decision } : r)) }, result: undefined }));
        return { ok: true };
      }
      case 'settings.update': {
        const patch = p as PayloadOf<'settings.update'>;
        await this.local.update(KEYS.settings, SettingsSchema, (cur) => ({ next: { ...cur, ...patch }, result: undefined }));
        if (patch.idleLockMinutes) {
          const s = await this.vault.liveSession();
          if (s) await this.session.write(KEYS.session, SessionSchema, { ...s, idleMs: patch.idleLockMinutes * 60_000 });
          await this.vault.touch();
          await this.wallet.store.setIdle(patch.idleLockMinutes * 60_000);
        }
        return this.snapshot();
      }
      case 'missions.mark': {
        const { missionId, stepId } = p as PayloadOf<'missions.mark'>;
        await this.local.update(KEYS.missions, MissionsSchema, (cur) => ({ next: { steps: { ...cur.steps, [`${missionId}/${stepId}`]: this.env.now() } }, result: undefined }));
        return this.snapshot();
      }
      case 'diagnostics.preview':
        return this.diagnostics();
      case 'addressBook.list':
        return this.addressBook();
      case 'addressBook.add': {
        const { address, label } = p as PayloadOf<'addressBook.add'>;
        const checksummed = getAddress(address);
        await this.local.update(KEYS.addressBook, AddressBookSchema, (cur) => {
          const rest = cur.entries.filter((e) => e.address.toLowerCase() !== checksummed.toLowerCase());
          if (rest.length >= ADDRESS_BOOK_MAX) throw new MessageError('conflict', `the address book holds at most ${ADDRESS_BOOK_MAX} entries`);
          return { next: { entries: [...rest, { address: checksummed, label: label.trim(), addedAt: this.env.now() }] }, result: undefined };
        });
        await this.audit('address-book', 'Saved an address to the address book (label and address stay out of the log)');
        return this.addressBook();
      }
      case 'addressBook.remove': {
        const { address } = p as PayloadOf<'addressBook.remove'>;
        await this.local.update(KEYS.addressBook, AddressBookSchema, (cur) => ({ next: { entries: cur.entries.filter((e) => e.address.toLowerCase() !== address.toLowerCase()) }, result: undefined }));
        return this.addressBook();
      }
      case 'audit.list':
        return (await this.local.readOr(KEYS.audit, AuditSchema)).entries.slice().reverse();
      // ---- content channel
      case 'dapp.hello':
        // `wallet: true` makes the page script announce the "Omega" wallet provider instead of the review-only one.
        if (await this.wallet.store.record()) return { name: WALLET_PROVIDER_NAME, canSign: true, wallet: true, canBlockOtherWallets: false };
        return { name: REVIEW_PROVIDER_NAME, canSign: false, wallet: false, canBlockOtherWallets: false };
      case 'dapp.review': {
        if (info.kind !== 'content') throw new MessageError('forbidden_sender', 'content only');
        const { tx } = p as PayloadOf<'dapp.review'>;
        const id = `rev_${Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
        const rec = { id, origin: info.origin, tabId: info.tabId, receivedAt: this.env.now(), tx, originFindings: checkOrigin(info.origin), decision: 'pending' as const };
        await this.local.update(KEYS.reviews, ReviewsSchema, (cur) => ({ next: { reviews: [rec, ...cur.reviews].slice(0, 20) }, result: undefined }));
        await this.audit('review', `Review requested by ${info.origin}`, 'site');
        await this.env.openPage(`dashboard.html#/review/${id}`, { window: true });
        return { reviewId: id, opened: true };
      }
      // ---- external (web app handoff)
      case 'handoff.get': {
        const { jobId, token } = p as PayloadOf<'handoff.get'>;
        return this.jobs.handoffGet(jobId, token);
      }
      case 'handoff.report': {
        const { jobId, token, txHash, chainId } = p as PayloadOf<'handoff.report'>;
        const r = await this.jobs.handoffReport(jobId, token, txHash as `0x${string}`, chainId);
        if (!r.duplicate) await this.audit('job', `Submitted from your wallet: ${txHash.slice(0, 10)}…`, 'chain');
        await this.ensurePollAlarm();
        return { state: r.job.state, duplicate: r.duplicate };
      }
      case 'handoff.reject': {
        const { jobId, token } = p as PayloadOf<'handoff.reject'>;
        const job = await this.jobs.handoffReject(jobId, token);
        return { state: job.state };
      }
    }
    throw new MessageError('unknown_type', 'unhandled type');
  }

  /**
   * Saved entries plus recent counterparties derived from this device's own submitted jobs: the contract each job
   * called and, for transfers, the recipient. Only addresses the user sent to; received transfers never appear.
   */
  async addressBook() {
    const [book, jobs, profile] = await Promise.all([this.local.readOr(KEYS.addressBook, AddressBookSchema), this.jobs.all(), this.local.readOr(KEYS.profile, ProfileSchema)]);
    const saved = new Set(book.entries.map((e) => e.address.toLowerCase()));
    const recent = new Map<string, { address: string; label: string; lastUsedAt: number }>();
    const sent = Object.values(jobs.jobs).filter((j) => !!j.txHash).sort((a, b) => b.updatedAt - a.updatedAt);
    for (const j of sent) {
      const m = j.material;
      const add = (a: string | undefined, label: string) => {
        if (!a || a.toLowerCase() === m.from.toLowerCase()) return;
        const k = a.toLowerCase();
        if (saved.has(k) || recent.has(k)) return;
        recent.set(k, { address: getAddress(a), label, lastUsedAt: j.updatedAt });
      };
      if (j.kind === 'transfer') add(m.recipient ?? m.to, 'Recent recipient');
      add(m.to, `Contract you used (${j.kind})`);
      if (recent.size >= 50) break;
    }
    return {
      entries: book.entries.map((e) => ({ ...e, source: 'user' as const })),
      recent: [...recent.values()].map((e) => ({ ...e, source: 'history' as const })),
      own: profile.watch ? { address: profile.watch.address, label: profile.watch.label ? `Your address (${profile.watch.label})` : 'Your watched address', source: 'user' as const } : null,
    };
  }

  async audit(kind: string, text: string, basis: AuditEntry['basis'] = 'local'): Promise<void> {
    const entry = { at: this.env.now(), kind, text: String(redact(text, { maskAddresses: false })), basis };
    await this.local.update(KEYS.audit, AuditSchema, (cur) => ({ next: { entries: [...cur.entries, entry].slice(-200) }, result: undefined }));
  }

  private async grantsView() {
    return (await this.grants.list()).map((g) => ({ origin: g.origin, grantedAt: g.grantedAt, findings: checkOrigin(g.origin) }));
  }

  async snapshot() {
    const [profile, settings, lock, vault, recovery, grants, jobs, reviews, missions, vaultLinks] = await Promise.all([
      this.local.readOr(KEYS.profile, ProfileSchema),
      this.local.readOr(KEYS.settings, SettingsSchema),
      this.vault.state(),
      this.vault.record(),
      this.local.readOr(KEYS.recovery, RecoverySchema),
      this.grantsView(),
      this.jobs.list(),
      this.local.readOr(KEYS.reviews, ReviewsSchema),
      this.local.readOr(KEYS.missions, MissionsSchema),
      this.local.readOr(KEYS.vaults, VaultLinksSchema),
    ]);
    const s = lock === 'unlocked' ? await this.vault.liveSession() : undefined;
    const walletPart = await this.wallet.snapshotPart();
    return {
      version: this.env.version,
      flavour: this.env.build.flavour,
      // Needs both the website address and a channel back (externally_connectable; absent in the Firefox build).
      handoffAvailable: !!this.env.build.webAppUrl && this.env.build.handoffOrigins.length > 0,
      profile,
      settings,
      lock,
      lockExpiresAt: s ? Math.min(s.lastActivity + s.idleMs, s.unlockedAt + s.absoluteMs) : null,
      vault: vault ? { label: vault.label, keyHash: vault.keyHash, createdAt: vault.createdAt, kdf: vault.kdf, chainId: vault.chainId } : null,
      recovery,
      vaults: vaultLinks.vaults,
      grants,
      jobs,
      reviews: reviews.reviews.filter((r) => r.decision === 'pending').map((r) => ({ id: r.id, origin: r.origin, receivedAt: r.receivedAt, findings: r.originFindings.length })),
      missions: missions.steps,
      ...walletPart,
      // Stored key material that exists but no longer parses (older schema, bit rot, tampering). The UI shows a
      // "could not be read" state with recovery guidance instead of offering Create (which the worker refuses anyway).
      unreadable: [
        ...(!vault && (await this.local.hasRaw(KEYS.vault)) ? ['vault' as const] : []),
        ...(!walletPart.wallet && (await this.local.hasRaw(WALLET_KEYS.wallet)) ? ['wallet' as const] : []),
      ],
    };
  }

  async diagnostics() {
    const snap = await this.snapshot();
    const audit = (await this.local.readOr(KEYS.audit, AuditSchema)).entries.slice(-50);
    const report = {
      generatedAt: new Date(this.env.now()).toISOString(),
      extension: { version: this.env.version, flavour: this.env.build.flavour, id: this.env.runtimeId },
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'n/a',
      state: {
        onboarded: snap.profile.onboarded,
        demo: snap.profile.demo,
        chainId: snap.profile.chainId,
        watching: snap.profile.watch ? snap.profile.watch.address : null,
        lock: snap.lock,
        deviceKey: snap.vault ? { present: true, kdf: snap.vault.kdf, createdAt: snap.vault.createdAt } : { present: false },
        recoveryKit: { created: !!snap.recovery.recoveryKeyHash, verified: !!snap.recovery.verifiedAt },
        sites: snap.grants.length,
        jobs: snap.jobs.map((j) => ({ kind: j.job.kind, state: j.job.state, chainId: j.job.material.chainId, updatedAt: j.job.updatedAt })),
        settings: snap.settings,
      },
      recentEvents: audit.map((e) => ({ at: new Date(e.at).toISOString(), kind: e.kind, text: e.text })),
      excluded: ['address book', 'device key container', 'session material', 'passphrases', 'transaction calldata', 'full addresses', 'site review payloads', 'handoff tokens'],
    };
    return redact(report, { maskAddresses: true });
  }
}

/** bigint → decimal string so responses survive structured cloning and JSON. */
export function toWire(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
}
