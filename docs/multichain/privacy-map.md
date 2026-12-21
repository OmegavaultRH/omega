# Privacy map: network reads

Who receives what when the wallet reads a network. Applies to the web app; extension and mobile entries are added when
those clients gain a network.

| Flow | Recipient | Fields sent | When | User control | Retention |
| --- | --- | --- | --- | --- | --- |
| Robinhood Chain balances, tokens, history | `rpc.mainnet.chain.robinhood.com` (Robinhood Chain public RPC) | account address, contract addresses read, the user's IP and browser headers | Whenever an account is connected or watched | Disconnect or stop watching | Set by the RPC operator; not documented to us |
| Base ETH balance | `mainnet.base.org` (Base public RPC, operated for Base) | account address, block queries, IP and headers | Only after the user picks **Base** or **All networks** (default view reads Robinhood Chain only; e2e-tested) | Switch back to Robinhood Chain | Set by the RPC operator; not documented to us |
| Base send preview | `mainnet.base.org` | sender address, recipient, amount (in `eth_estimateGas`, `eth_call` and the GasPriceOracle call), IP | Only when the user presses **Preview transfer** | Do not preview | As above |

What the user should know (shown in the docs, not hidden in the UI):

- An RPC operator can link the addresses one browser asks about. Picking **All networks** tells both operators about the
  same address at about the same time. Omega does not add any identifier of its own.
- A preview tells the Base RPC who you might pay and how much, before you decide. Nothing is signed or broadcast.
- Omega's own servers receive none of these reads; no analytics event carries an address, balance or amount.

Open items:

- Base went live on the public endpoint `https://mainnet.base.org` (2026-12-21). A dedicated production RPC provider
  for Base still needs a written retention and logging answer before it replaces it.
- Cross-network discovery stays user-controlled: Omega does not scan other networks for an address on its own.
