# Cost drivers and capacity

Numbers are planning estimates. Since 2026-12-14 / 2026-12-17 the API + indexer and the relayer run on Railway and
the static sites on Vercel (`infra/railway/README.md`, `infra/domains.md`).

## Cheap local / testnet setup (today)

- One laptop: anvil, Node 26, SQLite (`node:sqlite`), Foundry. Cost: zero.
- Live read-only index of HoodLock on 4663 via the public RPC at <= 5 req/s. Cost: zero, but slow and subject to
  rate limits; acceptable for development, not for production.
- Testnet (46630) and mainnet writes are made only by the founder's wallet (deployments) or the relayer's own
  signer; development uses anvil.

## Production cost drivers (in order)

1. **RPC requests.** Dominant cost. Per indexer cycle: 1 `finalized` block read, 1 reorg-window hash check,
   1 `eth_getLogs` per page, 1 `eth_getBlockByNumber` per block that contains logs (timestamps). Monitoring adds
   ~3 calls per chain per probe. Settlement reconciliation adds tens of `eth_call`s per run.
   Rough steady state at a 15 s poll: ~6 calls/cycle → ~35k calls/day/chain plus timestamp reads. Most paid
   providers price `eth_getLogs` higher than simple calls.
2. **Archive access.** Reconciliation at a past finalized block and backfill need historical state. Use a
   provider plan with archive access or limit reconciliation to `finalized` (recent) state.
3. **`eth_getLogs` range.** Providers cap block range and result count. The indexer adapts page size
   (`INDEXER_PAGE_SIZE`, `INDEXER_MIN_PAGE_SIZE`, `INDEXER_MAX_PAGE_SIZE`). A full backfill of Robinhood Chain
   (~137M blocks on 2026-12-14) costs roughly `blocks / pageSize` log calls: ~1,400 at 100k blocks/page; more if the
   provider caps ranges lower. Filtering by contract address keeps responses small.
4. **Storage.** Per event row ~0.5–1 KB including JSON args and indexes, so ~0.5–1 GB per 1M events. HoodLock had
   842 locks on 2026-12-14; total HoodLock + economics events will stay well under 1M for years. Snapshot bundles:
   ~1–2 KB per leaf with proof; 10k recipients ≈ 20 MB per epoch.
5. **Compute.** Settlement is a single-threaded bigint computation, seconds for thousands of locks. API is light.
6. **Egress.** CSV/JSON exports and proof downloads; cache headers keep it low.

## Proposed production capacity (initial)

- Dedicated RPC provider with archive access and a second provider for cross-checks.
- 2 small VMs (2 vCPU, 4 GB RAM, 40 GB SSD): VM1 indexer + settlement + monitoring; VM2 API behind a TLS reverse
  proxy/CDN. SQLite is sufficient at this scale; revisit Postgres only if write contention or multi-writer needs
  appear.
- Managed encrypted backups (object storage) per [backup-restore.md](backup-restore.md).
- Status page hosted separately (static).
- Ops console: internal only, behind SSO (see [ops-access.md](ops-access.md)).

Avoid premature distribution: no queues, no Kubernetes, no microservice mesh until load requires it.

## What would change the estimate

Many more chains, sub-second polling, per-user API endpoints, websockets, or a large increase in locks/receipts.
