# @omegavaultrh/security

Transaction security for OMEGA: calldata and EIP-712 decoding, findings with a verdict, allowance scans and revoke
builders, token risk checks, and the Omega vault transaction builders with the read-back checks that must pass before
anything is signed. Everything runs locally; simulations are plain `eth_call`s.

```sh
npm install @omegavaultrh/security viem
```

```js
import { analyzeTransaction, planVaultWithdraw } from '@omegavaultrh/security';
import { encodeFunctionData, erc20Abi, maxUint256 } from 'viem';

const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: ['0x000000000000000000000000000000000000dEaD', maxUint256] });
const report = analyzeTransaction({ from: '0x000000000000000000000000000000000000bEEF', to: USDG, data, value: 0n }, { chainId: 4663, now: Date.now() });
console.log(report.verdictText);
for (const f of report.findings) console.log(`- [${f.severity}] ${f.title}`);

const plan = planVaultWithdraw({ chainId: 4663, deviceKeyHash: `0x${'11'.repeat(32)}`, asset: null, amount: 10n ** 16n, recipient: '0x000000000000000000000000000000000000dEaD', nonce: 0n, expiry: 2_000_000_000n }, { bps: 10, deployed: true, sink: '0xb5f35AA91708c4F545b3510ADAeb8b334f443A69' });
for (const line of plan.lines) console.log(`${line.label}: ${line.value}`);
```

## Status

The SDK is in its `0.x` series: the API can still change between minor versions. It is built and tested in the
[OMEGA repository](https://github.com/OmegavaultRH/omega/tree/main/packages/security) and always uses the Omega contract
addresses verified on Robinhood Chain. Full documentation: [docs.omegavault.tech/developers/sdk](https://docs.omegavault.tech/developers/sdk).

Report security issues privately as described in [SECURITY.md](https://github.com/OmegavaultRH/omega/blob/main/SECURITY.md).

## License

MIT. See [LICENSE](./LICENSE).
