# Base: quantum-resistant vaults and privacy pools

Vaults and privacy pools on Base (8453), the same contracts and code as on Robinhood Chain (4663). Every role on Base is
`roles.admin` in `contracts/deploy/base.config.json`, the founder wallet `0xE5f3…c12c`. Swaps on Base:
[base-swaps-plan.md](base-swaps-plan.md).

## What is deployed

Two plans, signed one after the other on `/admin/deploy` with the wallet on Base.

**1. The Base core** (`plan.mjs --base`, `DeployOmegaBase.s.sol`, 35 steps, about 24M gas). The swap core from
base-swaps-plan.md plus what vaults and privacy need:

| Contract | Notes |
| --- | --- |
| OmegaFeeConfig | Seven products in the constructor, at the live Robinhood Chain rates (read on chain 2026-12-21): SWAP_STANDARD 30, SWAP_STABLE 10, SWAP_SHIELDED 50, POOL_DEPOSIT 25, RELAY_MARGIN 10, VAULT_CREATE 0, VAULT_WITHDRAW 10 bps. A product added later would wait the 48 h timelock. Owner `roles.admin`, guardian `roles.feeGuardian`. |
| privacy OmegaFeeSink | Product `omega.product.privacy.fees.v1`, registered and active in the Base FeeCollector. Pool deposit fees and shielded-action fees go here, then to the FeeCollector, then through the OmegaAcrossFeeForwarder to the Robinhood Chain payments sink, where the 40 / 50 / 10 split runs. |
| OmegaSwapFeeAdapter | For the shielded swaps. Same product name, metadata hash, FEE_BPS 30 (≤ SWAP_SHIELDED) and 2-day router delay as on 4663. Registered as a FeeCollector product. The deploy proposes Uniswap v3 SwapRouter02 on Base (`0x2626…e481`); anyone calls `enableRouter` after 2 days. Admin, router manager and router guardian: `roles.admin`. |
| MLDSA65Verifier | The Solidity ML-DSA-65 verifier, no constructor arguments, no roles. |
| OmegaVaultFactoryStaged | `OmegaVaultFactoryStaged(MLDSA65Verifier)`. Creates the same OmegaVault as Robinhood Chain's OmegaVaultFactory in two transactions (below). No owner, no admin, no fees. |

Vault fees are client-side: the app sends VAULT_CREATE / VAULT_WITHDRAW as a vault transfer to the Base payments
OmegaFeeSink, which flushes into the Base FeeCollector. The new deployment-file keys are `privacyFeeSink`,
`swapFeeAdapter`, `mldsaVerifier` and `vaultFactoryStaged` (in `deployments/8453/omega.json`). There is no `vaultFactory`
key on Base: code that reads `vaultFactory` expects the one-transaction `createVault` ABI, which the staged factory does
not have, so the Base factory has its own key and the app opts in to it explicitly.

**2. The privacy add-on** (`plan.mjs --privacy`, `DeployOmegaPrivacy.s.sol`, config
`contracts/deploy/privacy.base.config.json`, 17 steps, about 44M gas). Built on top of `deployments/8453/omega.json`:
the three PLONK verifiers, Poseidon T2/T3/T4, PrivacyPoolRegistry with both pool factories, four pools,
ShieldedSwapAdapter, ShieldedSendAdapter (ERC-5564 announcer `0x5564…5564`, present on Base) and ShieldedBatchSwap.

| Deployment key | Pool |
| --- | --- |
| `privacyPoolEth` | classical, native ETH, minimum 0.001 ETH |
| `privacyPoolUsdc` | classical, USDC `0x8335…2913` (6 decimals), minimum 1 USDC |
| `quantumPoolEth` | QuantumAuth (ML-DSA-65 per spend), native ETH |
| `quantumPoolUsdc` | QuantumAuth, USDC |

