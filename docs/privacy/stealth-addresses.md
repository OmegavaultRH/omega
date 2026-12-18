# Stealth addresses (ERC-5564 / ERC-6538)

Status: **Live** in the web app (set up keys, show and register the meta-address, scan for incoming payments); the
mobile app and the extension are Coming soon. Contract checks last verified 2026-12-14; status updated 2026-12-18.

Stealth addresses let someone pay you without the payment pointing at your public account. You publish one
*stealth meta-address*. For every payment, the sender's wallet works out a fresh one-time address from it that only
you can recognise and spend from. OMEGA implements ERC-5564 scheme 1 (secp256k1 with view tags) and reads and writes
the ERC-6538 stealth meta-address registry.

## What it hides, and what it does not

| | |
| --- | --- |
| **Hidden** | Which public account a payment is for. On chain, a stealth payment goes to an address that has never been used and cannot be matched to your meta-address or your main account without your viewing key. |
| **Not hidden: the sender** | The transfer and the announcement come from the sender's account. Anyone can see who paid *a* stealth address. |
| **Not hidden: token and amount** | The transfer is an ordinary public transfer. If the sender also writes the asset into the announcement metadata (off by default in the SDK), that repeats what the transfer already shows. |
| **Not hidden: what you do next** | Funding a stealth address with gas from your main account, sweeping several stealth addresses into one, or sending from one straight to your main account links them again, permanently. |
| **Not hidden from the viewing-key holder** | The viewing key shows every incoming stealth payment, past and future. It cannot spend. Give it to someone (an accountant, a scanning service) only if you accept that they see all of it. |
| **Registry entry is public** | Registering in ERC-6538 links your account to your meta-address in public. That is its purpose: senders can find the meta-address. It does not reveal which payments are yours. You can skip the registry and share the `st:` meta-address directly. |

This is an unlinkability tool for receiving. It is not a mixer and it does not hide amounts or senders. For that,
the shielded pool is the relevant component (see `docs/quantum-privacy-pools.md`, ADR-002).

### Moving funds out without re-linking

A fresh stealth address holds no ETH for gas. Paying that gas from an account linked to you undoes the privacy.
Recommended, in order:

1. Pay gas through a relayer or paymaster that is not tied to you. OMEGA's relayer (`services/relayer`, live at
   `relay.omegavault.tech`) relays privacy-pool spends only, not plain transfers from a stealth address, and ERC-4337
   is not assumed on Robinhood Chain.
2. Withdraw from a shielded pool directly into the stealth address, so the gas money has no visible origin.
3. Ask the sender to include a little ETH with an ERC-20 payment (this reveals nothing new: the sender already knows).

Move each stealth balance on its own, at different times, to destinations that are not your main account.

## Deployment status on Robinhood Chain

Both standard singletons **are already deployed** at their deterministic addresses. Nothing needed deploying and
nothing was deployed by OMEGA.

| Contract | Address | Mainnet 4663 | Testnet 46630 |
| --- | --- | --- | --- |
| ERC-5564 Announcer | `0x55649E01B5Df198D18D95b5cc5051630cfD45564` | present | present |
| ERC-6538 Registry | `0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538` | present | present |

How this was checked (read-only JSON-RPC, 2026-12-14; `eth_getCode`, `eth_call`, `eth_getLogs` only):

- `eth_chainId` = `0x1237` (4663) on `https://rpc.mainnet.chain.robinhood.com`; `0xb626` on the testnet RPC.
- `eth_getCode` at `latest` (mainnet block 138,103,490) returns the same runtime code as Ethereum mainnet for both
  addresses. The Announcer (709 bytes) is byte-identical. The Registry (3,147 bytes) differs only in its two
  chain-dependent immutables: the deployment chain id (`0x1237`) and the cached EIP-712 domain separator.
- Selectors in the bytecode: `announce` `0x4d1f9583`; `registerKeys` `0x042c7aa3`, `registerKeysOnBehalf`
  `0x428d3d0b`, `stealthMetaAddressOf` `0x7aa8b5ad`, `nonceOf` `0xed2a2d64`, `incrementNonce` `0x627cdcb9`. Event
  topic `Announcement` `0x5f0eab80…f4e7`, `StealthMetaAddressSet` `0x4e739a47…7af9`.
- `DOMAIN_SEPARATOR()` = `0xb4b19831…4cc7`, which equals the EIP-712 hash of
  `{name: "ERC6538Registry", version: "1.0", chainId: 4663, verifyingContract: registry}` (unit test
  `packages/chain/src/stealth.test.ts`). `ERC6538REGISTRY_ENTRY_TYPE_HASH()` = `0xad167d30…d6`.
