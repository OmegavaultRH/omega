/**
 * OMEGA public aggregate API v1. Read-only, no wallet auth, no cookies. Data: indexed chain events + settlement
 * snapshots (SQLite). Privacy: the access log records only method, route template, status, duration and request
 * id — never query strings, path parameters (addresses), IPs or user agents.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { z } from 'zod';
import { dataVersion, schemaVersion, type Db } from '@omega/indexer';
import { codeVersion } from '@omega/settlement';
import * as D from './data.ts';
import * as AW from './agentWallets.ts';
import { HttpError, RateLimiter, Router, jsonBody, newRequestId, parseParams, parseQuery, toCsv, type Ctx, type Reply } from './http.ts';
import { openApiDocument } from './openapi.ts';
import { TokenLogoBusyError, type TokenLogoService } from './tokenLogo.ts';
import { cleanTokenText, type TokenSearchResult, type TokenSearchService } from './tokenSearch.ts';


/**
 * Browser-extension pages (the Omega extension on Chrome and Firefox) read this public, credential-free API.
 * Unpacked and store builds have different ids, so they are matched by scheme, not by id. Every route is GET-only,
 * sends no cookies and returns public data, so this widens nothing a plain `curl` could not already do.
 */
export function isExtensionOrigin(origin: string): boolean {
  return /^(chrome-extension|moz-extension):\/\/[a-z0-9-]{8,64}$/i.test(origin);
}

export interface ApiConfig {
  defaultChainId: number;
  chains: number[];
  rateLimitRps: number;
  rateLimitBurst: number;
  corsOrigins: '*' | string[];
  /** true: one trusted reverse proxy appends the client address as the LAST X-Forwarded-For entry. */
  trustProxy: boolean;
  /**
   * With trustProxy: how many trusted proxies append to X-Forwarded-For (default 1). The client address is the
   * entry `trustProxyHops` from the right; when the header has fewer entries the socket peer is used.
   */
  trustProxyHops?: number;
  /**
   * Header that a trusted edge OVERWRITES with the client address (e.g. `x-real-ip` on Railway). Takes precedence
   * over X-Forwarded-For. Only set this when the edge strips client-sent copies; otherwise clients choose their key.
   */
  clientIpHeader?: string;
  /** Concurrent /v1/export downloads (default 4). */
  maxExportsInFlight?: number;
  cacheMaxAge: number;
  /** Slowloris bounds (Node defaults are 60 s / 300 s). */
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  version: string;
  log?: (line: Record<string, unknown>) => void;
  now?: () => number;
  /** Creator-logo proxy (/v1/token-logo). Absent: the route answers 404 for every token (apps show identicons). */
  tokenLogos?: TokenLogoService | null;
  /** Token directory (/v1/tokens/search). Absent: the route answers 404. */
  tokenSearch?: TokenSearchService | null;
  /** Event-loop ms per second that uncached token searches may use, all clients together (default 200). */
  searchBudgetMsPerSec?: number;
}

export const DEFAULT_API_CONFIG: ApiConfig = {
  defaultChainId: 4663,
  chains: [4663, 46630, 31337],
  rateLimitRps: 5,
  rateLimitBurst: 30,
  corsOrigins: '*',
  trustProxy: false,
  cacheMaxAge: 15,
  version: '1.0.0',
};

const ADDRESS = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x-prefixed 20-byte hex address');
/** Canonical decimal integers only: no hex, exponent, sign, padding or leading zeros (one cache key per value). */
const DEC = (max: number) => z.string().regex(/^(0|[1-9]\d{0,14})$/, 'must be a decimal integer').transform(Number).pipe(z.number().int().min(0).max(max));
const ISO = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;
/** Cost in rate-limit tokens: full exports scan whole tables. */
const EXPORT_COST = 10;
/** A creator-logo request may trigger on-chain reads and one download (cached afterwards). */
const TOKEN_LOGO_COST = 2;
/** Aggregate responses are memoised for at most this long, and only while the indexed data is unchanged. */
const MEMO_MS = 5_000;
const MEMO_MAX = 256;
/** /v1/tokens/search: memo entries (results are small: at most SEARCH_MAX_LIMIT items) and their lifetime. */
const SEARCH_MEMO_MAX = 2_048;
const SEARCH_MEMO_MS = 30_000;
const SEARCH_MAX_LIMIT = 50;
/** Event-loop time that searches missing the memo may use, all clients together (ms per second; burst = 2 s worth). */
const SEARCH_BUDGET_MS_PER_SEC = 200;
/** Export bodies: rebuilt at most once a minute per dataset, total cache bounded. */
const EXPORT_MEMO_MS = 60_000;
const EXPORT_MEMO_BYTES = 128 * 1024 * 1024;
/** Downloads in flight at once (each holds a socket and its send buffer); more get 503 + Retry-After. */
const MAX_EXPORTS_IN_FLIGHT = 4;

