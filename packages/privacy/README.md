# @omegavaultrh/privacy

OMEGA privacy pools on Robinhood Chain: shielded action builders (send, swap, bridge-out, withdraw) with their review
data, pool reads, note maths, the encrypted notes file, on-device PLONK proving inputs and the proving worker body,
the relayer client and stealth-key helpers.

```sh
npm install @omegavaultrh/privacy @omegavaultrh/chain
```

```js
import { createReadClient } from '@omegavaultrh/chain';
import { circuitFiles, loadLivePrivacy } from '@omegavaultrh/privacy';

const rc = createReadClient(4663);
const live = await loadLivePrivacy(rc, 4663, {
  base: 'https://app.omegavault.tech/privacy/keys/',
  pin: '9840dba4719a525326d9c4073f35bee5a6da1039df5cccfd57954cce68637336', // sha256 of manifest.json
  relayerUrl: 'https://relay.omegavault.tech', aspUrl: null,
});
for (const p of live.pools) console.log(`${p.label}: ${p.address}, deposit fee ${p.vettingFeeBps / 100}%`);
console.log(live.keysError ?? circuitFiles(live.keys, 'withdraw_main').zkey); // { url, sha256 }
```

## Proving keys are not in this package

Proofs are made on the user's device with [snarkjs](https://github.com/iden3/snarkjs) (PLONK over the public Hermez
Powers of Tau, so there is no setup ceremony and no setup secret). The circuit wasm, zkey and verification key are
large and are **not** shipped in this package. They are downloaded at run time from a keys base URL, and every file is
checked against a sha256 before use:

1. You pin the sha256 of the keys `manifest.json` in your app (the `pin` above, for the keys OMEGA serves at
   `https://app.omegavault.tech/privacy/keys/`).
2. `loadProvingKeys` / `loadLivePrivacy` download the manifest and refuse it unless its sha256 equals the pin.
3. The manifest lists each file with its own sha256 and size; `fetchPinned` and the prover worker refuse any file
   whose hash differs. A swapped or truncated key is never used.

The keys can be rebuilt byte for byte from `contracts/circuits` in the OMEGA repository. When OMEGA publishes new keys,
the pin changes; take the new value from this README or from the OMEGA documentation, never from the server that
serves the keys.

Your app supplies the snarkjs worker (see `proveInWorker` and `runProveJob`) and the storage for the encrypted notes
file.

## Status

The SDK is in its `0.x` series: the API can still change between minor versions. It is built and tested in the
[OMEGA repository](https://github.com/OmegavaultRH/omega/tree/main/packages/privacy) and always uses the Omega contract
addresses verified on Robinhood Chain. Full documentation: [docs.omegavault.tech/developers/sdk](https://docs.omegavault.tech/developers/sdk).

Report security issues privately as described in [SECURITY.md](https://github.com/OmegavaultRH/omega/blob/main/SECURITY.md).

## License

MIT. See [LICENSE](./LICENSE).
