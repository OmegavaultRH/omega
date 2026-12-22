# @omega/x402-facilitator

An x402 facilitator (HTTP 402 pay-per-request, protocol versions 1 and 2, scheme `exact`) for **USDC on Base (8453)**
and **USDG on Robinhood Chain (4663)**, and nothing else: networks and tokens are allowlisted by address. Sellers'
servers call it to check a payment before serving a request and to settle it after. Hosted at
`https://x402.omegavault.tech` once the service exists (see `infra/railway/README.md` "x402 facilitator"). Sellers
use it through `@omega/x402-seller`.

| Network | x402 v2 | x402 v1 | Token | EIP-712 domain |
| --- | --- | --- | --- | --- |
| Base | `eip155:8453` | `base` | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | `USD Coin`, `2` |
| Robinhood Chain | `eip155:4663` | `robinhood` (also `robinhood-chain`) | USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` | `Global Dollar`, `1` |
| Arbitrum One (opt-in) | `eip155:42161` | `arbitrum` (also `arbitrum-one`) | USDC `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` | `USD Coin`, `2` |
| OP Mainnet (opt-in) | `eip155:10` | `optimism` (also `op-mainnet`) | USDC `0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85` | `USD Coin`, `2` |
| Unichain (opt-in) | `eip155:130` | `unichain` | USDC `0x078D782b760474a361dDA0AF3839290b0EF57AD6` | `USDC`, `2` |

Arbitrum One, OP Mainnet and Unichain are served only when listed in `X402_CHAINS`; the settlement account then needs ETH on
them for gas. The Omega facilitator (`https://x402.omegavault.tech`) serves Base, Robinhood Chain and Arbitrum One. Ethereum is not offered: settling there costs more gas than most micropayments are worth.

## Endpoints

| | |
| --- | --- |
| `POST /verify` | `{ x402Version, paymentPayload, paymentRequirements }` → `{ isValid, invalidReason?, invalidMessage?, payer? }`. Read-only. |
| `POST /settle` | same body → `{ success, errorReason?, errorMessage?, payer, transaction, network, amount? }` |
| `GET /supported` | `kinds` (v1 and v2, `exact`, both networks; `extra.assetTransferMethods`, `extra.assets`), `extensions: []`, `signers: { "eip155:*": [settlement address] }` |
| `GET /health` | `{ status, version, verifyOnly }`, any Host |

Reason codes are those of the x402 specification (section 9): `invalid_exact_evm_payload_signature`,
`..._authorization_value_mismatch` (the authorization must equal the amount exactly; a direct transfer must be at
least the amount), `..._recipient_mismatch`, `..._valid_after`, `..._valid_before`, `insufficient_funds`,
`invalid_network`, `invalid_payload`, `invalid_payment_requirements`, `unsupported_scheme`, `invalid_x402_version`,
`invalid_transaction_state` (used nonce, used or reverted transaction, too few confirmations, too old),
`unexpected_verify_error` / `unexpected_settle_error` (the chain could not be read), `settlement_pending` (sent, no
receipt in time; `transaction` holds the hash: check it before retrying). Malformed requests get HTTP 400, every
other answer HTTP 200 with the JSON above.

## Transfer methods

**`eip3009`** (default). The payer signs an EIP-712 `TransferWithAuthorization` for the token. Verify checks, in
order: payTo and exact amount, `validAfter <= now`, `validBefore > now + 6 s`, the signature (an EOA: ECDSA recovers
to `from`; a contract wallet: `isValidSignature(digest, signature)` must return `0x1626ba7e`, so Omega agent wallets
v2 work), `authorizationState(from, nonce) == false` (USDG does not revert on a used nonce, so this is checked
explicitly), `balanceOf(from) >= value`, then an `eth_call` simulation of `transferWithAuthorization` (the `bytes
signature` overload) from the settlement address. Settle verifies again, sends the transaction from the settlement
account, waits for the receipt, and counts it as paid only if the receipt holds the token's
`Transfer(from, payTo, value)` log. Concurrent settles of the same (chain, token, from, nonce) send one transaction;
the others are refused.

**`direct-transfer`** (Omega extension, for wallets that pay with an on-chain transfer). The seller offers it as a
separate option with `extra.assetTransferMethod: "direct-transfer"` (v2: echoed in `accepted.extra`; v1:
`payload.assetTransferMethod`). Payload: `{ transaction, from, to?, value?, asset? }`. Verify: the receipt is a
success on that chain, it holds a `Transfer` log of the allowlisted token from `from` to `payTo` of at least the
amount, it has `X402_MIN_CONFIRMATIONS`, its block is at most `X402_MAX_TRANSFER_AGE_SECONDS` old, and the hash was
not used. Settle marks the hash used (atomic in process, appended and fsynced to `X402_CONSUMED_STORE_PATH` before
answering): each transfer pays for exactly one request. It needs no key and works in verify-only mode. Limit: the
proof is the public hash, so whoever presents it first gets the request it paid for; keep the max age short.