/**
 * Memoise an aggregate handler (red team SVC-01). These endpoints replay every matching event on each request
 * (1.5 s for /v1/hoodlock/stats at 200k events), so without a memo one client within its rate limit could keep the
 * single-threaded API busy. Key: route + query string; valid while `dataVersion` is unchanged and for at most
 * MEMO_MS. Only successful replies are stored; the caller always gets a shallow copy (the server adds headers).
 */
export function memoHandler(db: Db, handler: (ctx: Ctx) => Reply, now: () => number = Date.now) {
  const memo = new Map<string, { v: string; at: number; reply: Reply }>();
  return (ctx: Ctx): Reply => {
    const key = ctx.url.search;
    const v = dataVersion(db);
    const t = now();
    const hit = memo.get(key);
    if (hit && hit.v === v && t - hit.at < MEMO_MS) {
      memo.delete(key);
      memo.set(key, hit);
      return { ...hit.reply, ...(hit.reply.headers ? { headers: { ...hit.reply.headers } } : {}) };
    }
    const reply = handler(ctx);
    memo.delete(key);
    while (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value!);
    memo.set(key, { v, at: t, reply: { ...reply } });
    return reply;
  };
}

export function buildRouter(db: Db, cfg: ApiConfig): Router {
  const chainOnly = DEC(2 ** 32).refine((c) => cfg.chains.includes(c), { message: `chain must be one of ${cfg.chains.join(', ')}` });
  const chainQ = chainOnly.default(cfg.defaultChainId);
  const limitQ = DEC(500).pipe(z.number().min(1)).default(100);
  const cursorQ = z
    .string()
    .max(64)
    .refine((c) => D.decodeCursor(c) !== null, 'invalid cursor')
    .optional();
  const listQ = z.object({ chain: chainQ, limit: limitQ, cursor: cursorQ }).strict();
  const after = (c?: string) => (c ? D.decodeCursor(c)! : undefined);
  const r = new Router();
  const now = cfg.now ?? Date.now;
  const memo = (h: (ctx: Ctx) => Reply) => memoHandler(db, h, now);

  r.get('/v1/health', () => ({ body: { status: 'ok', apiVersion: D.API_VERSION, version: cfg.version, time: new Date().toISOString() }, cache: 'no-store' }));

  r.get('/v1/status', memo((ctx) => {
    const q = parseQuery(z.object({ chain: chainOnly.optional() }).strict(), ctx.url);
    const chains = q.chain !== undefined ? [q.chain] : cfg.chains;
    return {
      body: {
        apiVersion: D.API_VERSION,
        version: cfg.version,
        schemaVersion: schemaVersion(db),
        settlementCodeVersion: codeVersion(),
        chains: chains.map((c) => D.freshness(db, c)),
        reorgHandling: 'finalized-tag cutoff; parent-hash check + rollback within a 128-block window',
        generatedAt: new Date().toISOString(),
      },
      cache: 5,
    };
  }));

  // SDK-compatible meta (packages/sdk revenueApi.ts → ApiMeta).
  r.get('/v1/meta', memo(() => {
    const f = D.freshness(db, cfg.defaultChainId);
    return { body: { apiVersion: D.API_VERSION, indexerLagBlocks: f.lagBlocks === null ? -1 : Number(f.lagBlocks), finalizedBlock: f.finalizedBlock ?? '0', chains: cfg.chains }, cache: 5 };
  }));

  const timeQ = z
    .string()
    .max(40)
    .transform((v, c) => {
      const t = /^(0|[1-9]\d{0,11})$/.test(v) ? Number(v) : ISO.test(v) ? Math.floor(Date.parse(v) / 1000) : NaN;
      if (!Number.isFinite(t)) {
        c.addIssue({ code: 'custom', message: 'must be unix seconds or ISO 8601' });
        return z.NEVER;
      }
      return t;
    })
    .optional();
  r.get('/v1/revenue/summary', memo((ctx) => {
    const q = parseQuery(z.object({ chain: chainQ, period: z.enum(['all', '24h', '7d', '30d']).default('all'), from: timeQ, to: timeQ }).strict(), ctx.url);
    return { body: D.revenueSummary(db, q.chain, q.period, { ...(q.from !== undefined ? { from: q.from } : {}), ...(q.to !== undefined ? { to: q.to } : {}) }) };
  }));

  r.get('/v1/revenue/receipts', (ctx) => {
    const q = parseQuery(listQ, ctx.url);
    return { body: { ...D.receipts(db, q.chain, q.limit, after(q.cursor)), provenance: D.provenance(db, q.chain, ['FeeCollector']) } };
  });

  r.get('/v1/allocations', (ctx) => {
    const q = parseQuery(listQ, ctx.url);
    return { body: { ...D.allocations(db, q.chain, q.limit, after(q.cursor)), provenance: D.provenance(db, q.chain, ['RevenueRouter']) } };
  });

  r.get('/v1/buybacks', (ctx) => {
    const q = parseQuery(listQ, ctx.url);
    return { body: { ...D.buybacks(db, q.chain, q.limit, after(q.cursor)), provenance: D.provenance(db, q.chain, ['BuybackExecutor']) } };
  });

  r.get('/v1/burns', (ctx) => {
    const q = parseQuery(listQ, ctx.url);
    return { body: { ...D.burns(db, q.chain, q.limit, after(q.cursor)), provenance: D.provenance(db, q.chain, ['BurnVerifier']) } };
  });

  r.get('/v1/team-ledger', (ctx) => {
    const q = parseQuery(listQ, ctx.url);
    return { body: { ...D.teamLedger(db, q.chain, q.limit, after(q.cursor)), provenance: D.provenance(db, q.chain, ['TeamTreasuryLedger']), note: 'Public ledger: amount, asset, transaction, disclosed destination. No payroll or personal data.' } };
  });

  r.get('/v1/epochs', memo((ctx) => {
    const q = parseQuery(z.object({ chain: chainQ }).strict(), ctx.url);
    return { body: { items: D.epochs(db, q.chain), methodology: D.METHODOLOGY, provenance: D.provenance(db, q.chain, ['RewardDistributor', 'RobinhoodLocker']) } };
  }));

  // SDK-compatible alias (packages/sdk revenueApi.ts → page(RewardEpoch)).
  r.get('/v1/rewards/epochs', memo((ctx) => {
    // `cursor` is accepted and ignored (nextCursor is always null; SDK callers may echo "null"). Memo keys include
    // it, but the memo is bounded (MEMO_MAX) and this handler is cheap.
    const q = parseQuery(z.object({ chain: chainQ, limit: limitQ, cursor: z.string().max(64).optional() }).strict(), ctx.url);
    const items = D.epochs(db, q.chain).slice(0, q.limit).map((e) => {
      const snap = D.epochSnapshot(db, q.chain, e.epoch);
      return {
        epoch: e.epoch,
        startsAt: snap ? new Date(Number(snap.epochStart) * 1000).toISOString() : new Date(0).toISOString(),
        endsAt: snap ? new Date(Number(snap.epochEnd) * 1000).toISOString() : new Date(0).toISOString(),
        status: (e.status === 'published' ? 'published' : e.status === 'computed' ? 'computing' : 'gated') as 'published' | 'computing' | 'gated',
        totalEligibleWeight: e.computed?.totalWeight ?? null,
        allocation: null,
        claimed: null,
        merkleRoot: e.onchainRoot?.root ?? e.computed?.root ?? null,
        methodologyUrl: null,
      };
    });
    return { body: { items, nextCursor: null } };
  }));

  r.get('/v1/epochs/:id', (ctx) => {
    const p = parseParams(z.object({ id: DEC(1e9) }), ctx.params);
    const q = parseQuery(z.object({ chain: chainQ, include: z.enum(['summary', 'full']).default('summary') }).strict(), ctx.url);
    const snap = D.epochSnapshot(db, q.chain, p.id);
    const listed = D.epochs(db, q.chain).find((e) => e.epoch === p.id) ?? null;
    if (!snap && !listed) throw new HttpError(404, 'not_found', `epoch ${p.id} has no snapshot or onchain record`);
    const body = snap
      ? q.include === 'full'
        ? { snapshot: snap, methodology: D.METHODOLOGY, record: listed }
        : {
            epoch: p.id,
            root: snap.root,
            snapshotHash: snap.snapshotHash,
            totalWeight: snap.totalWeight.toString(),
            epochStart: snap.epochStart.toString(),
            epochEnd: snap.epochEnd.toString(),
            blockRange: snap.input.blockRange,
            codeVersion: snap.codeVersion,
            policy: snap.policy,
            allocations: snap.allocations,
            leafCount: snap.leaves.length,
            proposal: snap.proposal,
            record: listed,
            methodology: D.METHODOLOGY,
            fullBundle: `/v1/epochs/${p.id}?include=full`,
          }
      : { epoch: p.id, root: null, record: listed, methodology: D.METHODOLOGY };
    return { body };
  });

  // Wallet-specific: only on explicit request; never cached by shared caches; path params are never logged.
  r.get('/v1/epochs/:id/proof/:address', (ctx) => {
    const p = parseParams(z.object({ id: DEC(1e9), address: ADDRESS }), ctx.params);
    const q = parseQuery(z.object({ chain: chainQ }).strict(), ctx.url);
    const snap = D.epochSnapshot(db, q.chain, p.id);
    if (!snap) throw new HttpError(404, 'not_found', `epoch ${p.id} has no snapshot`);
    return {
      body: { epoch: p.id, chainId: q.chain, distributor: snap.distributor, root: snap.root, account: p.address.toLowerCase(), claims: D.proofFor(snap, p.address) },
      cache: 'no-store',
    };
  });

  r.get('/v1/contracts', memo(() => ({ body: { items: D.contractRegistry(db), note: D.registryNote(db) }, cache: 60 })));

  r.get('/v1/fees', memo((ctx) => {
    const q = parseQuery(z.object({ chain: chainQ }).strict(), ctx.url);
    return { body: D.feeTable(db, q.chain), cache: 30 };
  }));

  r.get('/v1/activity', memo((ctx) => {
    const q = parseQuery(z.object({ chain: chainQ }).strict(), ctx.url);
    return { body: D.activity(db, q.chain) };
  }));

  r.get('/v1/hoodlock/stats', memo((ctx) => {
    const q = parseQuery(z.object({ chain: chainQ }).strict(), ctx.url);
    return { body: D.hoodlockStats(db, q.chain) };
  }));

  const datasets = {
    receipts: (c: number) => D.receipts(db, c, 100_000).items,
    allocations: (c: number) => D.allocations(db, c, 100_000).items,
    buybacks: (c: number) => D.buybacks(db, c, 100_000).items,
    burns: (c: number) => D.burns(db, c, 100_000).items,
    'team-ledger': (c: number) => D.teamLedger(db, c, 100_000).items,
    epochs: (c: number) => D.epochs(db, c).map((e) => ({ epoch: e.epoch, status: e.status, root: e.onchainRoot?.root ?? e.computed?.root ?? null, totalWeight: e.computed?.totalWeight ?? null, perAsset: e.perAsset })),
    'hoodlock-events': (c: number) => D.hoodlockEvents(db, c, 100_000).items,
  } as const;
  // Red team SVC-03: a 200k-row export is ~35 MB and ~0.5 s of CPU to build. Built once per data version (and at
  // most once a minute) and kept as one Buffer that every concurrent download shares, instead of a fresh string
  // per request (50 concurrent downloads reached 2.4 GB RSS and starved every other route).
  const exportMemo = new Map<string, { v: string; at: number; buf: Buffer }>();
  let exportMemoBytes = 0;
  r.get('/v1/export/:dataset', (ctx) => {
    const m = /^([a-z-]+)\.(csv|json)$/.exec(ctx.params.dataset ?? '');
    if (!m || !(m[1]! in datasets)) throw new HttpError(404, 'not_found', `unknown export; use one of ${Object.keys(datasets).map((d) => `${d}.csv|.json`).join(', ')}`);
    const q = parseQuery(z.object({ chain: chainQ }).strict(), ctx.url);
    const fname = `omega-${m[1]}-${q.chain}.${m[2]}`;
    const headers = { 'content-disposition': `attachment; filename="${fname}"` };
    const contentType = m[2] === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8';
    const key = `${m[1]}.${m[2]}:${q.chain}`;
    const v = dataVersion(db);
    const hit = exportMemo.get(key);
    if (hit && hit.v === v && now() - hit.at < EXPORT_MEMO_MS) return { body: hit.buf, contentType, headers };
    const rows = datasets[m[1] as keyof typeof datasets](q.chain) as Record<string, unknown>[];
    const buf = Buffer.from(m[2] === 'csv' ? toCsv(rows) : jsonBody({ dataset: m[1], chainId: q.chain, provenance: D.freshness(db, q.chain), items: rows }));
    if (hit) (exportMemo.delete(key), (exportMemoBytes -= hit.buf.length));
    if (buf.length <= EXPORT_MEMO_BYTES) {
      while (exportMemoBytes + buf.length > EXPORT_MEMO_BYTES && exportMemo.size) {
        const [k, e] = exportMemo.entries().next().value!;
        exportMemo.delete(k);
        exportMemoBytes -= e.buf.length;
      }
      exportMemo.set(key, { v, at: now(), buf });
      exportMemoBytes += buf.length;
    }
    return { body: buf, contentType, headers };
  });

  // Creator logos of launchpad tokens, re-encoded (src/tokenLogo.ts). 200 image/png | 404 none | 409 lookalike.
  const LOGO_NONE_TEXT: Record<string, string> = {
    verified_in_app: 'This token has a verified logo inside the Omega apps.',
    not_a_launch: 'No known launchpad launched this token, so there is no creator logo to show.',
    no_logo: 'The creator did not set a logo.',
    bad_url: 'The creator logo address is not allowed (only https and ipfs are used).',
    fetch_failed: 'The creator logo could not be downloaded within the limits.',
    bad_image: 'The creator logo is not a PNG, JPEG, WebP or GIF image, or could not be read.',
    unsupported_chain: 'Creator logos are only read on Robinhood Chain.',
  };
  r.get('/v1/token-logo/:chain/:address', async (ctx) => {
    const p = parseParams(z.object({ chain: chainOnly, address: ADDRESS }).strict(), ctx.params);
    const svc = cfg.tokenLogos;
    if (!svc || !svc.chains.includes(p.chain)) throw new HttpError(404, 'not_found', LOGO_NONE_TEXT.unsupported_chain!, { reason: 'unsupported_chain' });
    let res;
    try {
      res = await svc.get(p.chain, p.address);
    } catch (e) {
      if (e instanceof TokenLogoBusyError) throw Object.assign(new HttpError(503, 'busy', 'too many logo downloads in progress; retry shortly'), { retryAfter: 2 });
      throw e;
    }
    if (res.kind === 'lookalike') throw new HttpError(409, 'lookalike', `This token's ${res.by} looks like ${res.resembles}, so its picture is not shown. Check the address.`, { resembles: res.resembles, by: res.by });
    if (res.kind === 'none') throw new HttpError(404, 'not_found', LOGO_NONE_TEXT[res.reason] ?? 'No creator logo.', { reason: res.reason });
    const headers = {
      etag: res.etag,
      'x-token-logo': `creator; verified=no; launchpad=${res.launchpad}`,
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': 'cross-origin',
      'content-disposition': 'inline; filename="token-logo.png"',
    };
    if (ctx.req.headers['if-none-match'] === res.etag) return { status: 304, body: '', contentType: 'image/png', headers, cache: 3600 };
    return { body: res.png, contentType: 'image/png', headers, cache: 3600 };
  });

  // Token search for the swap picker (src/tokenSearch.ts): an in-memory directory built in the background.
  // Memo key: chain + the query as the directory sees it (cleaned, lower-cased), always computed at the maximum limit
  // and sliced, so `limit` variants and invisible-character variants of one query share an entry (RT6-API-01).
  // Searches that miss the memo draw on a global CPU-time budget: past it they answer 503 busy instead of queueing
  // more work on the event loop (every other route shares it).
  const searchMemo = new Map<string, { v: number; ready: boolean; at: number; res: TokenSearchResult }>();
  const budgetCap = (cfg.searchBudgetMsPerSec ?? SEARCH_BUDGET_MS_PER_SEC) * 2;
  const searchBudget = { ms: budgetCap, at: now() };
  r.get('/v1/tokens/search', (ctx) => {
    const q = parseQuery(
      z
        .object({
          chain: DEC(2 ** 32).default(cfg.defaultChainId),
          q: z.string().trim().min(1, 'q must be 1 to 64 characters').max(64, 'q must be 1 to 64 characters'),
          limit: DEC(SEARCH_MAX_LIMIT).pipe(z.number().min(1)).default(20),
        })
        .strict(),
      ctx.url,
    );
    const dir = cfg.tokenSearch?.directory(q.chain);
    if (!dir) throw new HttpError(404, 'not_found', 'Token search is not available on this chain.', { reason: 'unsupported_chain' });
    const key = `${q.chain}|${cleanTokenText(q.q, 64).toLowerCase()}`;
    const t = now();
    let hit = searchMemo.get(key);
    if (!(hit && hit.v === dir.viewVersion && hit.ready === dir.ready && t - hit.at < SEARCH_MEMO_MS)) {
      const rate = cfg.searchBudgetMsPerSec ?? SEARCH_BUDGET_MS_PER_SEC;
      searchBudget.ms = Math.min(budgetCap, searchBudget.ms + ((t - searchBudget.at) / 1000) * rate);
      searchBudget.at = t;
      if (searchBudget.ms <= 0) throw Object.assign(new HttpError(503, 'busy', 'token search is busy; retry shortly'), { retryAfter: 1 });
      const t0 = performance.now();
      const res = dir.search(q.q, SEARCH_MAX_LIMIT);
      searchBudget.ms -= performance.now() - t0;
      hit = { v: dir.viewVersion, ready: dir.ready, at: t, res };
      searchMemo.delete(key);
      while (searchMemo.size >= SEARCH_MEMO_MAX) searchMemo.delete(searchMemo.keys().next().value!);
      searchMemo.set(key, hit);
    }
    return { body: { chainId: q.chain, query: q.q, items: hit.res.items.slice(0, q.limit), index: hit.res.index }, cache: 30 };
  });

  // Agent wallets (src/agentWallets.ts): pointers to on-chain events for clients whose RPC refuses log searches. Items
  // carry the transaction hash; clients verify each one by its receipt. Wallet-specific: no-store, path never logged.
  const agentQ = z.object({ limit: limitQ, cursor: cursorQ }).strict();
  const agentReply = (chain: number, body: unknown): Reply => {
    const f = D.freshness(db, chain);
    return { body, cache: 'no-store', headers: f.indexedTo ? { 'x-data-freshness': `indexedTo=${f.indexedTo}; finalized=${f.finalizedBlock ?? 'unknown'}; ageSeconds=${f.ageSeconds ?? 'unknown'}` } : {} };
  };
  const notIndexedWallet = (chain: number) => new HttpError(404, 'not_found', `not an indexed v2 agent wallet on chain ${chain} (v1 wallet, unknown wallet, or created after the last indexer run)`, { reason: 'not_indexed' });
  r.get('/v1/agent-wallets/:chain/owner/:owner', (ctx) => {
    const p = parseParams(z.object({ chain: chainOnly, owner: ADDRESS }).strict(), ctx.params);
    const q = parseQuery(agentQ, ctx.url);
    const res = AW.agentWalletsOf(db, p.chain, p.owner, q.limit, after(q.cursor));
    if (!res) throw new HttpError(404, 'not_found', `agent wallets are not indexed on chain ${p.chain}`, { reason: 'not_indexed' });
    return agentReply(p.chain, res);
  });
  r.get('/v1/agent-wallets/:chain/:wallet/proposals', (ctx) => {
    const p = parseParams(z.object({ chain: chainOnly, wallet: ADDRESS }).strict(), ctx.params);
    const q = parseQuery(agentQ, ctx.url);
    const res = AW.agentWalletProposals(db, p.chain, p.wallet, q.limit, after(q.cursor));
    if (!res) throw notIndexedWallet(p.chain);
    return agentReply(p.chain, res);
  });
  r.get('/v1/agent-wallets/:chain/:wallet/notes', (ctx) => {
    const p = parseParams(z.object({ chain: chainOnly, wallet: ADDRESS }).strict(), ctx.params);
    const q = parseQuery(agentQ, ctx.url);
    const res = AW.agentWalletNotes(db, p.chain, p.wallet, q.limit, after(q.cursor));
    if (!res) throw notIndexedWallet(p.chain);
    return agentReply(p.chain, res);
  });

  r.get('/v1/openapi.json', () => ({ body: openApiDocument(cfg), cache: 300 }));
  return r;
}