- The deterministic deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C` is also present on 4663.
- Usage already exists: 171 `Announcement` logs (earliest block 16,159,684) and 65 Registry logs (earliest block
  13,507,146) in full history. The node is not an archive node, so the exact deployment block was not read; the
  earliest announcement block is recorded in `STEALTH_DEPLOYMENTS` as the start for a full-history scan.
- Repeat with `OMEGA_LIVE=1 pnpm vitest run packages/chain/src/stealth.live.test.ts`.

If a future chain lacks them: both are permissionless singletons that anyone can deploy with the standard
deterministic deployer at the same addresses. That would be an OMEGA-initiated write and needs founder approval. Do not deploy as part of this work.

## Cryptography

Scheme 1, as implemented in `packages/crypto/src/stealth.ts` with `@noble/curves` and `@noble/hashes`:

- Meta-address: `P_spend ‖ P_view`, 33-byte compressed keys (66 bytes; one 33-byte key means both), URI form
  `st:<chain>:0x…`. Every key is checked to be on the curve before use.
- Sender: draws a fresh ephemeral key from the CSPRNG; `S = p_eph·P_view`; `s_h = keccak256(compressed(S))`;
  view tag = `s_h[0]`; `P_stealth = P_spend + s_h·G`. Announces `(1, stealthAddress, P_eph (33 bytes), metadata)`,
  with the view tag as the first metadata byte.
- Recipient: for each announcement, `S = p_view·P_eph`; if the view tag differs, skip (255 of 256 non-matches stop
  here); otherwise derive the address and compare. Malformed or spam announcements are skipped, never fatal.
- Stealth private key, only on demand: `p_stealth = (p_spend + s_h) mod n`, checked against the address before it
  is returned. The caller signs and wipes it.

The ERC text does not fix how `S` is serialised before hashing. Its proof-of-concept notebook hashes `x ‖ y`; the
wallets and SDK already using these singletons hash the 33-byte compressed point. OMEGA uses the compressed form so
payments interoperate. Tests cover both: the notebook's published values are reproduced exactly (`'xy'` mode, test
only), and the compressed form is checked against vectors from an independent pure-Python reference that first
reproduces the notebook (`packages/crypto/test-vectors/stealth-erc5564.json`).

### Keys: derived from one wallet signature, recoverable

The wallet signs fixed EIP-712 typed data (`stealthKeysTypedData(account)`: domain `OMEGA Stealth Keys` v1, no chain
id, bound to the account). `spendingKey = keccak256(r)`, `viewingKey = keccak256(s)`, the same split as the reference
SDK. Mainstream EOA wallets sign deterministically (RFC 6979), so signing again on any device recovers the same keys
and nothing extra needs backing up.

- The signer is recovered and must equal the account; high-s signatures are refused, so one signature cannot yield
  two key sets. Smart-contract (ERC-1271) wallets do not sign deterministically and are not supported.
- **The signature is the key.** Any site that gets a user to sign this message gets their stealth spending key.
  `@omega/security` flags this typed data as critical unless OMEGA's own key screen created the request
  (`stealthKeyRequestFromOmega`, which must never come from page-supplied data).
- Scanning needs only the viewing key and the spending public key (`viewerOf(keys)`). Keep the spending key out of
  memory except while moving a payment. Secrets are `Uint8Array` and can be wiped (`wipeStealthKeys`); log redaction
  covers `spendingKey`, `viewingKey`, `stealthKey` and `ephemeralKey` fields.
- Hardware wallets: the derived keys live in software once derived. That is weaker than the hardware wallet itself.
  Say so in any UI.

## API

`@omega/sdk` (`sdk.stealth`, or `createStealthApi(readClient)`), build and read only:

```ts
const td = sdk.stealth.keySetupTypedData(account);                    // wallet signs (eth_signTypedData_v4)
const keys = await sdk.stealth.keysFromSignature(account, signature); // verified, deterministic
sdk.stealth.buildRegisterTx(keys.stealthMetaAddress);                  // optional, public link
const p = await sdk.stealth.prepareSend({ registrant }, { kind: 'native', amount }); // or { metaAddress }
// wallet sends p.transferTx, then p.announceTx
const { payments, scan } = await sdk.stealth.scan(viewerOf(keys), { fromBlock });   // bounded, finalized by default
const sk = sdk.stealth.stealthKeyFor(payments[0], keys);              // sign, then wipe(sk)
```

Lower layers: `@omega/crypto` (keys, generation, check, scan, key derivation), `@omega/chain` (`buildAnnounceTx`,
`buildRegisterKeysTx`, `buildAnnouncementMetadata`, `readStealthMetaAddress`, `scanAnnouncementLogs`),
`@omega/security` (decodes `announce`, `registerKeys`, `registerKeysOnBehalf`, `incrementNonce`, the
`Erc6538RegistryEntry` signature and OMEGA's key message).

Scanner limits: the public RPC allowed up to 10,000,000 blocks per single-address `eth_getLogs` on 2026-12-14; the
scanner pages (default 1,000,000), halves the page on range errors, stops at the first other error and reports the
range it covered. It stops at the `finalized` block unless asked otherwise. The RPC provider sees that you read the
public announcement list, not which entries are yours; matching happens on the device.

## Open items

- The web app has the stealth screens (`apps/web/src/pages/PrivacyStealth.tsx`); the extension and the mobile app
  are Coming soon.
- Gas for stealth addresses: no hosted relayer or paymaster pays gas for plain stealth-address transfers (see above).
