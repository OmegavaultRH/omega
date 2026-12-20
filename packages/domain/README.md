# @omegavaultrh/domain

The core OMEGA domain model, with no network access: exact `bigint` amounts, the governed Omega fee table, the
40/50/10 revenue split, transaction lifecycle states, quotes, assets, typed errors and the official $OMEGA token
registry. Every other OMEGA package builds on it.

```sh
npm install @omegavaultrh/domain
```

```js
import { FEE_SCHEDULE, formatUnits, parseUnits, splitRevenue } from '@omegavaultrh/domain';
import { omegaLookalike, omegaToken } from '@omegavaultrh/domain/omegaToken';

const fee = parseUnits('1.5', 6); // 1.5 USDG = 1_500_000n base units, never a float
const split = splitRevenue(fee);  // 40% $LOCK buyback, 50% $OMEGA lockers, 10% team
console.log(formatUnits(split.hoodlock, 6), formatUnits(split.lockers, 6), formatUnits(split.team, 6));
for (const f of FEE_SCHEDULE) console.log(`${f.label}: ${f.startingBps / 100}%`);
console.log('official $OMEGA:', omegaToken(4663)?.address);
console.log('"ΩMEGA" looks like OMEGA by its', omegaLookalike('Omega', 'ΩMEGA')); // only the address is identity
```

Subpath imports: `@omegavaultrh/domain/amount`, `/asset`, `/errors`, `/fees`, `/i18n`, `/lifecycle`, `/maturity`,
`/omegaToken` and `/revenue`.

## Status

The SDK is in its `0.x` series: the API can still change between minor versions. It is built and tested in the
[OMEGA repository](https://github.com/OmegavaultRH/omega/tree/main/packages/domain) and always uses the Omega contract
addresses verified on Robinhood Chain. Full documentation: [docs.omegavault.tech/developers/sdk](https://docs.omegavault.tech/developers/sdk).

Report security issues privately as described in [SECURITY.md](https://github.com/OmegavaultRH/omega/blob/main/SECURITY.md).

## License

MIT. See [LICENSE](./LICENSE).
