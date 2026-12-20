# @omegavaultrh/chain

Robinhood Chain access for OMEGA, built on [viem](https://viem.sh): the chain registry, a typed read client, every
verified Omega contract address, Omega swap routing with its fee, Uniswap v2/v3/v4, HoodLock, the canonical bridge
and the Across and Relay adapters. Reads only, plus builders that return unsigned transactions.

```sh
npm install @omegavaultrh/chain @omegavaultrh/domain
```

```js
import { createReadClient, omegaDeployment, quoteAnyTokenRoute, readUniversalFeeBps, universalAdapterFor, UNISWAP_V3_DEPLOYMENTS, USDG_4663 } from '@omegavaultrh/chain';
import { formatUnits, parseUnits } from '@omegavaultrh/domain';

const rc = createReadClient(4663); // Robinhood Chain mainnet, public RPC (pass { rpcUrl } for your own)
const WETH = UNISWAP_V3_DEPLOYMENTS[4663].weth;
const feeBps = await readUniversalFeeBps(rc, universalAdapterFor(4663), WETH, USDG_4663); // live Omega fee rate
const route = await quoteAnyTokenRoute(rc, { tokenIn: WETH, tokenOut: USDG_4663, amountIn: parseUnits('0.01', 18), slippageBps: 50, feeBps });
console.log(`0.01 ETH -> ${formatUnits(route.expectedOut, 6)} USDG via ${route.legLabels.join(', ')}`);
console.log(`Omega fee ${feeBps / 100}% = ${formatUnits(route.feeAmount, 18)} ETH`);
console.log('Omega fee collector:', omegaDeployment(4663, 'feeCollector'));
```

## Status

The SDK is in its `0.x` series: the API can still change between minor versions. It is built and tested in the
[OMEGA repository](https://github.com/OmegavaultRH/omega/tree/main/packages/chain) and always uses the Omega contract
addresses verified on Robinhood Chain. Full documentation: [docs.omegavault.tech/developers/sdk](https://docs.omegavault.tech/developers/sdk).

Report security issues privately as described in [SECURITY.md](https://github.com/OmegavaultRH/omega/blob/main/SECURITY.md).

## License

MIT. See [LICENSE](./LICENSE).
