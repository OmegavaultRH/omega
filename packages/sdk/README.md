# @omegavaultrh/sdk

The OMEGA SDK for Robinhood Chain: one typed client for chain reads, unsigned
transaction building, local transaction analysis, Omega swaps with their fee, Omega vault authorizations, stealth
addresses (ERC-5564) and privacy-pool calldata. It uses the Omega contract addresses verified on chain.

```sh
npm install @omegavaultrh/sdk
```

```js
import { createOmegaSdk, omegaContracts } from '@omegavaultrh/sdk';

const sdk = createOmegaSdk({ chainId: 4663 }); // Robinhood Chain mainnet, public RPC
const caps = sdk.capabilities();
console.log(`chain ${caps.chain.name}: reads ${caps.reads}, writes ${caps.writes}`);
console.log('live features:', caps.features.filter((f) => f.availability === 'Live').map((f) => f.id).join(', '));
console.log('Omega swap router:', omegaContracts(4663).swapRouter);
console.log('HoodLock locks so far:', await sdk.hoodlock.totalLocks());
const usdg = await sdk.tokens.metadata('0x5fc5360d0400a0fd4f2af552add042d716f1d168');
console.log(`${usdg.symbol} has ${usdg.decimals} decimals`);
```

## Rules the SDK follows

- Amounts are `bigint` base units end to end. No floats for value comparisons.
- No backend signing and no key export. Signing happens in the user's wallet or on the user's device.
- Every money-moving builder returns an unsigned, reviewable request (`to`, `data`, `value`, `description`).
  Nothing is retried automatically.
- Unsupported networks are detected and reported, never silently accepted.

More examples, including reading a vault, quoting an Omega swap, checking $OMEGA and planning a vault withdrawal:
[examples/](https://github.com/OmegavaultRH/omega/tree/main/examples).

The SDK builds on [@omegavaultrh/chain](https://www.npmjs.com/package/@omegavaultrh/chain),
[@omegavaultrh/security](https://www.npmjs.com/package/@omegavaultrh/security),
[@omegavaultrh/crypto](https://www.npmjs.com/package/@omegavaultrh/crypto) and
[@omegavaultrh/domain](https://www.npmjs.com/package/@omegavaultrh/domain); install them too when you import from them
directly.

## Status

The SDK is in its `0.x` series: the API can still change between minor versions. It is built and tested in the
[OMEGA repository](https://github.com/OmegavaultRH/omega/tree/main/packages/sdk) and always uses the Omega contract
addresses verified on Robinhood Chain. Full documentation: [docs.omegavault.tech/developers/sdk](https://docs.omegavault.tech/developers/sdk).

Report security issues privately as described in [SECURITY.md](https://github.com/OmegavaultRH/omega/blob/main/SECURITY.md).

## License

MIT. See [LICENSE](./LICENSE).
