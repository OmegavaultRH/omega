/**
 * Stealth receiving (ERC-5564 scheme 1 + ERC-6538 registry) for the mobile Stealth screen, on top of
 * @omega/sdk/stealth. Read and build only: nothing here signs or sends.
 *
 * Keys come from a wallet signature over fixed typed data. On mobile that signature needs a signing wallet
 * (the built-in wallet or WalletConnect). Never ask a user to paste that signature: whoever
 * holds it can see and spend every stealth payment. The demo uses synthetic keys generated on this phone, kept in
 * memory only and wiped when the screen closes.
 */
import { createStealthApi, STEALTH_PRIVACY_NOTES, type StealthPayments } from '@omega/sdk/stealth';
import { formatStealthMetaAddressUri, randomBytes, stealthKeysFromSecrets, stealthKeysTypedData, viewerOf, wipeStealthKeys, type StealthKeys } from '@omega/crypto';
import type { AnnouncementScanOptions, ReadClient } from '@omega/chain';
import { stealthDeployment } from '@omega/chain';

export { STEALTH_PRIVACY_NOTES };

/** Synthetic keys for the demo: random secrets from the OS CSPRNG, never derived from a real wallet. */
export function demoStealthKeys(rand: (n: number) => Uint8Array = randomBytes): StealthKeys {
  for (let i = 0; i < 8; i++) {
    const s = rand(32);
    const v = rand(32);
    try {
      const k = stealthKeysFromSecrets(s, v);
      s.fill(0);
      v.fill(0);
      return k;
    } catch {
      s.fill(0);
      v.fill(0);
    }
  }
  throw new Error('could not generate demo keys');
}

export function forgetKeys(k: StealthKeys | null | undefined): void {
  if (k) wipeStealthKeys(k);
}

/** What a payer needs: the meta-address (public). Safe to show and copy; it contains public keys only. */
export function receiveView(metaAddress: `0x${string}`) {
  return { hex: metaAddress, uri: formatStealthMetaAddressUri(metaAddress, 'robinhood') };
}

/** Typed data the user's wallet would sign to create (and later recover) the keys. Shown verbatim before hand-off. */
export function keySetupMessage(account: `0x${string}`) {
  const t = stealthKeysTypedData(account);
  return { domain: `${t.domain.name} v${t.domain.version}`, purpose: t.message.purpose, account: t.message.account, schemeId: t.message.schemeId.toString(), keyVersion: t.message.keyVersion.toString() };
}

/** Default scan range: from the first announcement ever made on Robinhood Chain (full history, read-only). */
export function defaultScanFrom(chainId = 4663): bigint {
  return stealthDeployment(chainId)?.firstAnnouncementBlock ?? 0n;
}

export interface IncomingScan {
  payments: StealthPayments['payments'];
  total: number;
  viewTagHits: number;
  scannedFrom: bigint;
  scannedTo: bigint;
  complete: boolean;
  provider: string;
  errors: string[];
}

/** Bounded read of public announcements; matching happens locally with the viewing key. Only the viewer is used. */
export async function scanIncoming(rc: ReadClient, keys: StealthKeys, opts: Partial<AnnouncementScanOptions> = {}): Promise<IncomingScan> {
  const api = createStealthApi(rc);
  const viewer = viewerOf(keys);
  try {
    const r = await api.scan(viewer, { fromBlock: opts.fromBlock ?? defaultScanFrom(rc.chain.id), pageSize: opts.pageSize ?? 10_000_000n, maxPages: opts.maxPages ?? 40, ...(opts.toBlock !== undefined ? { toBlock: opts.toBlock } : {}) });
    return { payments: r.payments, total: r.scan.total, viewTagHits: r.scan.viewTagHits, scannedFrom: r.scan.scannedFrom, scannedTo: r.scan.scannedTo, complete: r.scan.complete, provider: r.scan.provider, errors: r.scan.errors };
  } finally {
    viewer.viewingKey.fill(0);
  }
}

/** Registered meta-address of any account (read-only eth_call to the ERC-6538 registry), or null. */
export async function lookupRegistered(rc: ReadClient, account: `0x${string}`): Promise<`0x${string}` | null> {
  return createStealthApi(rc).lookupMetaAddress(account);
}
