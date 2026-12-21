# OMEGA SDK examples

Five small programs that use the published OMEGA SDK packages against Robinhood Chain mainnet. They only read from
the chain and build requests: nothing is signed or sent, and no wallet or key is needed.

| File | What it shows |
| --- | --- |
| `read-vault.mjs` | Find the newest Omega quantum-resistant vault (or read one you pass) and print its on-chain state |
| `quote-omega-swap.mjs` | Quote ETH to USDG through the Omega swap contract, with the live Omega fee |
| `check-omega-token.mjs` | Tell the official $OMEGA token from a lookalike by address, not by name |
| `plan-vault-withdrawal.mjs` | Build a vault withdrawal with the Omega fee and the digests a device key would sign |
| `agent-tools.mjs` | The Omega agent tools for agent frameworks: list them and run the swap quote tool as a framework would |

## Run them in this repository

```sh
pnpm install
pnpm build:sdk                       # builds the packages and links them under their public names
node examples/read-vault.mjs
node examples/quote-omega-swap.mjs 0.5
node examples/check-omega-token.mjs
node examples/plan-vault-withdrawal.mjs
node examples/agent-tools.mjs
```

## Run them in your own project

```sh
npm install @omegavaultrh/sdk @omegavaultrh/chain @omegavaultrh/security @omegavaultrh/crypto @omegavaultrh/domain viem
```

Copy a file and run it with Node 20.19 or later. Set `OMEGA_RPC_URL` to use your own Robinhood Chain RPC instead of
the public one.