No ShieldedBridgeAdapter on Base: it calls Arbitrum's ArbSys (`0x64`) and L2GatewayRouter, which Base does not have.
The config sets `privacy.shieldedActions.bridgeAdapter: false`, so the script skips the contract, its probes and its
checks; `shieldedBridgeAdapter` is the zero address in the Base deployments file. A config without the key deploys it as
before, so the Robinhood Chain privacy plan is unchanged: generated before and after this change at the same 4663 block,
every step (data, addresses, runtime code), every verification read and all 77 checks are identical; only
`build.scriptsHash` differs (the script sources changed) and the pool creation times recorded by the reads.

The registry admin goes to `roles.privacyAdmin` in two steps: after the plan, the founder wallet calls `acceptAdmin()`
on the registry (listed in the plan as the one wallet action). The ASP postman is the same privacy operator account as on
Robinhood Chain (`0x8768…49Cc`).

## Vault creation on Base: the staged factory

Base refuses any transaction above 2^24 = 16,777,216 gas (EIP-7825; checked with `eth_estimateGas` on 2026-12-21:
16.67M passes, 16.79M fails; Robinhood Chain accepts 18M). `OmegaVaultFactory.createVault` checks two ML-DSA-65
signatures (device and recovery possession) in one transaction, about **18.6M gas**, so it cannot run on Base. A vault
withdrawal (one signature, about 7.3M) and every privacy action (a QuantumAuth spend, PLONK + ML-DSA-65, about 7.8M) fit.

**Resolved by `OmegaVaultFactoryStaged`** (`contracts/src/vault/OmegaVaultFactoryStaged.sol`), deployed on Base instead
of OmegaVaultFactory. It deploys the same OmegaVault (bytecode unchanged) and checks one possession proof per
transaction.

### What each step checks and binds

- **Vault address**: `predictVault(deviceKeyHash, recoveryKeyHash, recoveryDelay, userSalt)`, CREATE2 from the staged
  factory with exactly OmegaVaultFactory's derivation: `salt = keccak256(abi.encode(deviceKeyHash, recoveryKeyHash,
  recoveryDelay, userSalt))`, init code `OmegaVault.creationCode ++ abi.encode(verifier, deviceKeyHash, recoveryKeyHash,
  recoveryDelay)`. Only the factory address differs, so a Base vault has a different address from the same keys on
  Robinhood Chain.
- **Creator**: the account that sends both transactions (`msg.sender`). It is part of what both keys sign.
- **Each step**, `submitProof(p, role, proof)`, independently: refuses a zero challenge, zero or equal key hashes, a
  recovery delay outside OmegaVault's bounds [0, 90 days] and a role other than 1 (device) / 2 (recovery); requires
  `keccak256(proof.pubkey)` to be the key hash `p` gives for that role, a 1,952-byte non-degenerate key (OmegaPQKeyCheck,
  VR-03) and a 3,309-byte signature; refuses if the vault already has code; verifies the ML-DSA-65 signature over the
  digest below. It then records the role in the creator's stage, `stageId = keccak256(abi.encode(creator, predictedVault,
  challenge))`. Either role may come first. The call that records the second role deploys the vault in the same
  transaction, registers it (`isVault`, `vaultAt`), emits the same `VaultCreated` event as OmegaVaultFactory and deletes
  the stage.
- **Expiry and cancel**: a stage expires `STAGE_TTL` = 1 day after its first proof (an expired stage counts as empty; the
  next proof starts a new one). `cancelStage(p)` deletes the caller's own stage. Neither affects anything else:
  expiry is storage hygiene, the proofs themselves stay valid for that creator and configuration.

Security properties (each covered by a test in `contracts/test/vault/OmegaVaultFactoryStaged.t.sol`):

| Property | Why |
| --- | --- |
| Nobody else can finish, add to or cancel a stage | Stages are keyed by `msg.sender`, and every proof binds the creator: a proof copied from the mempool verifies for nobody else (`InvalidSignature`). |
| No front-running into a different vault, no change of parameters between the steps | All parameters (both key hashes, delay, salt, via the vault address; the challenge) are in the stage id and in both signed digests. A proof for other parameters lands in another stage or fails. |
| No replay into another vault, role, chain, factory or creator | The digest's EIP-712 domain is the chain id and the predicted vault address (which commits to the factory and every parameter); the struct has the role, key hash and the creator-bound challenge. Proofs made for the one-transaction OmegaVaultFactory (raw challenge) are refused. The same role twice in a stage: `AlreadyProven`. |
| The address cannot be squatted | It depends only on the configuration; deploying it needs both keys' proofs for that configuration. Once deployed, every other stage for it fails (`AlreadyDeployed`). Funds sent to the address before deployment can only be controlled by that configuration. |
| A completed stage always deploys | Everything OmegaVault's constructor would refuse is refused before any proof is recorded. |
| What a partial stage reveals | One public key, both key hashes, the delay and the vault address, before the vault exists. The one-transaction factory reveals the same (both full keys) at creation. Nothing secret. |

Difference from OmegaVaultFactory: there, anyone holding the two proofs could submit `createVault` (a front-runner could
only deploy the identical vault). Here the creator must be known when the keys sign, so a relayer that pays for creation
must be the creator named in the proofs.

### Message formats (for the app and SDK)

Both keys sign, with ML-DSA-65 (FIPS 204 pure, context `OMEGA/PQVAULT/v1`), the usual 32-byte OmegaKeyPossession digest
of `OmegaVaultTypes.possessionDigest` (docs/key-lifecycle.md §6), with two inputs changed:

```
vault           = staged.predictVault(deviceKeyHash, recoveryKeyHash, recoveryDelay, userSalt)   // staged factory address
challengeHash   = keccak256(abi.encode(
                    keccak256("OmegaStagedVaultCreation(address creator,bytes32 challenge)"),
                    creator,          // the account that will send both transactions
                    challenge))       // 32 random bytes, non-zero, the same in both proofs
