# Client note handling — specification (privacy pools)

Status: 2026-12-14, privacy protocol track; updated 2026-12-17. The pools this describes are live on Robinhood Chain
(4663) since 2026-12-17 (`contracts/deployments/4663/privacy.json`). It matches the pool contracts
(`contracts/circuits/scripts/fixtures.js` builds notes exactly this way, from a public test seed). The client
implementation belongs to the core-packages / app tracks. This document is the contract they implement against.

## 1. Note format

One note = one leaf in a pool's state tree.

```jsonc
{
  "v": 0,                          // format version
  "chainId": "4663",               // decimal strings for all integers (bigint end to end, no JS numbers)
  "pool": "0x…",                   // pool address (verified against the registry before use)
  "asset": "0x0000…0000",          // 0x0 = native
  "scope": "…",                    // keccak(pool, chainId, asset) mod r — recomputed, never trusted from storage
  "label": "…",                    // from the Deposited event (deposit) or inherited (change note)
  "value": "…",                    // base units, after the vetting fee
  "nullifier": "…",                // SECRET
  "secret": "…",                   // SECRET
  "authKeyIndex": 7,               // PQ-SA pools only: derivation index of the one-time ML-DSA key (the key itself is never stored in the note)
  "precommitment": "…",            // Poseidon(nullifier, secret[, authKeyHash])
  "commitment": "…",               // Poseidon(value, label, precommitment)
  "leafIndex": 12,
  "origin": { "kind": "deposit" | "change", "txHash": "0x…", "block": "…", "blockHash": "0x…" },
  "status": "pending" | "sequenced" | "finalized" | "spent" | "ragequit" | "orphaned",
  "spentBy": { "txHash": "0x…", "nullifierHash": "…" }
}
```

## 2. Key hierarchy

All keys come from the wallet seed via HKDF-SHA256. Domain strings are versioned. Field elements are reduced mod r
from 64 bytes of output to avoid modulo bias.

```
seed ──HKDF("omega/pp/v0/master")──► poolMaster
poolMaster ──HKDF("nullifier", chainId, scope, i)──► nullifier_i    (spend + view material)
poolMaster ──HKDF("secret",    chainId, scope, i)──► secret_i       (spend + view material)
seed ──HKDF("omega/pp/v0/pq-auth", chainId, scope, i)──► ML-DSA-65 keygen seed_i   (PQ-SA spend only; one-time key per note)
seed ──HKDF("omega/pp/v0/backup-key")──► backupKey (encrypts local cache / backups)
seed ──HKDF("omega/pp/v0/kem")──► X25519 + ML-KEM-768 keypair (only if in-pool transfers / note delivery ever exist)
```

- `i` is a per-(chain, scope) counter. Deposits use `i = 0, 1, 2, …`. Change notes use a separate counter branch
  (`"change"`) so that recovery is deterministic.
- **Never reuse** a `(nullifier, secret)` pair. The contract rejects reused precommitments. Never reuse a PQ-SA auth
  key either: reuse links withdrawals.

## 3. Spend vs viewing privileges

| Credential | Can view | Can spend |
| --- | --- | --- |
| Seed | everything | everything |
| `poolMaster` (classic pool) | all notes: recompute precommitments, match `Deposited` events, detect spends via `Poseidon(nullifier)` | **yes**. In the classic 0xbow-style design, view material = spend material. |
| `poolMaster` (PQ-SA pool) | all notes | **no**: also needs the ML-DSA key from the `pq-auth` branch. This is a real view/spend split. |
| **Disclosure export** (per note or per range): `{label, value, commitment, nullifierHash, txHashes}` | that the user deposited / withdrew those notes, and when spent | **no** (no nullifier or secret preimage) |
| ASP association proof (0xbow) | that the deposit is in an approved set | no |

The UI must explain a disclosure export in plain words before creating it: "This reveals that you made deposit X
and that it was withdrawn in transaction Y. Anyone you give it to can link them." Exports are user-initiated only,
never automatic, and never sent to Omega servers.

## 4. Delivery and encryption to a recipient (only if in-pool transfers are ever added)

The Omega pools have **no encrypted in-pool transfers**: a private send (`docs/privacy/shielded-actions.md`) deposits
into a pool with a precommitment the recipient made themselves (their receive code), so no note is ever encrypted to
anyone else. If encrypted transfers are ever added, the proposal is:

- **KEM:** hybrid **X25519 + ML-KEM-768** (FIPS 203). `ss = HKDF-SHA256(x25519_ss ‖ mlkem_ss ‖ ct_x25519 ‖ ct_mlkem ‖ recipientPkHash, "omega/pp/v0/note-kem")`.
  The hybrid keeps classical security if ML-KEM falls, and PQ confidentiality if X25519 falls to Shor.
- **AEAD:** **XChaCha20-Poly1305**, 24-byte random nonce, `AAD = chainId ‖ pool ‖ commitment`, so a ciphertext cannot
  be re-attached to another commitment.
- **Size:** ML-KEM-768 ciphertext 1,088 B + X25519 32 B + nonce 24 B + tag 16 B + plaintext ≈ 1.3 KB per note. On 4663
  this is posted calldata, so the cost is noticeable.
