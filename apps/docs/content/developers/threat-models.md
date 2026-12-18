---
title: Threat models
section: developers
order: 7
summary: Where the security design notes for each surface and protocol are kept.
status: Live
---

# Threat models

Security design notes are kept in the repository next to the code they describe. Each states what the module
protects, what it does not, and its assumptions.

| Surface / protocol | File | State |
| --- | --- | --- |
| Key lifecycle (generation, storage, pairing, revocation, recovery) | `docs/key-lifecycle.md` | Written |
| Privacy pools and relayer | `docs/privacy-notes.md`, `docs/relayer.md` | Written |
| Quantum Privacy Pools | `docs/quantum-privacy-pools.md` | Written |
| Fee settlement, buyback, burn | `docs/settlement-policy.md` | Written |
| Weekly rewards and HoodLock eligibility | `docs/reward-policy.md` | Written |
| Operations and roles | `docs/runbooks/` (access and incident runbooks) | Partial |

Architecture decisions are kept in the repository under `docs/adr/`.
Post-quantum feasibility: `docs/pq-feasibility-report.md`.

## Cross-cutting assumptions

- The user's device is trusted for its own keys while unlocked. Malware on an unlocked device is out of scope for
  what OMEGA can prevent.
- Robinhood Chain consensus, the sequencer, Ethereum settlement, bridges and token contracts are external
  dependencies with classical security.
- RPC providers, relayers and the OMEGA API can observe metadata (IP, queried addresses, timing).
