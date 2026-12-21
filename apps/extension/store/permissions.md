# Permission justifications

| Permission | When | Why | What we never do with it |
| --- | --- | --- | --- |
| `storage` | install | Keep settings, the watched address, jobs, the encrypted device-key container and the encrypted wallet (recovery phrase and keys under the user's password: Argon2id + AES-256-GCM) on this device. `storage.session` (trusted contexts only) holds the unlocked sessions, pending site wallet requests and the request ledger. | Store a password or an unencrypted key; send wallet keys anywhere; sync anything to the cloud (no `storage.sync`). |
| `sidePanel` | install | Let the user keep Omega open beside a site while reviewing. | Open the panel without a user gesture. |
| `alarms` | install | Auto-lock the device key and the wallet after inactivity (and the wallet at 30 min regardless), poll pending transactions read-only, prune expired request records. A MV3 worker cannot keep timers. | Network calls other than the read-only hosts in `connect-src`. |
| `scripting` | optional, requested with the first site | Register the review relay only on sites the user added (`registerContentScripts`, top frame only). With a built-in wallet, the same scripts offer the "Omega" provider (EIP-6963) on that site; every connection and signature opens an OMEGA approval window. Removed again when the last site is revoked. | Inject into any site the user did not add; touch `window.ethereum`; sign without the user's approval in an OMEGA window. |
| host access `https://<site>/*` | optional, one origin at a time | Needed for the registered scripts on that one site. The page explains first; the browser asks. | Read page content; request `<all_urls>`. |
| host access `https://app.omegavault.tech/*`, `https://relay.omegavault.tech/*` | optional, asked at the first private (privacy pool) action | Download the published proving keys (each checked against a sha256 list built into the extension) and hand a finished proof to the Omega relayer, which only accepts requests from Omega's own origin. | Send a wallet key, a note secret or the notes file; contact these hosts before the user starts a private action. |
| `externally_connectable` (`matches`: the Omega web app origin only) | manifest | The web app reads a job with a single-use token and reports the hash after the user's wallet signs. | Accept messages from other sites. |

Not requested: `tabs`, `activeTab`, `webRequest`, `cookies`, `history`, `notifications`, `host_permissions` at install,
remote code. Signed transactions the user approved in the built-in wallet are sent to the same RPCs (`eth_sendRawTransaction`).
Network reads go only to the hosts in `connect-src` (`src/shared/csp.ts`): the Robinhood Chain mainnet and
testnet RPCs, the Ethereum and Sepolia PublicNode RPCs (official bridge status), the Base RPCs (`https://mainnet.base.org`,
and the provider host `https://base-mainnet.g.alchemy.com`, used only when a provider URL is set at build time; only
when the user chooses Base), Across and Relay (bridge route
quotes and status), and the Omega API `https://api.omegavault.tech` (only `GET /v1/token-logo/:chain/:address`: the
picture a token's creator chose, for tokens not on the built-in verified list; the token address only, no wallet
address, no cookies; re-encoded PNG shown from a data: URL, marked "from the creator · not verified"). They send
CORS headers, so no host permission is needed for them.

Images: `img-src 'self' data:`. Verified token logos ship inside the package (`token-logos/`, from `packages/tokens`);
no image is loaded from any other host.

Remote code: none. CSP `script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`.
`'wasm-unsafe-eval'` lets the privacy prover compile WebAssembly that ships inside the package: the snarkjs curve code
and, from 0.1.2, the circuit programs (`privacy/circuits/*.wasm`, checked against the pinned list at build time and
again before use). The prover refuses any `.wasm` from the network (`src/ui/privacy/circuits.ts`). Only the proving and
verification keys, which are data, are downloaded, each checked against the same list. JavaScript eval and inline
scripts stay blocked.

Data use disclosure (Chrome: "Financial and payment information" only; Firefox: `financialAndPaymentInfo` only; see
`store/listing.md`): no personal data is collected by or transmitted to Omega. Wallet keys are encrypted on the device and never sent. The watched address and amounts are sent
only as public JSON-RPC reads to those RPCs, and quote parameters to Across/Relay when the user compares bridge
routes. The Omega API receives only token contract addresses (creator pictures), never a wallet address. Only when the user makes a private
withdrawal or private send through the relayer, `https://relay.omegavault.tech` receives that transaction's proof and public
inputs (recipient, amount, relayer fee), which are published on chain anyway; never the notes file or any key. Store wording: `store/listing.md`; public policy: https://omegavault.tech/privacy-policy.