/** Rate-limit key: IPv4 address, or the /64 prefix of an IPv6 address (one host usually controls a whole /64). */
export function normalizeIp(ip: string): string {
  const a = ip.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const v4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(a);
  if (v4) return v4[1]!;
  if (!a.includes(':')) return a;
  const [head = '', tail = ''] = a.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = a.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/**
 * Client key for rate limiting (red team API-01, SVC-02).
 * - `clientIpHeader` (e.g. `x-real-ip`): a header the trusted edge overwrites with the client address. If it is
 *   absent or not an IP address the socket peer is used (fail closed: never a client-chosen key).
 * - `trustProxy`: the client address is the entry `hops` from the RIGHT of X-Forwarded-For (the entries a trusted
 *   proxy appended). Earlier entries are client-controlled and are never used. Non-IP values fall back to the peer.
 */
export function clientKey(req: IncomingMessage, trustProxy: boolean, opts: { hops?: number; ipHeader?: string } = {}): string {
  const peer = () => normalizeIp(req.socket.remoteAddress ?? 'unknown');
  const header = (name: string) => {
    const v = req.headers[name.toLowerCase()];
    return (Array.isArray(v) ? v.join(',') : v)?.split(',').map((x) => x.trim()) ?? [];
  };
  const ipOrPeer = (v: string | undefined) => {
    const a = v?.replace(/^\[|\](:\d+)?$/g, '').replace(/%.*$/, '').replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, '$1');
    return a && isIP(a) ? normalizeIp(a) : peer();
  };
  if (opts.ipHeader) return ipOrPeer(header(opts.ipHeader).pop());
  if (trustProxy) {
    const xs = header('x-forwarded-for').filter(Boolean);
    const hops = Math.max(1, Math.floor(opts.hops ?? 1));
    return ipOrPeer(xs.length >= hops ? xs[xs.length - hops] : undefined);
  }
  return peer();
}

