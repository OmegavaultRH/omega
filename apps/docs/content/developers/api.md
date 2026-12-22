---
title: Public API
section: developers
order: 3
summary: Principles for the public aggregate API and where its endpoint reference lives.
status: Live
---

# Public API

> Status: Live. Base URL: `https://api.omegavault.tech/v1`. The full, machine-readable endpoint list is in the
> [API endpoint reference](../../../../services/api/openapi.json) (also served live at
> `https://api.omegavault.tech/v1/openapi.json`).

## Purpose

The API serves **public aggregate data**: Omega product fees by product and chain, 40/50/10 allocations, buyback and
burn ledger, reward epochs and proofs, team ledger, contract registry, the fee table, HoodLock statistics and indexer
freshness. Everything it returns can be reproduced from chain data.

No Omega contract is deployed yet, so the fee, allocation, buyback, burn, team-ledger and epoch lists are empty
today. HoodLock statistics, the fee table (starting values, `"charged": false`) and indexer status are live.

## Endpoints

| Endpoint | Returns |
| --- | --- |
| `GET /v1/health` | Liveness: `status`, `apiVersion`, `version`, `time` |
| `GET /v1/status` | Indexer state per chain: `indexedTo`, `finalizedBlock`, `lagBlocks`, `ageSeconds`, `reorgsHandled` |
| `GET /v1/meta` | `apiVersion`, `indexerLagBlocks`, `finalizedBlock`, `chains` |
| `GET /v1/fees` | The Omega fee table: `capBps`, `timelockSeconds`, `charged`, `rows[]` with `key`, `label`, `bps` |
| `GET /v1/activity` | Counts of Omega swaps, fee-contract use and vault actions (all zero until deployment) |
| `GET /v1/hoodlock/stats` | Totals reconstructed from HoodLock locker events |
| `GET /v1/revenue/summary`, `/v1/revenue/receipts` | Omega product fees received |
| `GET /v1/allocations`, `/v1/buybacks`, `/v1/burns`, `/v1/team-ledger` | The 40/50/10 split and where each part went |
| `GET /v1/epochs`, `/v1/rewards/epochs`, `/v1/epochs/{id}`, `/v1/epochs/{id}/proof/{address}` | Weekly reward epochs and claim proofs |
| `GET /v1/contracts` | Omega contract registry: the deployed Robinhood Chain addresses from the published deployments file; contracts not deployed yet are listed as `not deployed` |
| `GET /v1/agent-wallets/{chain}/owner/{owner}`, `/v1/agent-wallets/{chain}/{wallet}/proposals`, `/v1/agent-wallets/{chain}/{wallet}/notes` | Agent wallets created for an owner, and a v2 agent wallet's requests and notes, each with the transaction that emitted it (no calldata). For apps whose RPC refuses log searches: verify each entry by its transaction receipt and re-read the state on chain. Not cached; addresses are not logged |
| `GET /v1/export/{dataset}` | CSV or JSON downloads, e.g. `hoodlock-events.csv`, `receipts.json` |
| `GET /v1/token-logo/{chain}/{address}` | The creator picture of a launchpad token (Pons), redrawn by Omega as a 128×128 PNG without metadata. `404` = no picture (also for tokens whose logo ships in the apps), `409` = the name, symbol or picture looks like a well-known token (`details.resembles`). Not a verification of the token |

```sh
curl https://api.omegavault.tech/v1/health
# {"status":"ok","apiVersion":"1","version":"1.0.0","time":"2026-12-15T11:58:38.380Z"}
```

## Principles

### No wallet auth for public data
Public endpoints need no account, no signature and no API key.

### No address harvesting
- The API does not log which wallet addresses are looked up beyond short-lived operational logs.
- Per-address reward detail is returned only for an address the caller asks about, and is not cached by address
  in analytics.
- No third-party trackers. No fingerprinting.

### Versioning
- Path-versioned: `/v1/...`. Every response carries an `x-api-version` header.
- Additive changes only within a major version. Breaking changes get a new major version and an overlap period,
  announced in the [changelog](../changelog.md).

### Rate limits
- A token bucket per client IP protects the service. Responses carry `x-ratelimit-remaining`; when the bucket is
  empty the API answers `429` with `Retry-After`.
- Limits are for infrastructure protection, not monetization. Core security data is not paywalled.

### Methods and CORS
- `GET` and `HEAD` only (plus `OPTIONS` preflight). No credentials, no cookies.
- Browsers may call the API from OMEGA's own sites (omegavault.tech, app.omegavault.tech). From your own server,
  script or `curl`, any client can call it.

### Pagination
- Cursor-based: `?limit=` (1 to 500, default 100) and `?cursor=`. Lists return `items` and `nextCursor`
  (`null` on the last page).
- Ordering is deterministic (block number, transaction index, log index).

### Freshness
List responses carry a `provenance` block, and every response carries an `x-data-freshness` header
(`indexedTo`, `finalized`, `ageSeconds`):

```json
{
  "items": [],
  "nextCursor": null,
  "provenance": {
    "source": "onchain",
    "chainId": 4663,
    "fromBlock": "0",
    "toBlock": "0",
    "finalizedBlock": "138641857",
    "generatedAt": "2026-12-15T11:58:39.442Z",
    "indexed": false
  }
}
```

Amounts are decimal **strings** of base units, with token address and decimals. Never floats.

### Error schema

```json
{
  "error": {
    "code": "not_found",
    "message": "epoch 1 has no snapshot or onchain record",
    "requestId": "5ad9ef4b-4adf-4a45-beee-85cbefd4c449"
  }
}
```

Codes are stable strings. HTTP status matches the class (`400` validation, `404` not found, `405` wrong method,
`429` rate limited, `503` upstream or indexer unavailable). The same id is in the `x-request-id` header.

### Webhooks
None. Webhooks are not offered.

## Exports
`GET /v1/export/{dataset}` with `dataset` one of `receipts`, `allocations`, `buybacks`, `burns`, `team-ledger`,
`epochs` or `hoodlock-events`, followed by `.csv` or `.json`.