domainSeparator = keccak256(abi.encode(
                    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                    keccak256("OMEGA PQ Vault"), keccak256("1"), 8453, vault))
digest(role)    = keccak256(0x1901 ‖ domainSeparator ‖ keccak256(abi.encode(
                    keccak256("OmegaKeyPossession(uint8 role,bytes32 keyHash,bytes32 challengeHash)"),
                    role,             // 1 = device, 2 = recovery
                    keyHash,          // keccak256 of that role's 1,952-byte public key
                    challengeHash)))
```

The factory returns these for cross-checking: `stagedChallengeHash(creator, challenge)` and
`possessionDigest(creator, p, role)`.

ABI (`p` is `VaultParams(bytes32 deviceKeyHash, bytes32 recoveryKeyHash, bytes32 challenge, uint64 recoveryDelay,
bytes32 userSalt)`, the same tuple in both transactions):

| Function | |
| --- | --- |
| `submitProof((bytes32,bytes32,bytes32,uint64,bytes32) p, uint8 role, (bytes pubkey, bytes signature) proof) returns (address vault)` | Step 1 and step 2. Returns `address(0)` after the first proof, the vault after the second. |
| `cancelStage((bytes32,bytes32,bytes32,uint64,bytes32) p)` | Drops the caller's stage. |
| `predictVault(bytes32,bytes32,uint64,bytes32) returns (address)` | Same arguments as OmegaVaultFactory. |
| `stageOf(address creator, p) returns (uint64 startedAt, uint8 provenRoles, uint64 expiresAt)` | `provenRoles` bits: 2 = device, 4 = recovery. Zeros if none or expired. |
| `stageId(address creator, p)`, `stagedChallengeHash(address, bytes32)`, `possessionDigest(address creator, p, uint8 role)` | Views for the client. |
| `isVault(address)`, `vaultCount()`, `vaultAt(uint256)`, `verifier()`, `STAGE_TTL()` (86,400), `STAGED_CHALLENGE_TYPEHASH()` | As OmegaVaultFactory, plus the constants. |

Events: `KeyProven(bytes32 indexed stageId, address indexed creator, address indexed vault, uint8 role, uint64
expiresAt)`, `StageCancelled(bytes32 indexed stageId, address indexed creator, address indexed vault)` and
`VaultCreated(address indexed vault, bytes32 indexed deviceKeyHash, bytes32 indexed recoveryKeyHash, uint64
recoveryDelay)` (same signature as OmegaVaultFactory, so the indexer's vault discovery works with the Base factory
address). Errors: `InvalidSignature`, `KeyMismatch`, `InvalidRole`, `InvalidParams`, `NonCanonical` (zero challenge),
`MalformedPublicKey`, `MalformedSignature`, `DegeneratePublicKey`, `AlreadyProven`, `AlreadyDeployed`, `NoStage`,
`DeployFailed`.

App flow on Base: pick `challenge` and `userSalt`, compute the vault address, have the device key and the recovery key
sign their digests (the recovery key can sign at setup, as today), send `submitProof(p, 1, device)`, then
`submitProof(p, 2, recovery)` (or the other order), both from the creator account. Set the gas limit explicitly (about
8M and 12M); a wallet's estimate is fine too, both are far below the cap. After a failed or abandoned first step, resend
it (same proof) or `cancelStage`. The VAULT_CREATE fee stays client-side as before.

### Gas per step (real ML-DSA-65 proofs)

| | Gas (execution + 21,000 + calldata) | Below the 16,777,216 cap by |
| --- | --- | --- |
| Step 1: `submitProof` (either role) | about 7.57M | 9.2M |
| Step 2: `submitProof` + vault deployment | about 11.32M | 5.45M (32%) |
| For comparison: one-transaction `createVault` | about 18.6M | does not fit |

Unit tests with the real MLDSA65Verifier (`OmegaVaultFactoryStagedMLDSATest`, fixture
`contracts/test/vault/vectors/staged-factory-fixture.json` from `test/vault/scripts/gen-staged-fixture.mjs`) assert every
step below 12M and below the cap, in either order; the Base fork test does the same with the deployed contracts. The
second step costs more because it also deploys the vault (about 3.75M). anvil and forge do not enforce the cap, so the
tests assert the measured gas. Against a local anvil fork of Base (2026-12-21, the two contracts deployed with
`forge create`, TEST KEYS from `script/deploy/mldsa-testkey.mjs`), `eth_estimateGas` gave 7,548,555 for step 1 and
11,206,818 for step 2; the mined transactions used 7,458,925 and 11,202,018 and the vault was registered.

The deployment itself also fits: in the Base core plan (rehearsed 2026-12-21 from the public Base RPC, fork block
73,137,382: 35 steps, 24,460,479 gas, 71 checks) the largest step is the OmegaSwapRouter at 5.67M; MLDSA65Verifier is
2.67M and OmegaVaultFactoryStaged 5.10M. `plan-remote.mjs` (plan.mjs --base) now refuses to produce a plan with any step at or above 2^24.

The OmegaVault bytecode is unchanged. Its forbidden-selector list covers the no-approval exits of Robinhood Chain /
Arbitrum (aeWETH `withdrawTo`, L2GatewayRouter `outboundTransfer`, ArbSys). Base's equivalents are not on the list:
L2StandardBridge `withdraw` `0x32b7006d`, `withdrawTo` `0xa3a79548`, `bridgeERC20` `0x87087623`, `bridgeERC20To`
`0x540abf73` (burn OptimismMintable tokens from the caller without an approval) and L2ToL1MessagePasser
`initiateWithdrawal` `0xc2b3e5ac`. Every EXECUTE still needs a device-signed SET_CALL_PERMISSION for that target first,
so the app's review screen must show allowlisting the Base bridge contracts as granting a bridge-out of the vault's
tokens.

## Vaults on Base in the web app

Live in the web app since 2026-12-21: the Base cells `vault_deposit`, `protected_withdrawal` and `recovery` are `live`
(`packages/domain/src/networks.ts`), after the proof below. The Vaults page has a network switch (Robinhood Chain /
Base). On Base it uses `vaultFactoryStaged` from the Base deployments file; Robinhood Chain keeps `createVault` exactly
as before (`vaultCreationMode(4663)` is `one_tx`). The extension and the phone app do not offer Base vaults.

| Part | Where |
| --- | --- |
| ABI, digests, builders, decoder, read-back checks, `readStage`, gas limits | `packages/chain/src/stagedVault.ts` (re-exported by `@omega/sdk`) |
| Factory per chain: `vaultFactoryFor(8453)` is the staged factory (same `predictVault`, `isVault`, `VaultCreated`), `vaultCreationMode` says how to create | `packages/security/src/vaultCore.ts` |
| Set-up: device key and 24 words; both proofs signed at once over the creator-bound challenge (creator = the connected wallet, kept in the record as `creator`); the app's digest is compared with the factory's `possessionDigest` (eth_call) before anything is signed | `apps/web/src/vault/wordsVault.ts` |
| Activation in two steps, resume and cancel | `apps/web/src/components/StagedCreate.tsx` |
| Write gate | `baseVaultTxRule` / `withVaultGas` in `apps/web/src/flows/writeGate.ts` |

**Activation.** The vault card shows "Step 1 of 2 · Device key" and "Step 2 of 2 · Backup key". Progress comes from the
factory (`stageOf(creator, p)`, polled), never from the browser, so a closed page loses nothing: the next visit offers
the step still missing (the proofs are in the record; no password or words are needed). "Cancel set-up" sends
`cancelStage`. A stage expires one day after its first step; the card shows until when. Only the creator wallet can
send the steps (the proofs name it); another wallet sees "Use the wallet that set it up" and no button.

**Write gate on Base.** A vault transaction on Base is allowed only when (1) the Base cell for its operation is usable in
the build, (2) `vaultFactoryStaged` is deployed, (3) the environment is Mainnet, after the live acknowledgement, and
(4) `baseVaultTxRule` passes: `submitProof` (`0x863d4b6a`) / `cancelStage` (`0xd771a717`) to the deployed staged
factory, or one of `transfer`, `enrollDevice`, `revokeDevice`, `rotateRecovery`, `cancelRecovery`,
`initiateRecovery`, `finalizeRecovery` to a vault (never to the factory), no ETH, and an explicit gas limit below
16,777,216. `createVault`, `execute` and `setCallPermission` are not on the list, so no Base bridge contract can be
allowlisted from the app. The app sets the gas limit itself (`STAGED_GAS`): 9.5M for step 1, 13.5M for step 2, 9.5M for
a call with one ML-DSA-65 check, 16.3M for a call with two (`initiateRecovery`, `enrollDevice`, `rotateRecovery`),
0.5M for `finalizeRecovery`, 0.2M for `cancelStage`.

**Fees.** VAULT_WITHDRAW (10 bps, read from the Base OmegaFeeConfig) is a second device-signed TRANSFER of the same
asset to the Base payments fee sink, signed in the same review and sent right after the withdrawal, exactly as on
Robinhood Chain. VAULT_CREATE is 0.

**Import.** "Import vault" with the 24 words looks for `VaultCreated` on the staged factory. If the RPC refuses the log
search (the public Base endpoint limits it), it reads the factory's own list (`vaultCount` / `vaultAt`, newest 400) and
each vault's `recoveryKeyHash` instead.

**Proof (2026-12-21).**

- `stagedVault.test.ts`: digests equal the contract fixture the forge tests verify with the real verifier; builders,
  decoder, checks, gas limits below the cap. `stagedVault.live.test.ts` (`OMEGA_LIVE=1`, read-only eth_call on
  `https://mainnet.base.org`): the app's digest equals the deployed factory's `possessionDigest` for both roles, and
  `stagedChallengeHash`, `STAGE_TTL`, `STAGED_CHALLENGE_TYPEHASH` and the verifier match. `writeGateBaseVault.test.ts`:
  the gate rules above.