/** Headers a proxy or CDN may use for the client address. Only their names and shape are ever logged. */
export const CLIENT_IP_HEADERS = ['x-real-ip', 'x-forwarded-for', 'forwarded', 'x-envoy-external-address', 'x-client-ip', 'true-client-ip', 'cf-connecting-ip', 'fly-client-ip', 'x-cluster-client-ip'] as const;

const ipOf = (v: string) => v.trim().replace(/^for=/i, '').replace(/^"|"$/g, '').replace(/^\[|\](:\d+)?$/g, '').replace(/%.*$/, '').replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, '$1');
/** RFC 5737 TEST-NET-1. Never a real client: the probe in infra/railway/README.md sends addresses from it. */
const isTestNet = (ip: string) => /^192\.0\.2\.\d{1,3}$/.test(ip);
const peerKind = (ip: string | undefined): 'loopback' | 'private' | 'public' | 'unknown' => {
  const a = (ip ?? '').replace(/^::ffff:/i, '');
  if (!isIP(a)) return 'unknown';
  if (a === '::1' || /^127\./.test(a)) return 'loopback';
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.)/.test(a) || /^f[cd]|^fe80/i.test(a)) return 'private';
  return 'public';
};

/**
 * Which client-IP headers a request carries, without any address (privacy rule above): per header the number of
 * entries, how many parse as IP addresses, and which entries are in TEST-NET-1; plus the kind of socket peer.
 * `probe` is true when any entry is in TEST-NET-1, i.e. the request is the edge test from infra/railway/README.md.
 * Returns null when the request has none of these headers.
 */
