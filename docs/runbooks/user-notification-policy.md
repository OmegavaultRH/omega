# User notification policy

## Principles

- Tell users what affects them, quickly and plainly. Do not hide discrepancies (the Transparency product shows
  them by design).
- Omega has no user accounts or emails by default. Channels are public: status page, Transparency banner, in-app
  notice (web, extension, mobile), docs changelog, official social channels.
- Never contact users via a channel that requests keys, seeds or signatures. Every notice repeats:
  "Omega will never ask for your recovery phrase or keys."

## When to notify

| Situation | Notify? | Channel | Deadline |
| --- | --- | --- | --- |
| Funds at risk in an Omega contract | Yes | all channels + in-app blocking banner | as soon as confirmed, target 1 h |
| Reward root vetoed / re-proposed | Yes | Transparency epoch page, status page | same day |
| Accounting discrepancy shown on Transparency | Yes | Transparency (automatic) + status page if > 24 h | automatic |
| Intake paused (`FeeCollector.pause`) | Yes | status page, Transparency | within 1 h |
| Public data delayed beyond freshness target | Yes | status page | within 1 h |
| Security vulnerability fixed, no user impact | Advisory | docs changelog | at disclosure date |
| Personal data exposure (e.g. addresses logged against policy) | Yes, plus legal assessment | status page + direct where possible | per law; target 72 h |
| Third-party outage (RPC, explorer) affecting Omega | If user-visible | status page | within 2 h |

## Content

Each notice states: what happened, when (UTC), who is affected, what is not affected, what users should do,
when the next update comes. No speculation, no blame, no reassurance we cannot back ("funds are safe" only if
verified, and phrased as "we have found no impact on ...").

## Wallet-specific information

Never published. A user who asks about their own rewards gets the per-address proof only on explicit request
(`/v1/epochs/:id/proof/:address`), which is not logged.

## Approvals

SEV-1/2 notices: incident lead + one other team member review the text before publishing. Notices that involve
personal data also get a legal assessment.
