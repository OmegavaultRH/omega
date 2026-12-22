/** OpenAPI 3.1 description of the public API v1 (served at /v1/openapi.json, written to services/api/openapi.json). */
import type { ApiConfig } from './server.ts';

const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
const uintString = { type: 'string', pattern: '^[0-9]+$', description: 'Unsigned integer in raw base units (decimal string).' };
const hex32 = { type: 'string', pattern: '^0x[0-9a-f]{64}$' };
const address = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' };
const addressLc = { type: 'string', pattern: '^0x[0-9a-f]{40}$' };
const agentPage = (item: unknown) => ({
  type: 'object',
  required: ['chainId', 'items', 'nextCursor', 'indexedTo'],
  properties: { chainId: { type: 'integer' }, items: { type: 'array', items: item }, nextCursor: { type: ['string', 'null'] }, indexedTo: { ...uintString, description: 'Last block the sources behind this answer are indexed to (inclusive).' } },
});

export function openApiDocument(cfg: Pick<ApiConfig, 'chains' | 'defaultChainId' | 'version' | 'rateLimitRps' | 'rateLimitBurst' | 'cacheMaxAge'>) {
  const chain = { name: 'chain', in: 'query', required: false, schema: { type: 'integer', enum: cfg.chains, default: cfg.defaultChainId }, description: 'Chain id. `chainId` is accepted as an alias (SDK compatibility).' };
  const limit = { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 500, default: 100 } };
  const cursor = { name: 'cursor', in: 'query', required: false, schema: { type: 'string', maxLength: 64 }, description: 'Opaque cursor from `nextCursor`. Items are newest first.' };
  const errors = {
    '400': { description: 'Invalid request', content: { 'application/json': { schema: ref('Error') } } },
    '404': { description: 'Not found', content: { 'application/json': { schema: ref('Error') } } },
    '429': { description: 'Rate limited (token bucket per client IP). Honour `Retry-After`.', headers: { 'Retry-After': { schema: { type: 'integer' } } }, content: { 'application/json': { schema: ref('Error') } } },
    '500': { description: 'Internal error', content: { 'application/json': { schema: ref('Error') } } },
  };
  const ok = (schema: unknown, description = 'OK') => ({ '200': { description, headers: { 'Cache-Control': { schema: { type: 'string' } }, 'X-Data-Freshness': { schema: { type: 'string' } } }, content: { 'application/json': { schema } } }, ...errors });
  const agentRoute = (summary: string, description: string, param: unknown, page: string) => ({
    get: {
      summary,
      description: `${description} Wallet-specific: not cached (no-store); path parameters are never logged.`,
      tags: ['agents'],
      parameters: [{ name: 'chain', in: 'path', required: true, schema: { type: 'integer', enum: cfg.chains } }, param, limit, cursor],
      responses: ok(ref(page)),
    },
  });
  const list = (summary: string, item: string, tag: string) => ({ get: { summary, tags: [tag], parameters: [chain, limit, cursor], responses: ok({ allOf: [ref('Page'), { type: 'object', properties: { items: { type: 'array', items: ref(item) }, provenance: ref('Provenance') } }] }) } });
  return {
    openapi: '3.1.0',
    info: {
      title: 'OMEGA public aggregate API',
      version: cfg.version,
      summary: 'Read-only public data on Omega platform earnings, the 40/50/10 split, buybacks/burns, reward epochs and HoodLock indexing.',
      description: [
        'Omega contract data is indexed from the published deployments file (@omega/chain OMEGA_DEPLOYMENTS); Robinhood Chain 4663 has the core contracts deployed (2026-12-15). A chain without a deployment returns empty revenue arrays and /v1/fees returns the approved starting values labelled source=approved-defaults, charged=false. HoodLock stats are real, indexed read-only from chain 4663.',
        'No wallet authentication. No cookies. Amounts are raw base-unit decimal strings per asset; amounts of different assets are never summed. Fiat values are not provided.',
        `Rate limit: token bucket per client IP, ${cfg.rateLimitRps} req/s, burst ${cfg.rateLimitBurst}. Cache: public max-age ${cfg.cacheMaxAge}s unless stated; wallet-specific responses are no-store.`,
        'Privacy: the server logs only method, route template, status, duration and a request id. Query strings, path parameters (addresses), IPs and user agents are not logged.',
        'Errors: `{ "error": { "code", "message", "requestId", "details"? } }`.',
      ].join('\n\n'),
      license: { name: 'UNLICENSED' },
    },
    servers: [
      { url: 'https://api.omegavault.tech', description: 'production' },
      { url: 'http://127.0.0.1:3500', description: 'local development' },
    ],
    tags: [{ name: 'meta' }, { name: 'revenue' }, { name: 'buyback' }, { name: 'rewards' }, { name: 'team' }, { name: 'registry' }, { name: 'hoodlock' }, { name: 'tokens' }, { name: 'agents' }, { name: 'export' }],
    paths: {
      '/v1/health': { get: { summary: 'Liveness', tags: ['meta'], responses: ok({ type: 'object', properties: { status: { const: 'ok' }, apiVersion: { const: '1' }, version: { type: 'string' }, time: { type: 'string', format: 'date-time' } } }) } },
      '/v1/status': { get: { summary: 'Indexer lag, finalized block and freshness per chain', tags: ['meta'], parameters: [{ ...chain, schema: { type: 'integer', enum: cfg.chains } }], responses: ok({ type: 'object', properties: { chains: { type: 'array', items: ref('Freshness') }, schemaVersion: { type: 'integer' }, settlementCodeVersion: { type: 'string' } } }) } },
      '/v1/meta': { get: { summary: 'SDK-compatible meta (ApiMeta)', tags: ['meta'], responses: ok({ type: 'object', properties: { apiVersion: { const: '1' }, indexerLagBlocks: { type: 'integer' }, finalizedBlock: uintString, chains: { type: 'array', items: { type: 'integer' } } } }) } },
      '/v1/revenue/summary': {
        get: {
          summary: 'Earnings per asset: received, refunded, realized (settled) vs pending, split, by product',
          tags: ['revenue'],
          parameters: [
            chain,
            { name: 'period', in: 'query', required: false, schema: { type: 'string', enum: ['all', '24h', '7d', '30d'], default: 'all' } },
            { name: 'from', in: 'query', required: false, schema: { type: 'string' }, description: 'Inclusive lower bound on block time: unix seconds or ISO 8601.' },
            { name: 'to', in: 'query', required: false, schema: { type: 'string' }, description: 'Exclusive upper bound on block time: unix seconds or ISO 8601.' },
          ],
          responses: ok(ref('RevenueSummary')),
        },
      },
      '/v1/revenue/receipts': list('Fee receipts (FeeCollector.FeeReceived) with current status', 'Receipt', 'revenue'),
      '/v1/allocations': list('40/50/10 settlements (RevenueRouter.SettlementExecuted)', 'Allocation', 'revenue'),
      '/v1/buybacks': list('Buyback attempts, failures and purchases (separate from burns)', 'BuybackEvent', 'buyback'),
      '/v1/burns': list('Burn queue, supply-reducing burns, irrecoverable transfers, failures', 'BurnEvent', 'buyback'),
      '/v1/team-ledger': list('Team bucket credits, withdrawals and disclosed destinations', 'TeamLedgerEvent', 'team'),
      '/v1/epochs': { get: { summary: 'Reward epochs: computed snapshots, onchain roots, funding/claims per asset', tags: ['rewards'], parameters: [chain], responses: ok({ type: 'object', properties: { items: { type: 'array', items: ref('Epoch') }, methodology: { type: 'object' }, provenance: ref('Provenance') } }) } },
      '/v1/rewards/epochs': { get: { summary: 'SDK-compatible epoch list (RewardEpoch page)', tags: ['rewards'], parameters: [chain, limit, cursor], responses: ok(ref('Page')) } },
      '/v1/epochs/{id}': {
        get: {
          summary: 'Epoch snapshot summary (root, block range, code version, allocations, methodology); include=full returns the reproducible bundle',
          tags: ['rewards'],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 0 } }, chain, { name: 'include', in: 'query', required: false, schema: { type: 'string', enum: ['summary', 'full'], default: 'summary' } }],
          responses: ok({ type: 'object' }),
        },
      },
      '/v1/epochs/{id}/proof/{address}': {
        get: {
          summary: 'Merkle claim data for one account (explicit request only; not cached; address not logged)',
          tags: ['rewards'],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 0 } }, { name: 'address', in: 'path', required: true, schema: address }, chain],
          responses: ok({ type: 'object', properties: { epoch: { type: 'integer' }, root: hex32, distributor: address, account: address, claims: { type: 'array', items: { type: 'object', properties: { asset: address, amount: uintString, leaf: hex32, proof: { type: 'array', items: hex32 } } } } } }),
        },
      },
      '/v1/contracts': { get: { summary: 'Contract registry: chain, address, deployment status, roles/upgradeability', tags: ['registry'], responses: ok({ type: 'object', properties: { items: { type: 'array', items: ref('ContractEntry') } } }) } },
      '/v1/fees': { get: { summary: 'Omega fee table: replayed from indexed OmegaFeeConfig events; the deployed rates while not yet indexed; the approved starting values (labelled, charged=false) on a chain without the contract', tags: ['registry'], parameters: [chain], responses: ok(ref('FeeTable')) } },
      '/v1/activity': { get: { summary: 'Aggregate counts and per-asset fee totals for swaps, fee wrappers, fee sinks and vaults (no user addresses)', tags: ['revenue'], parameters: [chain], responses: ok({ type: 'object' }) } },
      '/v1/hoodlock/stats': { get: { summary: 'HoodLock locker statistics reconstructed from indexed events (real data)', tags: ['hoodlock'], parameters: [chain], responses: ok(ref('HoodLockStats')) } },
      '/v1/export/{dataset}': {
        get: {
          summary: 'Machine-readable export (CSV or JSON)',
          tags: ['export'],
          parameters: [{ name: 'dataset', in: 'path', required: true, schema: { type: 'string', enum: ['receipts', 'allocations', 'buybacks', 'burns', 'team-ledger', 'epochs', 'hoodlock-events'].flatMap((d) => [`${d}.csv`, `${d}.json`]) } }, chain],
          responses: { '200': { description: 'Export', content: { 'text/csv': { schema: { type: 'string' } }, 'application/json': { schema: { type: 'object' } } } }, ...errors },
        },
      },
      '/v1/token-logo/{chain}/{address}': {
        get: {
          summary: "Creator logo of a launchpad token (Pons), re-encoded by Omega: 128×128 PNG without metadata. Never the creator's URL; not a verification.",
          description:
            'Only for tokens launched by a known launchpad (checked on chain against its factory). Refused with 409 when the name, symbol or picture resembles a verified token, a well-known asset or $OMEGA. Downloads are https-only (ipfs through one https gateway), public addresses only, size- and time-limited; only PNG, JPEG, WebP and GIF are decoded (never SVG). Verified tokens answer 404: the apps ship their logos.',
          tags: ['tokens'],
          parameters: [
            { name: 'chain', in: 'path', required: true, schema: { type: 'integer', enum: cfg.chains } },
            { name: 'address', in: 'path', required: true, schema: address },
          ],
          responses: {
            '200': { description: 'Creator picture (not verified)', headers: { 'X-Token-Logo': { schema: { type: 'string' }, description: '`creator; verified=no; launchpad=<id>`' }, ETag: { schema: { type: 'string' } }, 'Cache-Control': { schema: { type: 'string' } } }, content: { 'image/png': { schema: { type: 'string', format: 'binary' } } } },
            '304': { description: 'Not modified (If-None-Match)' },
            '409': { description: 'Looks like a verified token: picture withheld. `details.resembles`, `details.by` (name | symbol | image).', content: { 'application/json': { schema: ref('Error') } } },
            '503': { description: 'Too many downloads in progress; honour `Retry-After`.', content: { 'application/json': { schema: ref('Error') } } },
            ...errors,
          },
        },
      },
      '/v1/tokens/search': {
        get: {
          summary: 'Find tokens by ticker or name: Pons launches (v3, v2) and HoodLock-locked tokens on Robinhood Chain',
          description:
            'Case-insensitive. Order: exact symbol, symbol prefix, exact name, name prefix, then substring of symbol or name; ties newest first. A full 0x address returns that token if it is in the directory. The directory is built in the background from launchpad factory logs, indexed HoodLock locks and Multicall3 reads; `index.ready` is false until the first pass is done (results may be partial); a saved directory is restored on restart, so it is normally true at once. Names and symbols are chosen by token creators: hidden and bidi characters are stripped and lengths capped (symbol 32, name 100). Listing is not a verification. 404 on chains without a directory; 503 `busy` (with Retry-After) when uncached searches from all clients together exceed their time budget.',
          tags: ['tokens'],
          parameters: [
            { name: 'chain', in: 'query', schema: { type: 'integer', default: cfg.defaultChainId } },
            { name: 'q', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 64 } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 } },
          ],
          responses: ok(ref('TokenSearch')),
        },
      },
      '/v1/agent-wallets/{chain}/owner/{owner}': agentRoute(
        'Agent wallets created for an owner (WalletCreated of the indexed agent wallet factories), newest first',
        'Wallets the indexed factories (v1 and v2, from the deployments file) created FOR `owner`. A pointer, not an authority: fetch each `txHash` receipt and decode WalletCreated yourself, and re-check `owner()` on chain (ownership can be transferred). 404 `not_indexed` when no agent wallet factory is indexed on the chain.',
        { name: 'owner', in: 'path', required: true, schema: address },
        'AgentWalletPage',
      ),
      '/v1/agent-wallets/{chain}/{wallet}/proposals': agentRoute(
        'Requests (proposals) of one v2 agent wallet, newest first, with their indexed status',
        'Calldata is never served: fetch each `txHash` receipt and decode the Proposed log (hash, agent, id, expiresAt, calls) yourself, then re-read `proposals(hash)` on chain. `status` is what the index has seen; an expired request stays `pending`, as on chain. 404 `not_indexed` for a v1 wallet, an unknown wallet, or one created after the last indexer run.',
        { name: 'wallet', in: 'path', required: true, schema: address },
        'AgentProposalPage',
      ),
      '/v1/agent-wallets/{chain}/{wallet}/notes': agentRoute(
        'Notes of one v2 agent wallet (NoteSet, NoteUsed replayed), newest change first',
        '`allowed`: allowed now (a used note is cleared); `used`: used at least once. `txHash` is the last change; re-read `isNote(note)` on chain. 404 `not_indexed` like the proposals route.',
        { name: 'wallet', in: 'path', required: true, schema: address },
        'AgentNotePage',
      ),
      '/v1/openapi.json': { get: { summary: 'This document', tags: ['meta'], responses: { '200': { description: 'OpenAPI 3.1', content: { 'application/json': { schema: { type: 'object' } } } } } } },
    },
    components: {
      schemas: {
        Error: { type: 'object', required: ['error'], properties: { error: { type: 'object', required: ['code', 'message', 'requestId'], properties: { code: { type: 'string', enum: ['invalid_request', 'not_found', 'method_not_allowed', 'rate_limited', 'uri_too_long', 'busy', 'lookalike', 'internal'] }, message: { type: 'string' }, requestId: { type: 'string' }, details: { type: 'object', description: 'Machine-readable extras (e.g. token-logo `reason`, `resembles`, `by`).' } } } } },
        Page: { type: 'object', required: ['items', 'nextCursor'], properties: { items: { type: 'array' }, nextCursor: { type: ['string', 'null'] } } },
        Provenance: { type: 'object', properties: { source: { const: 'onchain' }, chainId: { type: 'integer' }, fromBlock: uintString, toBlock: uintString, finalizedBlock: uintString, generatedAt: { type: 'string', format: 'date-time' }, indexed: { type: 'boolean' } } },
        Freshness: { type: 'object', properties: { chainId: { type: 'integer' }, indexedTo: { type: ['string', 'null'] }, finalizedBlock: { type: ['string', 'null'] }, lagBlocks: { type: ['string', 'null'] }, lastUpdated: { type: ['string', 'null'] }, ageSeconds: { type: ['integer', 'null'] }, reorgsHandled: { type: 'integer' } } },
        AssetRef: { type: 'object', properties: { assetId: { type: 'string', description: '<chainId>:<address>; native = 0xeeee…eeee' }, symbol: { type: 'string', description: "'UNVERIFIED' when not in the verified asset list" }, decimals: { type: 'integer' } } },
        RevenueSummary: {
          type: 'object',
          properties: {
            apiVersion: { const: '1' },
            period: { type: 'string' },
            provenance: ref('Provenance'),
            byAsset: { type: 'array', items: { type: 'object', properties: { asset: ref('AssetRef'), received: uintString, refunded: uintString, realized: uintString, pending: uintString, allocated: { type: 'object', properties: { hoodlock: uintString, lockers: uintString, team: uintString, dust: uintString } }, byProduct: { type: 'array', items: { type: 'object', properties: { product: hex32, amount: uintString } } } } } },
            fiat: { type: 'null' },
          },
        },
        Receipt: { type: 'object', properties: { receiptKey: hex32, receiptId: hex32, productId: hex32, chainId: { type: 'integer' }, asset: ref('AssetRef'), status: { type: 'string', enum: ['received', 'settled', 'refunded'] }, block: uintString, blockTimestamp: { type: 'integer' }, txHash: hex32, logIndex: { type: 'integer' } } },
        Allocation: { type: 'object', properties: { settlementId: uintString, asset: { type: 'string' }, receiptCount: { type: 'integer' }, amount: uintString, toBuyback: uintString, toRewards: uintString, toTeam: uintString, dustCarried: uintString, block: uintString, txHash: hex32 } },
        BuybackEvent: { type: 'object', properties: { type: { type: 'string', enum: ['BuybackAttempted', 'BuybackAttemptFailed', 'LockPurchased'] }, amountIn: { type: ['string', 'null'] }, lockOut: { type: ['string', 'null'] }, txHash: hex32 } },
        BurnEvent: { type: 'object', properties: { type: { type: 'string' }, kind: { type: 'string', enum: ['queued', 'supply_reducing_burn', 'irrecoverable_transfer_not_supply_reduction', 'failed'] }, amount: { type: ['string', 'null'] }, txHash: hex32 } },
        TeamLedgerEvent: { type: 'object', properties: { type: { type: 'string' }, asset: { type: ['string', 'null'] }, amount: { type: ['string', 'null'] }, destination: { type: ['string', 'null'] }, txHash: hex32 } },
        Epoch: { type: 'object', properties: { epoch: { type: 'integer' }, status: { type: 'string', enum: ['open_or_unfunded', 'computed', 'published', 'vetoed'] }, computed: { type: ['object', 'null'] }, onchainRoot: { type: ['object', 'null'] }, perAsset: { type: 'array' } } },
        ContractEntry: { type: 'object', properties: { chainId: { type: 'integer' }, name: { type: 'string' }, address: { type: ['string', 'null'] }, status: { type: 'string' }, owner: { type: 'string' }, upgradeable: { type: ['boolean', 'null'] } } },
        FeeTable: {
          type: 'object',
          properties: {
            chainId: { type: 'integer' },
            source: { type: 'string', enum: ['onchain-events', 'deployment-start', 'approved-defaults'], description: 'onchain-events: replayed from indexed OmegaFeeConfig events. deployment-start: deployed, events not indexed yet; the rates it was deployed with. approved-defaults: not deployed on this chain.' },
            charged: { type: 'boolean', description: 'true: OmegaFeeConfig is deployed on this chain and fees are charged. false: not deployed, nothing is charged.' },
            address: { type: ['string', 'null'] },
            timelockSeconds: { type: 'integer' },
            capBps: { const: 100 },
            rows: { type: 'array', items: { type: 'object', properties: { key: { type: ['string', 'null'] }, productId: hex32, label: { type: 'string' }, appliesTo: { type: ['string', 'null'] }, bps: { type: 'integer' }, pending: { type: ['object', 'null'], properties: { bps: { type: 'integer' }, eta: { type: 'integer' } } } } } },
            provenance: ref('Provenance'),
          },
        },
        TokenSearch: {
          type: 'object',
          required: ['chainId', 'query', 'items', 'index'],
          properties: {
            chainId: { type: 'integer' },
            query: { type: 'string' },
            items: { type: 'array', items: { type: 'object', required: ['address', 'symbol', 'name', 'decimals', 'sources'], properties: { address: { type: 'string', pattern: '^0x[0-9a-f]{40}$' }, symbol: { type: 'string', maxLength: 32 }, name: { type: 'string', maxLength: 100 }, decimals: { type: 'integer', minimum: 0, maximum: 36 }, sources: { type: 'array', items: { type: 'string', enum: ['pons-v3', 'pons-v2', 'pons-v2-archived', 'pons-v2-legacy', 'hoodlock'] } } } } },
            index: { type: 'object', required: ['tokens', 'ready', 'toBlock'], properties: { tokens: { type: 'integer' }, ready: { type: 'boolean' }, toBlock: { type: ['string', 'null'], description: 'Last block of the launch-log scan' } } },
          },
        },
        AgentWalletPage: agentPage({ type: 'object', required: ['wallet', 'factory', 'version', 'blockNumber', 'txHash'], properties: { wallet: addressLc, factory: addressLc, version: { type: 'integer', enum: [1, 2] }, blockNumber: uintString, txHash: hex32 } }),
        AgentProposalPage: agentPage({ type: 'object', required: ['hash', 'id', 'agent', 'expiresAt', 'blockNumber', 'txHash', 'status'], properties: { hash: hex32, id: uintString, agent: addressLc, expiresAt: { ...uintString, description: 'Unix seconds.' }, blockNumber: uintString, txHash: hex32, status: { type: 'string', enum: ['pending', 'executed', 'rejected', 'cancelled'] } } }),
        AgentNotePage: agentPage({ type: 'object', required: ['note', 'allowed', 'used', 'blockNumber', 'txHash'], properties: { note: { ...uintString, description: 'uint256 note (decimal string).' }, allowed: { type: 'boolean' }, used: { type: 'boolean' }, blockNumber: uintString, txHash: hex32 } }),
        HoodLockStats: { type: 'object', properties: { chainId: { type: 'integer' }, locker: address, indexed: { type: 'boolean' }, totals: { type: ['object', 'null'] }, indexedRange: { type: ['object', 'null'] }, freshness: ref('Freshness') } },
      },
    },
  };
}