export function clientIpHeaderReport(req: IncomingMessage) {
  const headers: Record<string, { entries: number; ips: number; testNet: boolean[] }> = {};
  let probe = false;
  for (const name of CLIENT_IP_HEADERS) {
    const raw = req.headers[name];
    if (raw === undefined) continue;
    const parts = (Array.isArray(raw) ? raw.join(',') : raw).split(name === 'forwarded' ? /[,;]/ : ',').map((x) => x.trim()).filter((x) => (name === 'forwarded' ? /^for=/i.test(x) : x !== ''));
    const ips = parts.map(ipOf);
    const testNet = ips.map(isTestNet);
    probe ||= testNet.some(Boolean);
    headers[name] = { entries: parts.length, ips: ips.filter((x) => isIP(x)).length, testNet };
  }
  if (!Object.keys(headers).length) return null;
  return { headers, peer: peerKind(req.socket.remoteAddress), probe };
}

export function createApiServer(db: Db, partial: Partial<ApiConfig> = {}): Server {
  const cfg: ApiConfig = { ...DEFAULT_API_CONFIG, ...partial };
  const router = buildRouter(db, cfg);
  const limiter = new RateLimiter(cfg.rateLimitRps, cfg.rateLimitBurst, cfg.now);
  let exportsInFlight = 0;
  const maxExports = cfg.maxExportsInFlight ?? MAX_EXPORTS_IN_FLIGHT;
  const keyOpts = { ...(cfg.trustProxyHops ? { hops: cfg.trustProxyHops } : {}), ...(cfg.clientIpHeader ? { ipHeader: cfg.clientIpHeader } : {}) };
  const log = cfg.log ?? ((l) => process.stdout.write(JSON.stringify(l) + '\n'));
  // Debug aid for the API_CLIENT_IP_HEADER decision (infra/railway/README.md): log ONCE which client-IP headers
  // the first proxied request carries. TEST-NET-1 probes are logged too, at most one line a minute (so a stranger's
  // probe cannot use up the operator's). Header names and shape only, never an address.
  let trafficLogged = false;
  let probeLoggedAt = -Infinity;
  const clock = cfg.now ?? Date.now;
  const noteIpHeaders = (req: IncomingMessage) => {
    if (trafficLogged && clock() - probeLoggedAt < 60_000) return;
    const r = clientIpHeaderReport(req);
    if (!r) return;
    if (r.probe ? clock() - probeLoggedAt < 60_000 : trafficLogged) return;
    if (r.probe) probeLoggedAt = clock();
    else trafficLogged = true;
    log({ t: new Date().toISOString(), level: 'debug', msg: 'client_ip_headers', kind: r.probe ? 'probe' : 'traffic', ...r, keyedBy: cfg.clientIpHeader ?? (cfg.trustProxy ? 'x-forwarded-for' : 'socket') });
  };

  const send = (res: ServerResponse, ctx: { requestId: string; origin?: string | undefined }, reply: Reply, method: string) => {
    const status = reply.status ?? 200;
    const isStr = typeof reply.body === 'string';
    const payload = Buffer.isBuffer(reply.body) ? reply.body : isStr ? (reply.body as string) : jsonBody(reply.body);
    const h: Record<string, string> = {
      'content-type': reply.contentType ?? 'application/json; charset=utf-8',
      'x-request-id': ctx.requestId,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-api-version': D.API_VERSION,
      ...(reply.headers ?? {}),
    };
    const cache = reply.cache ?? (status >= 400 ? 'no-store' : cfg.cacheMaxAge);
    h['cache-control'] = cache === 'no-store' ? 'no-store' : `public, max-age=${cache}, stale-while-revalidate=${cache * 2}`;
    if (cfg.corsOrigins === '*') h['access-control-allow-origin'] = '*';
    else {
      // Always vary on Origin in allowlist mode, or a shared cache replays one origin's CORS answer to another.
      h['vary'] = 'Origin';
      if (ctx.origin && (cfg.corsOrigins.includes(ctx.origin) || isExtensionOrigin(ctx.origin))) h['access-control-allow-origin'] = ctx.origin;
    }
    h['access-control-expose-headers'] = 'x-request-id, retry-after, x-ratelimit-remaining, x-data-freshness, x-token-logo';
    res.writeHead(status, h);
    res.end(method === 'HEAD' ? undefined : payload);
    return status;
  };

  const headersTimeout = cfg.headersTimeoutMs ?? 10_000;
  const requestTimeout = cfg.requestTimeoutMs ?? 30_000;
  const server = createServer({ headersTimeout, requestTimeout, keepAliveTimeout: 5_000, connectionsCheckingInterval: Math.min(1_000, Math.max(50, Math.floor(headersTimeout / 2))) }, async (req, res) => {
    const started = Date.now();
    const requestId = newRequestId();
    const method = req.method ?? 'GET';
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    let route = 'unmatched';
    let status = 500;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      // Compatibility: packages/sdk sends `chainId`; the canonical parameter is `chain`.
      if (url.searchParams.has('chainId') && !url.searchParams.has('chain')) {
        url.searchParams.set('chain', url.searchParams.get('chainId')!);
        url.searchParams.delete('chainId');
      }
      if (method === 'OPTIONS') {
        // Never answer "null": sandboxed iframes and file: pages send Origin: null and would match it.
        const allow = cfg.corsOrigins === '*' ? '*' : origin && origin !== 'null' && (cfg.corsOrigins.includes(origin) || isExtensionOrigin(origin)) ? origin : undefined;
        res.writeHead(204, {
          ...(allow ? { 'access-control-allow-origin': allow } : {}),
          'access-control-allow-methods': 'GET, HEAD, OPTIONS',
          'access-control-allow-headers': 'accept, content-type',
          'access-control-max-age': '600',
          vary: 'Origin',
        });
        res.end();
        status = 204;
        route = 'preflight';
        return;
      }
      noteIpHeaders(req);
      const rl = limiter.take(clientKey(req, cfg.trustProxy, keyOpts), url.pathname.startsWith('/v1/export/') ? EXPORT_COST : url.pathname.startsWith('/v1/token-logo/') ? TOKEN_LOGO_COST : 1);
      if (!rl.ok) throw Object.assign(new HttpError(429, 'rate_limited', 'Too many requests; retry later.'), { retryAfter: rl.retryAfterSeconds });
      if (url.pathname.length > 256 || (req.url ?? '').length > 2048) throw new HttpError(414, 'uri_too_long', 'request URI too long');
      if (url.pathname.startsWith('/v1/export/')) {
        if (exportsInFlight >= maxExports) throw Object.assign(new HttpError(503, 'busy', 'too many exports in progress; retry shortly'), { retryAfter: 5 });
        exportsInFlight++;
        res.once('close', () => exportsInFlight--);
      }
      const m = router.match(method, url.pathname);
      if (m === 'method_not_allowed') throw new HttpError(405, 'method_not_allowed', 'only GET, HEAD and OPTIONS are supported');
      if (!m) throw new HttpError(404, 'not_found', 'no such endpoint; see /v1/openapi.json');
      route = m.route.template;
      const ctx: Ctx = { req, res, url, params: m.params, requestId, route };
      const reply = await m.route.handler(ctx);
      // Freshness of the chain this request is about (not always the default chain).
      const qc = url.searchParams.get('chain');
      const fr = D.freshness(db, qc !== null && /^\d{1,10}$/.test(qc) && cfg.chains.includes(Number(qc)) ? Number(qc) : cfg.defaultChainId);
      reply.headers = { 'x-ratelimit-remaining': String(rl.remaining), ...(fr.indexedTo ? { 'x-data-freshness': `indexedTo=${fr.indexedTo}; finalized=${fr.finalizedBlock ?? 'unknown'}; ageSeconds=${fr.ageSeconds ?? 'unknown'}` } : {}), ...(reply.headers ?? {}) };
      status = send(res, { requestId, origin }, reply, method);
    } catch (e) {
      const he = e instanceof HttpError ? e : new HttpError(500, 'internal', 'internal error');
      const headers: Record<string, string> = {};
      const ra = (e as { retryAfter?: number }).retryAfter;
      if (ra) headers['retry-after'] = String(ra);
      status = send(res, { requestId, origin }, { status: he.status, body: { error: { code: he.code, message: he.message, requestId, ...(he.details !== undefined ? { details: he.details } : {}) } }, headers, cache: 'no-store' }, method);
      if (!(e instanceof HttpError)) log({ t: new Date().toISOString(), level: 'error', requestId, route, error: (e as Error).name });
    } finally {
      // Redacting access log: route template only.
      log({ t: new Date().toISOString(), requestId, method, route, status, ms: Date.now() - started });
    }
  });
  server.maxHeadersCount = 64;
  return server;
}
