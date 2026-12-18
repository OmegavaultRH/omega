# Ops console access

`apps/ops` (Vite + React, port 3400) runs on localhost only and is gated by a **local development
passphrase**. That gate is not authentication. It exists so the console is not opened by accident on a dev
machine. It must never be exposed on a network.

## Today (local)

- `pnpm dev:ops` (or `pnpm --filter @omega/ops dev`) binds `127.0.0.1:3400`.
- The console reads `services/monitoring` at `VITE_OPS_MONITOR_URL` (default `http://127.0.0.1:3501`, also
  bound to localhost) and the public API at `VITE_OPS_API_URL`.
- Writing incidents (`PUT /ops/incidents`) requires the `x-ops-passphrase` header matching
  `OPS_DEV_PASSPHRASE`. Set it in your local env; never commit it; it protects nothing beyond localhost.

## What the console can and cannot do

Can: view service health, deployment/version, RPC health per chain, indexer lag, queue/job status, failed
settlement jobs, reconciliation discrepancies, redacted diagnostics, role assignments (read from indexed
`RoleGranted`/`RoleRevoked` events), and edit incident status (local JSON).

Cannot, by design: move funds, sign transactions, hold or display keys, show note plaintext, viewing keys, seed
phrases or recovery data, change revenue shares, grant or revoke roles. The role view is read-only. Any
authorized contract action (pause intake, veto a root) is done by the role holder's own wallet outside the
console and is recorded onchain. Today every Omega role on 4663 is held by the founder's single wallet; moving
roles to Safes is planned.

## Production requirements (before any deployment)

1. **Strong authentication:** SSO (OIDC) with phishing-resistant MFA (WebAuthn / passkeys / hardware keys). No
   shared passwords, no passphrase gate.
2. **Network:** not reachable from the public internet; behind an identity-aware proxy or VPN. Monitoring
   endpoints stay internal.
3. **Least privilege roles:**
   - `viewer`: all read views.
   - `incident-editor`: viewer + edit incidents / status page.
   - `ops-admin`: manages console user assignments. Separate from anyone holding onchain roles where possible.
4. **Separate production access:** production console and data are separate from dev/staging; different
   identities and approval for production access; access reviewed quarterly and removed on role change.
5. **Audit log:** every login and every write (incident edits) recorded with who/when/what, append-only,
   retained 1 year.
6. **Session hygiene:** short sessions (8 h), re-auth for writes, CSRF protection on write endpoints, strict
   CORS (no `*`), CSP.
7. **Data minimisation:** diagnostics are redacted server-side (addresses, long hex, URLs with credentials);
   the console never receives raw secrets to redact client-side.

## Onboarding / offboarding

Onboarding: request with justification, approval by a second person, role assigned, audit entry.
Offboarding: same day removal from SSO group; rotate any shared credentials the person could access (there
should be none).
