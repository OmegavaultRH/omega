# Second vault factory (recovery delay "None")

PR #57 lowers `OmegaVault.MIN_RECOVERY_DELAY` from 2 days to 0. Deployed contracts cannot change, so vaults with no
waiting time need a **second `OmegaVaultFactory`**. The first factory (`0x7F9886a3…a331`) stays: its vaults keep the
2-day minimum and remain genuine Omega vaults.

**Live:** `0x5ba37E1e0f05ccb07811c94ee0A69e72845aC152`, tx `0xbaa5d6fa…40d2`, block 141346845 (2026-12-18), from
`0x9E69…aB75` at nonce 88. Runtime code matches the plan (hash `0x873b69ff…c3f5`); `verifier()` = `0x51Fa…7a1E`.

## What gets deployed

One contract creation, no owner, no admin, no roles. Its only argument is the deployed ML-DSA-65 verifier
`0x51Fa24fa41d02C2d8E275a6C419953317CCF7a1E` (checked against the core deployment before and after).

- Config: `contracts/deploy/vaultfactory.config.json` (deployer `0x9E69…aB75`, the wallet that holds no role).
- Scripts: `DeployOmegaVaultFactoryV2.s.sol`, `VerifyOmegaVaultFactoryV2.s.sol`, `OmegaVaultFactoryV2DeployBase.sol`.
- Plan: `node script/deploy/plan.mjs --vaultfactory --config deploy/vaultfactory.config.json --deployer <addr>
  --core-deployment deployments/4663/omega.json`, signed on `/admin/deploy`. The plan is bound to the deployer's nonce:
  if another plan from the same wallet is signed first, generate this one again.

## After it lands

`/admin/deploy` produces `contracts/deployments/4663/vaultfactory.json` (`vaultFactoryV2`, `vaultFactoryVerifier`).
Run `node packages/chain/scripts/gen-deployments.mjs` and the app picks it up:

- new vaults are created by `vaultFactoryV2`, and "None" becomes selectable (`allowsNoDelay`);
- a vault is genuine when **either** factory says `isVault` (pairing, recovery, "Import vault" with 24 words);
- the indexer watches both factories; the transparency page lists both.

## The trade-off

With "None", whoever holds the 24 words can take over the vault in one block: there is no window for a device to
cancel a recovery. 2 days or more stays the recommended setting, and the app warns before "None" is chosen.
