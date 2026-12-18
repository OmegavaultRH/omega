# Incident triage

Monitoring: `services/monitoring`.

## 1. Detect

Sources, in order of trust:

1. `services/monitoring` status (`GET http://127.0.0.1:3501/ops/status`) and the alert rules file in
   `services/monitoring` (RPC latency, finalized lag, indexer lag, job failures, discrepancies).
2. Reconciliation output from `services/settlement` (checks in `docs/settlement-policy.md` §5).
3. User or researcher reports (security reports follow [vulnerability-disclosure.md](vulnerability-disclosure.md)).
4. Chain explorers (https://robinhoodchain.blockscout.com) for independent confirmation.

## 2. Classify (first 15 minutes)

| Severity | Definition | Examples |
| --- | --- | --- |
| SEV-1 | Funds at risk, accounting wrong in a way that could pay out incorrectly, or key compromise suspected | reconciliation check 1–8 fails; root does not reproduce during challenge window; relayer submits an unexpected tx |
| SEV-2 | Public data wrong or stale beyond targets; a settlement or proposal job cannot run | indexer lag above critical threshold; API serving data older than freshness target; repeated reorg rollbacks |
| SEV-3 | Degraded but correct | one RPC slow; ops console unavailable; rate limiting a legitimate client |
| SEV-4 | Cosmetic / documentation | wrong label, typo in methodology page |

If unsure between two levels, pick the higher one and downgrade later.

## 3. Contain

- **Accounting discrepancy (SEV-1):** per `docs/settlement-policy.md` §5, a mismatch pauses intake
  (`FeeCollector.pause`, `PAUSER_ROLE`). Pause blocks only `collect`; refunds, settlement, claims and team
  withdrawals continue. Stop the settlement job from proposing roots (`SETTLEMENT_LIVE_GATED=true`).
  The FeeCollector is live on 4663; the pauser role is held by the founder's wallet.
- **Root does not reproduce:** guardian vetoes inside the challenge window (`vetoRoot`). See
  [rollback.md](rollback.md#reward-root).
- **Suspected reorg damage:** stop the indexer, check `reorgs` table, re-run from the last finalized
  checkpoint (see [rollback.md](rollback.md#indexer-data)).
- **Relayer misbehaviour:** stop the relayer service (`relay.omegavault.tech`). In live mode it holds only its own
  gas signer key (`RELAYER_SIGNER_KEY`, a Railway secret), never a user key; rotate it if it may be exposed
  (`docs/relayer.md`). Users can still withdraw from their own wallet while it is down; on anvil it uses unlocked
  dev accounts.
- **API serving wrong data:** stop the API or point it at a restored DB snapshot. The chain is the source of
  truth; nothing is lost by taking the API down.

## 4. Investigate

```sh
# Current service view (local)
curl -s http://127.0.0.1:3501/ops/status | jq '.overall, .alerts'
curl -s http://127.0.0.1:3501/ops/diagnostics | jq '.items[:20]'

# Indexer checkpoints, recent reorgs and job runs
sqlite3 "$OMEGA_DB_PATH" 'select * from checkpoints;'
sqlite3 "$OMEGA_DB_PATH" 'select * from reorgs order by rowid desc limit 10;'
sqlite3 "$OMEGA_DB_PATH" "select * from job_runs where status='error' order by rowid desc limit 20;"
```

Cross-check any suspicious number against a direct read-only `cast call` or the explorer before acting on it.

## 5. Communicate

- Open an incident in the ops console (incident editor, local JSON at `MONITOR_INCIDENTS_PATH`).
- Decide public messaging with [user-notification-policy.md](user-notification-policy.md); publish via
  [status-page.md](status-page.md). First public update within 60 minutes for SEV-1/2.
- One incident lead; one scribe keeps a timeline (UTC timestamps).

## 6. Resolve and review

- Mark the incident `resolved` only after monitoring is green for one full indexer cycle and reconciliation
  passes.
- SEV-1/2: blameless written review within 5 working days. Include timeline, root cause, what detection
  missed, and follow-up items with owners. Publish a public summary when users were affected.

## Never

- Never move funds "to safety". There is no admin path to move user or bucket funds, by design.
- Never change revenue shares (they are constants) or hot-fix a root outside the propose/veto process.
- Never paste raw logs containing addresses or URLs into public channels; use redacted diagnostics.
