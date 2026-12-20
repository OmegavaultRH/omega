/**
 * The privacy proving keys this app version uses: the key list the Omega web app publishes, pinned in the app
 * (keysManifest.generated.ts, written by scripts/gen-privacy-keys.mjs). The list is read from the app, never from the
 * network, and refused unless its sha256 equals the pin; every file it names is then checked against it (keyCache.ts).
 * The keys are PLONK keys on the public Hermez Powers of Tau (no setup ceremony, no setup secret).
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { KeysError, KeysManifestSchema, remoteKeysBase, type ProvingKeys } from '@omega/privacy';
import { KEYS_MANIFEST_SHA256, KEYS_MANIFEST_TEXT } from './keysManifest.generated';

/** Where the proving keys are downloaded from (the Omega web app). Every file is checked, so the server is not trusted. */
export const PRIVACY_KEYS_BASE = 'https://app.omegavault.tech/privacy/keys/';

/** The pinned key list for `chainId`, or a KeysError (the screen shows the reason and keeps private actions off). */
export function phoneProvingKeys(chainId: number, text: string = KEYS_MANIFEST_TEXT, pin: string = KEYS_MANIFEST_SHA256, base: string = PRIVACY_KEYS_BASE): ProvingKeys {
  if (!/^[0-9a-f]{64}$/.test(pin)) throw new KeysError('bad_pin', 'This version of the app has a malformed proving-key fingerprint.');
  const got = bytesToHex(sha256(utf8ToBytes(text)));
  if (got !== pin) throw new KeysError('hash_mismatch', 'The proving-key list in this app does not match its fingerprint. Reinstall the app.');
  const b = remoteKeysBase(base);
  if (!b) throw new KeysError('bad_manifest', 'The proving-key address is not a plain https address.');
  let manifest;
  try {
    manifest = KeysManifestSchema.parse(JSON.parse(text));
  } catch {
    throw new KeysError('bad_manifest', 'The proving-key list is malformed.');
  }
  if (manifest.chainId !== chainId) throw new KeysError('wrong_chain', `The proving keys are for chain ${manifest.chainId}, not ${chainId}.`);
  return { base: b, manifest, manifestSha256: pin };
}