- `multichain_base_vault_fork` (`apps/web/e2e/base-vault-fork.mjs`, `node e2e/run.mjs --only multichain_base_vault_fork`):
  an anvil fork of Base (`--auto-impersonate`) with the REAL deployed factory, verifier, fee config and payments sink;
  the app built with the real Base deployments file. In the browser: create a vault, step 1, cancel, step 1 again,
  reload, step 2 (vault deployed at the predicted address and registered by the factory), deposit 0.5 ETH and 50 USDC,
  withdraw 0.2 ETH and 20 USDC with ML-DSA-65 signatures, each fee exactly 10 bps in the real Base payments sink, then a
  second browser imports the vault with the 24 words, starts a recovery, the fork's clock passes the 7-day delay and the
  recovery finishes (the new key active, the old one not). Every transaction carries its own gas limit below 2^24 and
  used less (run of 2026-12-21, fork block 73,176,450; ML-DSA signatures vary, so the numbers move by a few thousand
  between runs):

| Transaction | gasUsed | Gas limit set by the app |
| --- | --- | --- |
| Step 1 `submitProof(device)` (sent twice: before and after the cancel) | 7,457,351 | 9,500,000 |
| `cancelStage` | 40,680 | 200,000 |
| Step 2 `submitProof(recovery)` + vault deployment | 11,203,270 | 13,500,000 |
| Withdraw 0.2 ETH / its fee, 0.0002 ETH | 7,304,413 / 7,264,929 | 9,500,000 |
| Withdraw 20 USDC / its fee, 0.02 USDC (20,000 units) | 7,298,224 / 7,299,236 | 9,500,000 |
| `initiateRecovery` (two ML-DSA-65 checks) | 14,694,476 | 16,300,000 |
| `finalizeRecovery` | 55,490 | 500,000 |