- **Compare ECDH-only** (Zcash / Railgun style, ~100–200 B): smaller and cheaper, but **harvest-now-decrypt-later**
  readable by a quantum adversary. Recipient, value and nullifier material would be exposed retroactively. We do not
  recommend ECDH-only for new designs.
- **Libraries:** `@noble/post-quantum` (ml_kem768), `@noble/curves` (x25519), `@noble/ciphers` (xchacha20poly1305),
  `@noble/hashes` (hkdf). All are on the allowed list.
- **Scanning cost:** trial decryption runs one KEM decapsulation per ciphertext. ML-KEM decapsulation is fast, but
  scanning large histories still needs an indexer that serves ciphertext ranges without learning which ones decrypt.

## 5. Scanning, indexer, checkpoints and reorgs

**Recovery scan (classic and PQ-SA):**
1. For `i = 0…`, derive the precommitment.
2. Fetch **all** `Deposited` events of the pool in block ranges. Never query by precommitment: that tells the RPC
   which deposits are yours.
3. Match locally.
4. Stop after a gap of `G = 20` consecutive unused indices.
5. For each matched note, compute `Poseidon(nullifier)` and look it up in locally fetched `Withdrawn` / `Ragequit`
   events.
6. For spent notes, derive the change-branch secrets and repeat for change commitments.

**Local tree.**
- Rebuild the state tree from all `Deposited` + `Withdrawn` leaves in `leafIndex` order.
- **Before proving, check that the local root is in the contract's `roots[]` history** (`isKnownRoot`). If it is not,
  re-sync. Never prove against an unverified root.
- ASP: fetch the ASP leaf set from the ASP's published data, recompute the root and compare it to on-chain `aspRoot`.
  If they differ, show "ASP data mismatch" and do not prove.

**Checkpoint** (stored encrypted, §6):
`{chainId, pool, block, blockHash, leafCount, stateRoot, aspRoot, lastScannedIndex}`, saved every N blocks.

**Reorg handling.**
- Keep the last 128 `(block, blockHash)` pairs.
- On resume, and on every new head, compare stored hashes with `eth_getBlockByNumber`.
- On a mismatch, walk back to the last matching block, drop every leaf, note status and spend record above it, then
  rescan forward.
- A note whose origin transaction disappears becomes `orphaned`. Its secrets are kept, so the user can redeposit or
  it is rediscovered if the transaction is re-included.

**Status words:**
- `pending`: transaction submitted.
- `sequenced`: included by the 4663 sequencer (soft confirmation).
- `finalized`: the batch containing it is final on the parent chain.

Withdrawals are shown as complete only at `finalized`. Until then the UI says "sequenced, not yet final". Exact
finality data comes from the chain package; Arbitrum Orbit soft confirmation is not finality.

**Indexer (optional, Omega-run).**
- It serves raw event ranges and tree snapshots, signed with block hash and root.
- It **never** accepts per-note queries, precommitments, labels or addresses.
- Clients verify every snapshot against on-chain `roots[]` / `aspRoot`.
- A malicious indexer can deny service or serve stale data, but cannot cause a wrong proof to be accepted, because
  the root check catches it.

## 6. Backup and restore

- **Primary backup = the seed.** Notes are deterministic and recoverable by the scan in §5. No note file is needed.
- **Local cache** (notes, checkpoints, tree snapshot): encrypted at rest with XChaCha20-Poly1305 under `backupKey`.
  - Extension: IndexedDB. Mobile: Keychain / Keystore-wrapped key.
  - The cache is disposable and can always be rebuilt from the seed plus a chain scan.
- **Optional encrypted export** (for speed, or for notes whose derivation index is unknown):
  - Encrypted under `backupKey`, or under a user passphrase (Argon2id / scrypt) plus XChaCha20-Poly1305.
  - Never ECDH-wrapped alone.
  - Format version and chain id go in the AAD.
- **Restore:** import the seed, scan (§5), verify roots, mark statuses. Show "Recovered N notes, total X" only after
  the scan reaches the current finalized block.
- **PQ-SA:** the ML-DSA keys are re-derived from the seed and never exported separately. A hardware-held PQ key
  needs its own documented recovery, owned by the vault track.

## 7. Must never be logged, sent or stored in plaintext

Never in console logs, telemetry, analytics, crash reports, support exports, server logs, relayer logs, URLs, query
strings, screenshots or notifications:

- the seed or any HKDF-derived key (`poolMaster`, `backupKey`, KEM private keys, ML-DSA private keys or seeds);
- `nullifier`, `secret`, `precommitment`, the change-note secrets, proof **witness / input JSON**;
- the mapping from the user's account to `label`, `commitment`, `leafIndex`, `nullifierHash` or note values;
- decrypted note plaintexts, disclosure exports, viewing credentials;
- the pairing "deposit tx ↔ withdrawal tx" in any form;
- relayer requests beyond what the relayer must see (no account id, no wallet address other than recipient).

Allowed in telemetry, aggregated and opt-in only: counts of proof failures by error code, proving duration buckets,
app version. Fee records (`IFeeSink`) carry only asset and aggregate amount.

**Error handling.**
- Proof and witness errors are reported as codes such as `PROOF_ROOT_UNKNOWN` or `PROOF_CONTEXT_MISMATCH`, never with
  inputs.
- Stack traces from the prover must be scrubbed of input objects before display.
