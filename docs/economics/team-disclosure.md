# OMEGA team share disclosure

- 10% of every unit of OMEGA platform earnings that is settled by the RevenueRouter goes to the team destination.
- Status (2026-12-19): the RevenueRouter split is live. Since the $LOCK buyback contracts were bound, anyone can settle a fee receipt once it is an hour old, and 10% of it goes to the TeamTreasuryLedger.
- Team destination at deployment: 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c (the founder's wallet). Moving it to a multisig (Safe) is a planned follow-up.
- Changing the team destination is subject to the TeamTreasuryLedger timelock (7 days in the deployment config) and is visible on chain.
- The other 90% are fixed by contract: 40% buys and burns $LOCK (HoodLock), 50% goes to people who lock $OMEGA on HoodLock, paid weekly.
- Use of the team share: development, security reviews, infrastructure and operations.
