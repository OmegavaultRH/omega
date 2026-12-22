# @omegavaultrh/x402-seller

Put an x402 paywall (HTTP 402 pay-per-request, versions 1 and 2) in front of any API, paid in **USDC on Base** or
**USDG on Robinhood Chain** (and USDC on Arbitrum One with `usdcOnArbitrum`), verified and settled by a facilitator (default: the Omega facilitator,
`https://x402.omegavault.tech`, source in `services/x402-facilitator` of the
[OMEGA repository](https://github.com/OmegavaultRH/omega)). No dependencies; Node 20.19+, Workers, Deno, Bun.

```sh
npm install @omegavaultrh/x402-seller
```

```ts
import { acceptOmegaStablecoins, paywallFetch } from '@omegavaultrh/x402-seller';

// USDC on Base + USDG on Robinhood Chain at $0.01, each as a signed authorization and as a direct transfer.
const accepts = acceptOmegaStablecoins({ payTo: '0xYourAddress…', price: '0.01' });

export const GET = paywallFetch({ accepts, description: 'Market data' }, async (req, payment) => Response.json({ data: '…' }));
```

Node `http`:

```ts
import { createServer } from 'node:http';
import { paywallNode, usdcOnBase, usdgOnRobinhood, withDirectTransfer } from '@omegavaultrh/x402-seller';

const accepts = withDirectTransfer([usdcOnBase({ payTo, price: '0.05' }), usdgOnRobinhood({ payTo, amount: 50_000n })]);
createServer(paywallNode({ accepts, publicOrigin: 'https://api.example.com' }, async (req, payment) => ({ status: 200, body: { hello: payment.payer } }))).listen(8080);
```

## What happens

1. No payment header: **402** with `PAYMENT-REQUIRED` (base64 JSON, version 2: `resource`, `accepts`) and a version 1
   JSON body (`{ x402Version: 1, error, accepts }` with `network: "base" | "robinhood"`, `maxAmountRequired`).
2. `PAYMENT-SIGNATURE` (v2) or `X-PAYMENT` (v1): the payment must match one offered option exactly (scheme, network,
   asset, payTo, amount, transfer method), otherwise 402 without calling the facilitator.
3. `POST {facilitator}/verify`. Refused: 402 with the reason. Facilitator unreachable: 503.
4. Your handler runs. A status >= 400 (or a throw: 500) is passed through and **nothing is settled**.
5. `POST {facilitator}/settle`. Success: your response plus `PAYMENT-RESPONSE` (v2) / `X-PAYMENT-RESPONSE` (v1).
   Failure (including `settlement_pending`): **402** with the failure in that header; your body is not delivered.
   Facilitator unreachable at settle: 502, body not delivered.

Facilitator calls: 15 s for verify, 70 s for settle (it waits for the on-chain receipt), 64 KiB response limit,
https only (http for localhost), no redirects.

## API

| Export | |
| --- | --- |
| `usdcOnBase({ payTo, price? \| amount?, maxTimeoutSeconds? })` | Requirement for USDC on Base (`eip155:8453`, extra `{ name: "USD Coin", version: "2" }`). `price` in dollars (`"0.01"`), `amount` in base units (6 decimals). |
| `usdgOnRobinhood({ … })` | USDG on Robinhood Chain (`eip155:4663`, extra `{ name: "Global Dollar", version: "1" }`). |
| `usdcOnArbitrum({ … })`, `usdcOnOptimism({ … })`, `usdcOnUnichain({ … })` | USDC on Arbitrum One (`eip155:42161`) and OP Mainnet (`eip155:10`), extra `{ name: "USD Coin", version: "2" }`; on Unichain (`eip155:130`) `{ name: "USDC", version: "2" }`. The facilitator must serve those chains (the Omega facilitator: `X402_CHAINS`). Not in `acceptOmegaStablecoins`. |
| `directTransfer(r)`, `withDirectTransfer(rs)` | The same option paid by an on-chain transfer (`extra.assetTransferMethod: "direct-transfer"`), how Omega agent wallets pay. |
| `acceptOmegaStablecoins({ payTo, price, payToRobinhood?, directTransfer? })` | Both chains, plus the direct-transfer twins (default). |
| `paywallFetch(config, handler)` | `(Request) => Promise<Response>`; `handler(req, payment)`. |
| `paywallNode(config & { publicOrigin? }, handler)` | `(req, res) => Promise<void>`; `handler(req, payment)` returns `{ status?, headers?, body? }` (string/bytes as is, else JSON). |
| `createPaywall(config)` | Framework-neutral core: `begin({ method, url, header(name) })` → `{ kind: 'respond', response }` or `{ kind: 'paid', payment, settle() }`. |

`config`: `{ accepts: PaymentRequirements[] | (req) => …, facilitatorUrl?, facilitatorToken?, description?, mimeType?,
serviceName?, resourceUrl?, verifyTimeoutMs?, settleTimeoutMs?, maxFacilitatorResponseBytes?, fetch? }`.
`facilitatorToken` is sent as `Authorization: Bearer …` when the facilitator requires one (`X402_SETTLE_TOKEN`).
`payment`: `{ version, payer, requirement }`.

Behind a proxy, set `resourceUrl` (fetch) or `publicOrigin` (Node) so payers see the public URL: clients such as the
Omega MCP server refuse to pay for a resource on another origin.

## Tests

In the OMEGA repository:

```sh
pnpm vitest run packages/x402-seller             # with a fake facilitator
pnpm vitest run services/x402-facilitator/src/e2e.test.ts   # with the real facilitator over HTTP
```
