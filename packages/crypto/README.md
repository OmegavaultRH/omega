# @omegavaultrh/crypto

Client-side cryptography for OMEGA: ML-DSA-65 post-quantum device keys for Omega vaults, the canonical vault
authorization payload and digest, device pairing, sealed key containers, stealth address keys (ERC-5564) and
Poseidon. Keys are made and used on the user's device; nothing here sends a key anywhere.

```sh
npm install @omegavaultrh/crypto viem
```

```js
import { buildVaultAction, describeVaultAction, deviceKeyHash, mldsaKeygen, signVaultDigest, vaultAuthDigest, verifyVaultDigest } from '@omegavaultrh/crypto';
import { hexToBytes } from 'viem';

const device = mldsaKeygen(); // ML-DSA-65 key pair, generated locally
const domain = { chainId: 4663, vault: '0xa1501af465e9f93a524ee5e24822fd0e2efc7772' };
const action = buildVaultAction('TRANSFER', { deviceKeyHash: deviceKeyHash(device.publicKey), asset: '0x0000000000000000000000000000000000000000', amount: 10n ** 15n, recipient: '0x000000000000000000000000000000000000dEaD', nonce: 0n, expiry: 2_000_000_000n });
const digest = hexToBytes(vaultAuthDigest(domain, action)); // what the vault contract checks on chain
const signature = signVaultDigest(device.secretKey, digest);
console.log(describeVaultAction(domain, action));
console.log('signature bytes:', signature.length, 'valid:', verifyVaultDigest(device.publicKey, digest, signature));
```

`@omegavaultrh/crypto/hdwallet` holds the BIP-39 / BIP-32 helpers used by the OMEGA wallet.

## Status

The SDK is in its `0.x` series: the API can still change between minor versions. It is built and tested in the
[OMEGA repository](https://github.com/OmegavaultRH/omega/tree/main/packages/crypto) and always uses the Omega contract
addresses verified on Robinhood Chain. Full documentation: [docs.omegavault.tech/developers/sdk](https://docs.omegavault.tech/developers/sdk).

Report security issues privately as described in [SECURITY.md](https://github.com/OmegavaultRH/omega/blob/main/SECURITY.md).

## License

MIT. See [LICENSE](./LICENSE). The common-password list behind the password checks comes from
[SecLists](https://github.com/danielmiessler/SecLists) (MIT).
