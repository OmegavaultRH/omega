# Security policy

Omega contracts hold real funds on Robinhood Chain (4663). Contracts are not upgradeable, so we would much rather
hear about a problem from you than from an attacker.

## Reporting a vulnerability

**Contact: the team on Telegram, [t.me/omegavault](https://t.me/omegavault)** (or X, [@OmegaVault_](https://x.com/OmegaVault_)).
Ask for a private channel first and send no details in public chats. These are the only official channels.

Please do **not** open a public GitHub issue, pull request or discussion for a security problem.

Send:
1. the affected component (contract and address, app, service or package) and commit or version;
2. reproduction steps or a proof of concept (a Foundry test against a local fork is ideal);
3. the impact you expect and any conditions it needs.

Never include anyone's private key, seed phrase, device key, recovery kit or privacy-note secret. Omega will never
ask you for one.

## Rules of engagement

- Reproduce on a local chain or a local fork (`anvil --fork-url https://rpc.mainnet.chain.robinhood.com`, `forge test`).
  Do not test against mainnet contracts with value, other users' funds, or the hosted services in a way that degrades
  them for others.
- Do not access, change or delete data that is not yours; stop and report as soon as you reach it.
- Give us reasonable time to fix before public disclosure. Default embargo: 90 days, shorter if a fix ships earlier,
  coordinated with you if the issue is being exploited.

Good-faith research that follows these rules will not be pursued by Omega.

## Scope

In scope:
- Omega contracts in `contracts/src` and the deployed instances listed in `contracts/deployments/4663/`
  (vaults and the ML-DSA-65 verifier, privacy pools, Quantum Privacy Pools and shielded-action adapters, PLONK
  verifiers and circuits in `contracts/circuits`, the governed fee table, fee wrappers, swap router and adapters,
  economics contracts);
- the web app (app.omegavault.tech), website, docs, browser extension and mobile app source in `apps/`;
- services: public API (api.omegavault.tech), relayer and association-set service (relay.omegavault.tech), indexer,
  settlement, monitoring;
- shared packages in `packages/`, in particular `packages/security` (transaction decoding and verification) and
  `packages/crypto` (key storage, ML-DSA, note cryptography).

Out of scope (report to their owners): HoodLock contracts, Robinhood Chain itself, Uniswap, Across, Relay, Pons,
third-party wallets and RPC providers. Also out of scope: findings that need a compromised user device or browser,
social engineering, volumetric denial of service, and missing best-practice headers without a demonstrated impact.

## What we commit to

- Acknowledge your report within 2 working days and give it a tracking id.
- Assess severity within 5 working days and keep you updated through fix and release.
- Credit you in the advisory if you want.
- Publish an advisory once fixed, and a status-page entry when users are affected.

There is no bug bounty programme. If one is created, its terms will be published here.

## Known limitations

Documented design limits (for example: amounts and timing are public in privacy actions; only spend authorization is
post-quantum; the association-set service decides which deposits can withdraw privately) are listed in
`apps/docs/content/developers/known-limitations.md`. Reports that
show these limits being exceeded are very welcome.