## Configuration (environment)

| Variable | Default | |
| --- | --- | --- |
| `X402_FACILITATOR_PRIVATE_KEY` | — | **Secret.** Settlement account (gas on both chains). Required unless `X402_VERIFY_ONLY=1`. Set from stdin, never in a file. Removed from the process environment after start. |
| `X402_VERIFY_ONLY` | off | `1`: no key; eip3009 settles answer `unexpected_settle_error`; direct-transfer settles work. |
| `X402_SETTLE_TOKEN` | — | **Secret.** When set, `/verify` and `/settle` need `Authorization: Bearer <token>` (sellers configure it as `facilitatorToken`). At least 24 characters. |
| `X402_ALLOWED_PAY_TO` | any | Comma-separated payee addresses served (others: `invalid_payment_requirements`, nothing sent). The settlement account pays the gas of every eip3009 settle, so an open facilitator lets anyone move dust between two of their own addresses at your cost: set this or `X402_SETTLE_TOKEN` before public traffic (the service warns at start when neither is set). |
| `X402_CONSUMED_STORE_PATH` | memory | JSON-lines file of used direct-transfer hashes. Must be on a volume (Railway: `/data/x402-consumed.jsonl`); without it the service warns at start. |
| `X402_CHAINS` | `8453,4663` | Subset of `8453,4663,42161,10,130` to serve. |
| `X402_RPC_8453`, `X402_RPC_4663`, `X402_RPC_42161`, `X402_RPC_10`, `X402_RPC_130` | public RPCs | Treated as secrets: never logged or printed. |
| `X402_MIN_CONFIRMATIONS` | `1` | Direct transfers. |
| `X402_MAX_TRANSFER_AGE_SECONDS` | `3600` | Direct transfers. |
| `X402_SETTLE_RECEIPT_TIMEOUT_MS` | `30000` | Then `settlement_pending`. |
| `X402_RPC_TIMEOUT_MS` | `10000` | |
| `X402_ALLOWED_HOSTS` | any | Host allowlist (421); `/health` answers any host. |
| `X402_CLIENT_IP_HEADER` | socket peer | Set to `x-real-ip` only after the edge test. |
| `X402_MAX_BODY_BYTES`, `X402_RATE_LIMIT_RPS`, `X402_RATE_LIMIT_BURST`, `X402_SETTLE_COST`, `X402_MAX_IN_FLIGHT`, `X402_MAX_SETTLES_IN_FLIGHT` | 65536, 5, 100, 4, 64, 16 | Bounds. |
| `X402_HOST`, `X402_PORT` (or `PORT`) | `127.0.0.1`, `3800` | |

Hardening as in `services/mcp-http`: bounded bodies (413), JSON only (415), per-client token bucket (429 +
`Retry-After`), in-flight limits (503), time limits per verify and settle, header and request timeouts, Host
allowlist, browser requests refused (403). The access log holds route, status, duration, request id, network,
transfer method, the result code and the settlement transaction hash; never bodies, signatures, addresses, RPC URLs
or keys.

## In code

```ts
import { createFacilitator, startFacilitatorServer } from '@omega/x402-facilitator';

const facilitator = createFacilitator({
  chains: { 8453: { rpcUrl: 'http://127.0.0.1:8545' }, 4663: {} }, // {} = public RPC; or { io } in tests
  settlementKey,            // 0x… (or verifyOnly: true)
  consumedStorePath: '/data/x402-consumed.jsonl',
});
const { url, close } = await startFacilitatorServer({ facilitator, port: 0, host: '127.0.0.1', allowedHosts: [] });
```

## Tests

```sh
pnpm vitest run services/x402-facilitator
```

`facilitator.test.ts` (logic on in-memory chains that really check signatures), `redteam.test.ts` (oversized and
malformed bodies, Host, Origin, bearer token, rate limits, replays, tampering, concurrency, secrets in logs and
startup), `anvil.test.ts` (skipped without anvil: the real JSON-RPC code against a local anvil with chain id 4663 and
8453, a test EIP-3009 token from `test-contracts/Mock3009.sol` placed at the real token address, an EOA payer, an
ERC-1271 wallet payer and a direct transfer).
