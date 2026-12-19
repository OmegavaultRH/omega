/**
 * Stealth receiving for the web app (docs/privacy/stealth-addresses.md). Key setup signs OMEGA's fixed EIP-712
 * message on THIS screen only; the security analyzer is told so with `stealthKeyRequestFromOmega: true`, and that
 * flag is set nowhere else (keyRequest builds the typed data itself; it never takes typed data from a page, a dapp
 * or the URL). Only the viewing key and spending public key are kept (sealed in the notes file); the spending key is
 * derived again from a fresh signature when, and only when, a payment is moved.
 */
import { PRIVACY_ADDON_LIVE } from '@omega/domain';
import { bytesToHex, hexToBytes, type Address, type Hex } from 'viem';
import { buildAnnouncementMetadata, buildRegisterKeysTx, decodeAnnouncementLog, finalizedCutoff, readStealthMetaAddress, scanAnnouncementLogs, stealthDeployment, ANNOUNCEMENT_TOPIC, type Announcement, type ReadClient } from '@omega/chain';
import { formatStealthMetaAddressUri, scanAnnouncements, stealthKeysFromWalletSignature, stealthKeysTypedData, viewerOf, wipeStealthKeys, type StealthViewer } from '@omega/crypto';
import { analyzeTypedData, type AnalysisReport } from '@omega/security';
import { STEALTH_PRIVACY_NOTES } from '@omega/sdk';
import type { StealthViewerRecord } from './notes.ts';
import type { ShieldedNetwork } from './config.ts';

export { STEALTH_PRIVACY_NOTES };

export interface KeyRequest {
  /** eth_signTypedData_v4 payload (EIP712Domain included, integers as decimal strings). */
  json: string;
  analysis: AnalysisReport;
}

/**
 * The one place the stealth-key message is requested. Built here from the connected account only, analyzed with the
 * own-screen flag, and handed to the wallet by the key setup screen.
 */
export function keyRequest(account: Address, chainId: number, now = Date.now()): KeyRequest {
  const td = stealthKeysTypedData(account);
  const json = JSON.stringify({
    domain: td.domain,
    types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }], ...td.types },
    primaryType: td.primaryType,
    message: { ...td.message, schemeId: td.message.schemeId.toString(), keyVersion: td.message.keyVersion.toString() },
  });
  const analysis = analyzeTypedData(td as unknown as Parameters<typeof analyzeTypedData>[0], { chainId, now, stealthKeyRequestFromOmega: true });
  return { json, analysis };
}

/** Verify the signature, derive the keys, keep only the scanning half; the spending key is wiped before returning. */
export async function viewerFromSignature(account: Address, signature: Hex, now = Date.now()): Promise<StealthViewerRecord> {
  const keys = await stealthKeysFromWalletSignature(account, signature);
  try {
    const v = viewerOf(keys);
    return { account, viewingKey: bytesToHex(v.viewingKey), spendingPublicKey: bytesToHex(v.spendingPublicKey), metaAddress: keys.stealthMetaAddress, createdAt: now };
  } finally {
    wipeStealthKeys(keys);
  }
}

export const viewerOfRecord = (r: StealthViewerRecord): StealthViewer => ({ viewingKey: hexToBytes(r.viewingKey as Hex), spendingPublicKey: hexToBytes(r.spendingPublicKey as Hex) });
export const metaUri = (r: Pick<StealthViewerRecord, 'metaAddress'>) => formatStealthMetaAddressUri(r.metaAddress as Hex, 'eth');

export function registerTx(chainId: number, metaAddress: Hex) {
  if (!stealthDeployment(chainId)) return null;
  return buildRegisterKeysTx(chainId, { stealthMetaAddress: metaAddress });
}

export async function lookupMetaAddress(rc: ReadClient, account: Address): Promise<Hex | null> {
  if (!stealthDeployment(rc.chain.id)) throw new Error('No ERC-6538 registry on this network.');
  return readStealthMetaAddress(rc, account);
}

export const SCAN_WINDOWS = [
  { id: 'recent', blocks: 250_000n, label: 'Last 250,000 blocks (about 7 hours)' },
  { id: 'day', blocks: 1_000_000n, label: 'Last 1,000,000 blocks (about 1 day)' },
  { id: 'week', blocks: 6_000_000n, label: 'Last 6,000,000 blocks (about 1 week)' },
] as const;
export type ScanWindow = (typeof SCAN_WINDOWS)[number]['id'];

export interface StealthScanResult {
  payments: Announcement[];
  total: number;
  viewTagHits: number;
  scannedFrom: bigint;
  scannedTo: bigint;
  complete: boolean;
  cutoffSource: string;
  errors: string[];
  source: string;
}

/**
 * Bounded scan up to the finalized block. Robinhood Chain: the ERC-5564 singleton. Local devnet: the send adapter,
 * which emits the same Announcement event because anvil has no announcer. Matching happens here, on this device.
 */
export async function scanStealth(rc: ReadClient, net: ShieldedNetwork, viewer: StealthViewer, window: ScanWindow): Promise<StealthScanResult> {
  const w = SCAN_WINDOWS.find((x) => x.id === window)!;
  const cut = await finalizedCutoff(rc);
  const fromBlock = cut.block > w.blocks ? cut.block - w.blocks : 0n;
  if (stealthDeployment(rc.chain.id)) {
    const r = await scanAnnouncementLogs(rc, { fromBlock });
    const mine = scanAnnouncements(r.announcements, viewer);
    return { payments: mine.matches, total: r.announcements.length, viewTagHits: mine.viewTagHits, scannedFrom: r.scannedFrom, scannedTo: r.scannedTo, complete: r.complete, cutoffSource: r.cutoffSource, errors: r.errors, source: `${r.provider} · ERC-5564 announcer` };
  }
  if (!net.announcer) throw new Error('No ERC-5564 announcer on this network.');
  const from = fromBlock < net.fromBlock ? net.fromBlock : fromBlock;
  const logs = (await rc.client.request({ method: 'eth_getLogs', params: [{ address: net.announcer, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${cut.block.toString(16)}`, topics: [ANNOUNCEMENT_TOPIC] }] } as never)) as Parameters<typeof decodeAnnouncementLog>[0][];
  const all = logs.map((l) => decodeAnnouncementLog(l, net.announcer!)).filter((a): a is Announcement => !!a);
  const mine = scanAnnouncements(all, viewer);
  return { payments: mine.matches, total: all.length, viewTagHits: mine.viewTagHits, scannedFrom: from, scannedTo: cut.block, complete: true, cutoffSource: cut.source, errors: [], source: `${rc.provider} · devnet send adapter announcements` };
}

/** Plain guidance for moving a stealth payment without re-linking it (stealth-addresses.md "Moving funds out"). */
export const WITHDRAW_GUIDANCE = [
  'A stealth address starts with no ETH for gas. Paying that gas from your main account links the two permanently.',
  PRIVACY_ADDON_LIVE ? 'Preferred: have gas paid by a relayer or paymaster that is not tied to you.' : 'Preferred: have gas paid by a relayer or paymaster that is not tied to you (OMEGA’s relayer is coming soon).',
  'Or: send a private payment from a shielded pool straight into the stealth address (Send privately → stealth meta-address), so the gas money has no visible origin.',
  'Move each stealth balance on its own, at different times, to destinations that are not your main account.',
  'Moving a payment needs the stealth spending key: OMEGA derives it from a fresh wallet signature at that moment and wipes it after signing. This build shows the guidance only; it does not sign from stealth addresses.',
] as const;

export { buildAnnouncementMetadata };
