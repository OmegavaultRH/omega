---
title: Wallet security screening
section: user
order: 8
summary: What transaction screening checks, how to read its findings, and its hard limits.
status: Live
---

# Wallet security screening

Screening looks at a transaction or approval **before you sign it** and explains what it does.
It is free. You do not need `$OMEGA` to use it.

> Status: Live. Decoding of common approvals, transfers, permits and multicalls, allowance review and
> address lookalike checks run on your device. **No external threat feed is connected yet**, so "known malicious
> indicator" findings cannot appear until one is.

## What it checks

- **Decoded call.** What function is being called, using a verified ABI when one is available.
- **Approvals.** Unlimited approvals, unexpected spenders, risky permit signatures.
- **Recipients and contracts.** Unknown contracts, unexpected recipients, and addresses that look like ones in your
  address book (same first or last characters, a common "address poisoning" trick).
- **Simulation.** Expected asset changes, when a simulation is available.
- **Existing allowances.** Which apps can spend your tokens today, with a revoke option.

## How findings are shown

Each finding says how sure we are:

| Label | Meaning |
| --- | --- |
| Known malicious indicator | Matches a known bad address or pattern from a source we name |
| Heuristic | Looks risky by rule (for example an unlimited approval). Might be fine |
| Unknown | We could not verify something (for example no verified ABI) |

Each finding says **why**, and offers a next step: reject, inspect, verify independently, or revoke.

## Limits you must know

- **False positives happen.** A warning can flag something that is fine.
- **False negatives happen.** A new scam may not be flagged at all.
- **"No known risk found" does not mean safe.** It only means none of our checks matched.
- **A function name proves nothing.** A contract can call a function `claimReward` and still drain you.
- **Simulation is a snapshot.** State can change between simulation and execution.
- **OMEGA cannot block signatures in other wallets.** Screening only covers flows that go through OMEGA.
  If you sign directly in your wallet, on another site, OMEGA does not see it and cannot stop it.
- OMEGA never shows a single "security score" or a green "safe" badge.

## Privacy

Where possible, checks run on your device. Some checks may call a third party (an RPC node or a simulation
provider). When that happens, the provider can see the transaction and your address. OMEGA tells you before it
makes such a call. OMEGA does not track wallet addresses for analytics.

## Revoking an allowance

OMEGA builds an `approve(spender, 0)` transaction. You review it and sign it in your own wallet. It costs gas.
Allowances are read from on-chain Approval events over a bounded block range, and the range is shown.

:::details Technical detail
Simulation uses the correct chain, sender, calldata, value and
block context; results show their block and freshness.
:::
