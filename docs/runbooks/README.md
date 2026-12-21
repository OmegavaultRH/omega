# Runbooks

Operational procedures for the OMEGA services (`services/*`) and the ops console (`apps/ops`).

**Current state (2026-12-18).** Omega's core contracts are on Robinhood Chain mainnet (4663) since 2026-12-15
(`contracts/deployments/4663/omega.json`), the privacy add-on since 2026-12-17 (`privacy.json`). Running services:
the public API and indexer at `api.omegavault.tech` and the privacy relayer with the ASP at `relay.omegavault.tech`
(Railway, `infra/railway/README.md`); the website, web app and docs are on Vercel (`infra/domains.md`). The
`settlement` and `monitoring` services are defined but not created yet, and weekly settlement stays gated until the
economics add-on and $OMEGA exist. Where a step needs infrastructure that does not exist yet, it says so.

| Runbook | Use it when |
| --- | --- |
| [incident-triage.md](incident-triage.md) | Anything looks wrong: alert, user report, discrepancy |
| [vulnerability-disclosure.md](vulnerability-disclosure.md) | Someone reports a security issue |
| [rollback.md](rollback.md) | A service release misbehaves, or a root must be vetoed |
| [recovery-rto-rpo.md](recovery-rto-rpo.md) | Planning or executing recovery; targets per component |
| [status-page.md](status-page.md) | Publishing incident status to users |
| [user-notification-policy.md](user-notification-policy.md) | Deciding whether, when and how to tell users |
| [dependency-failure.md](dependency-failure.md) | RPC, explorer, chain, or package dependency fails |
| [settlement-operations.md](settlement-operations.md) | Epoch computation, root proposal, reconciliation, buyback proposals |
| [base-fee-keeper.md](base-fee-keeper.md) | Moving Omega fees collected on Base to Robinhood Chain (flush, settle, bridge, track) |
| [backup-restore.md](backup-restore.md) | Backing up or restoring the SQLite store |
| [data-retention.md](data-retention.md) | What data is kept, for how long, and how it is deleted |
| [cost-drivers.md](cost-drivers.md) | Sizing local/testnet vs production; what costs money |
| [ops-access.md](ops-access.md) | Who can open the ops console and what it can do |

User-facing feature states use only the labels in `packages/domain/src/maturity.ts`: Live, Launching soon,
Coming soon. Runbook steps say plainly whether they can run today.

Ground rules that apply to every runbook:

- No runbook step moves user funds, signs with a user key, or reads note plaintext. The backend is a data
  service, not a custodian (`docs/architecture.md`).
- No runbook step writes to Robinhood Chain mainnet (4663) or testnet (46630) except the role-holder actions it
  names, sent from the role holder's own wallet. Rehearsals use anvil and anvil's default dev accounts only.
- Never paste keys, seed phrases, RPC URLs with credentials, or user addresses into tickets or chat.
  Use the redacted diagnostics view in `apps/ops`.