## Deploying on Base (the founder)

1. The swap core plan is replaced by the extended one: generate it from `contracts/`:
   `node script/deploy/plan.mjs --base --config deploy/base.config.json --deployer 0x9E698A48C9A6009559E235271683990D40F4aB75 --core-deployment deployments/4663/omega.json --rpc https://mainnet.base.org`
   It prints the fingerprint (35 steps, about 24M gas).
2. Fund the deployer with a little ETH on Base (the plan shows the cost; at 0.01 gwei about 0.0003 ETH for both plans).
3. On `/admin/deploy`: load the plan, paste the fingerprint, switch the wallet to Base, sign the 35 steps, run the
   verification, save `contracts/deployments/8453/omega.json`.
4. Generate the privacy plan on top of it:
   `node script/deploy/plan.mjs --privacy --config deploy/privacy.base.config.json --deployer 0x9E698A48C9A6009559E235271683990D40F4aB75 --core-deployment deployments/8453/omega.json --rpc https://mainnet.base.org`
   (17 steps, about 44M gas). Sign it the same way and save `contracts/deployments/8453-privacy.json`.
5. With the founder wallet on Base: `acceptAdmin()` on the PrivacyPoolRegistry (the plan's wallet action).
6. Two days after step 3, anyone calls `enableRouter(0x2626664c2603336E57B271c5C0b26F421741e481)` on the Base
   OmegaSwapFeeAdapter (the ETA is in the plan notes). Shielded swaps work from then on.
7. Start the Base relayer + ASP instance and set `VITE_PRIVACY_RELAYER_URL_8453` for the web app (below). Private
   withdrawals need a published ASP root; ragequit works without it.

## Privacy pools on Base in the app

The web app offers the Base pools on the privacy page (network switch Robinhood Chain / Base): deposit into the ETH
and USDC pools (classical and quantum; POOL_DEPOSIT 0.25% read from the pool), private withdrawal through the Base
relayer or from the user's own wallet, private send to a receive code, receive codes, emergency exit (ragequit),
Quantum-pool withdrawals from the wallet (PLONK + ML-DSA-65). A wallet on another network is asked to switch to Base at
the first transaction, as on the Base swap page. Not on Base: private bridge-out (no ShieldedBridgeAdapter) and private
addresses (the ERC-5564 / ERC-6538 singletons are only verified on Robinhood Chain). Group swaps need two token pools;
Base has one (USDC).

**Shielded swaps** go through the Base OmegaSwapFeeAdapter, whose Uniswap v3 SwapRouter02 proposal waits 2 days. The
app reads `routerEnabled` and `routerEta` on chain and shows "Shielded swap opens on 23 Dec 2026, 02:45 UTC" until
the router is switched on (`enableRouter`, a founder call or anyone's after the ETA). Nothing in the app changes
when it is switched on: the swap tab opens by itself.

What the app needs per chain (one relayer + ASP per chain; never another chain's):

| | Robinhood Chain | Base |
| --- | --- | --- |
| Pool keys (`@omega/chain` `privacyPoolKeys`) | `privacyPoolEth/Usdg`, `quantumPoolEth/Usdg` | `privacyPoolEth/Usdc`, `quantumPoolEth/Usdc` |
| Relayer + ASP URL | `VITE_PRIVACY_RELAYER_URL` (default `https://relay.omegavault.tech`) | `VITE_PRIVACY_RELAYER_URL_8453` (no default) |
| Proving-key manifest | `/privacy/keys/manifest.json`, `VITE_PRIVACY_KEYS_SHA256` | `/privacy/keys/manifest.8453.json`, `VITE_PRIVACY_KEYS_SHA256_8453` (same key files, bound to 8453; pinned in `.env.production`) |

**When production shows them.** The Base `private_receive`, `private_spend` and `private_swap` cells
(`packages/domain/src/networks.ts`) are `local` with `liveWhen: 'base_privacy_relayer'`: a build where
`VITE_PRIVACY_RELAYER_URL_8453` is set turns them `live` (`withBuildConditions`, used by the web app's `webCell`).
Local and e2e builds show them anyway. Without the ASP no private withdrawal can be proved, so the pools are offered
only once the Base relayer runs. The CSP and the Vercel host header already allow `https://relay-base.omegavault.tech`;
another host needs both updated.

**The privacy tools page itself is hidden in the web app** (owner decision 2026-12-17: `/privacy` opens the Privacy
guide in Help). That holds for Base too. `PRIVACY_TOOLS_OPEN` in `apps/web/src/app/pageFlags.ts` brings the page back
for everyone; non-production builds may open it with `VITE_PRIVACY_TOOLS=on` (the fork tests do).

## Base relayer, ASP and indexer

The relay runs one chain per instance: a second Railway service `relayer-base` from the same build, domain
`relay-base.omegavault.tech`. Commands, DNS and the Vercel variable: `infra/railway/README.md` "Relayer on Base";
variables: `infra/railway/env/relayer-base.env.example`.

- `RELAYER_CHAIN_ID=8453`; `start.sh` then reads `contracts/deployments/8453/privacy.json`: pools `privacyPoolEth`,
  `privacyPoolUsdc` (relayed), `quantumPoolEth`, `quantumPoolUsdc` (ASP only: quantum withdrawals are sent by the
  user's wallet), the send, swap and batch adapters (the zero `shieldedBridgeAdapter` is skipped), ASP start block
  73,155,731. `privacyPoolUsdc` is a known `usd:6` fee asset; `RELAYER_POOL_ASSETS` is not needed.
- `RELAYER_FEE_CONFIG` = the Base OmegaFeeConfig `0x89F6…2cd9d2`; `RELAYER_MIN_FEES={"privacyPoolEth":"30000000000000","privacyPoolUsdc":"100000"}`.
- `RELAYER_MAX_GAS_PER_TX=12000000`: above the largest shielded action, below Base's 16,777,216 per-transaction
  limit. The relay refuses to start on 8453 with a cap above that limit (`gas_cap_above_chain_limit`).
- `RELAYER_RPC_URL`: a keyed Base RPC, set as a secret. The public `https://mainnet.base.org` refused `eth_getLogs`
  outright on 2026-12-21 ("request limit reached", even for a 200-block range), and the ASP and the app's note scans
  need logs.
- Accounts: the same founder accounts as on Robinhood Chain, funded on Base. Relay signer `0xd1dB…2964` (processor
  and fee recipient) and the privacy operator `0x8768…49Cc` (`RELAYER_ASP_KEY`, the pools' immutable postman).
- Indexer (optional for privacy: the ASP and the app read the pools on chain): `infra/env/indexer-base.env.example`,
  `INDEXER_CHAIN_ID=8453`, `INDEXER_OMEGA_DEPLOYMENTS=auto`; it indexes the Base fee contracts, including the privacy
  fee sink where Base pool fees land (`services/indexer/src/base.test.ts`).

## Tests

- Web app on a Base fork against the deployed contracts: `multichain_base_vault_fork` (above).
- `contracts/test/multichain/OmegaBaseVaultsPrivacyFork.t.sol` (opt-in, Base fork, real configs):
  `OMEGA_FORK=1 forge test --match-contract OmegaBaseVaultsPrivacyFork --ffi -vv --gas-limit 4000000000 --disable-block-gas-limit`.
  It runs both deploy scripts' functions with all their checks (71 core, 71 privacy), creates a vault with real
  ML-DSA-65 keys through the staged factory (two transactions, each asserted below 12M gas), makes an ML-DSA-authorized withdrawal and the VAULT_WITHDRAW fee transfer; deposits into the ETH, USDC
  and quantum ETH pools; a relayed private withdrawal, a QuantumAuth spend, a ragequit (real PLONK proofs); a shielded
  swap ETH note → SwapRouter02 WETH/USDC → USDC note after the 2-day router delay, then a withdrawal of that note; exact
  fee amounts in the Base FeeCollector and the ETH fees bridged to the Robinhood Chain payments sink over Across.
- `apps/web/e2e/base-privacy-fork.mjs` (the web app against the REAL deployed Base pools, 24/24 on 2026-12-21):
  `OMEGA_E2E_BASE_FORK_URL=https://base-rpc.publicnode.com node apps/web/e2e/base-privacy-fork.mjs`. An anvil fork of
  Base at 0.006 gwei; only the pools' immutable postman is swapped for a throwaway key (`anvil_setCode`, nothing else
  changed); the relayer runs live for 8453 from `relayer-base.env.example` and the real `8453/privacy.json`; a
  forkdeployed build with the Base relayer URL and the 8453 key manifest pinned; a wallet starting on Robinhood Chain.
  In the UI: the wallet switches to Base; deposit 0.1 ETH (note 0.09975, fee 0.00025) and 10 USDC (note 9.975, fee
  0.025); the local ASP approves both; relayed private withdrawals 0.02 ETH (relay fee 0.00003 ETH, PLONK in the
  browser 13–26 s) and 5 USDC (relay fee 0.10 USDC) to fresh addresses; a private send of 0.03 ETH to a receive code
  (RELAY_MARGIN 0.00002991 ETH to the fee sink); the shielded swap shows "opens on 23 Dec 2026, 02:45 UTC" (read on
  chain); a ragequit returns the whole 0.009975 ETH note; a Quantum-pool withdrawal from the wallet (8,395,194 gas,
  PLONK + ML-DSA-65). The real Base privacy fee sink `0x3420…bcbb` gained exactly the expected fees (ETH
  404,610,225,000,000 wei = deposit fees + relay margin; USDC 25,000 units); 54 transactions, largest 8,395,194 gas,
  all below 16,777,216; no request to Robinhood Chain.
- Plans rehearsed on local Base forks: the core plan from the public Base RPC; the privacy plan on an anvil fork with
  the core broadcast to it.
