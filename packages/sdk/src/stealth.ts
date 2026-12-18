/**
 * Stealth addresses (ERC-5564 scheme 1 + ERC-6538 registry) for ordinary transfers. Read and build only: nothing here
 * signs or sends. The user's wallet signs the key-setup message, the transfer and the announcement.
 *
 * Typical flow
 *   Recipient, once:   keySetupTypedData(account) → wallet signs → keysFromSignature(account, sig)
 *                      → buildRegisterTx(keys.stealthMetaAddress)        (optional: publish in the registry)
 *   Sender, per payment: prepareSend({ registrant } | { metaAddress }, asset) → wallet sends transferTx, then announceTx
 *   Recipient, to find: scan(viewerOf(keys), { fromBlock }) → payments
 *                      → stealthKeyFor(payment, keys) when, and only when, a payment is moved; wipe it after use
 *
 * Read docs/privacy/stealth-addresses.md before showing this to users: it says what stays public.
 */
import { encodeFunctionData, erc20Abi, getAddress, type Hex } from 'viem';
import {
  buildAnnounceTx,
  buildAnnouncementMetadata,
  buildRegisterKeysTx,
  buildStealthSendViaOmega,
  feeDeadline,
  feeWrapperDeployment,
  readStealthMetaAddress,
  wrapperFee,
  scanAnnouncementLogs,
  stealthDeployment,
  type AnnouncedAsset,
  type Announcement,
  type AnnouncementScan,
  type AnnouncementScanOptions,
  type ReadClient,
} from '@omega/chain';
import {
  computeStealthKey,
  formatStealthMetaAddressUri,
  generateStealthAddress,
  parseStealthMetaAddress,
  scanAnnouncements,
  stealthKeysFromWalletSignature,
  stealthKeysTypedData,
  type StealthKeys,
  type StealthViewer,
} from '@omega/crypto';

export interface StealthUnsignedTx {
  chainId: number;
  to: `0x${string}`;
  data: Hex;
  value: bigint;
  description: string;
}

/** Plain-language limits, for UIs and docs. Keep in sync with docs/privacy/stealth-addresses.md. */
export const STEALTH_PRIVACY_NOTES = {
  hides: 'Which public account a payment is for: each payment goes to a fresh address that only the recipient can link to their meta-address.',
  doesNotHide: [
    'The sender: the payment and the announcement come from the sender’s account.',
    'The token and amount: the transfer is an ordinary public transfer.',
    'Later links: paying gas for a stealth address from your main account, or moving several stealth balances together, links them again.',
    'Anything from whoever holds the viewing key: it shows every incoming stealth payment (it cannot spend them).',
  ],
  recommendation: 'Fund stealth-address gas through a relayer or paymaster, or withdraw from a shielded pool into the stealth address, rather than from an account linked to you.',
} as const;

export interface PreparedStealthSend {
  stealthAddress: `0x${string}`;
  ephemeralPublicKey: Hex;
  viewTag: number;
  /** The payment itself (native value or ERC-20 transfer) to the fresh stealth address. */
  transferTx: StealthUnsignedTx;
  /** ERC-5564 announce, so the recipient can find the payment. Send after the transfer. */
  announceTx: StealthUnsignedTx;
  recipientMetaAddress: Hex;
}

/**
 * Stealth send through the Omega send contract (OmegaTransferFeeRouter.sendStealth): ONE transaction takes the Omega
 * fee (STEALTH_SEND), pays the rest to the fresh stealth address and announces it. In the Announcement event the
 * `caller` is the Omega contract, not your account; scanners match on the stealth address and view tag, so the
 * recipient still finds it. ERC-20: approve exactly `amount` to `router` first.
 */
export interface PreparedStealthSendViaOmega {
  stealthAddress: `0x${string}`;
  ephemeralPublicKey: Hex;
  viewTag: number;
  sendTx: StealthUnsignedTx;
  router: `0x${string}`;
  /** Rate the contract may charge at most (= the rate shown); fee and delivered amount at that rate. */
  maxFeeBps: number;
  fee: bigint;
  delivered: bigint;
  recipientMetaAddress: Hex;
}

export interface StealthPayments {
  /** Announcements that belong to this viewer (checked locally with the viewing key). */
  payments: Announcement[];
  scan: Omit<AnnouncementScan, 'announcements'> & { total: number; viewTagHits: number };
}

export function createStealthApi(rc: ReadClient) {
  const chainId = rc.chain.id;
  const deployment = stealthDeployment(chainId);
  const requireDeployment = () => {
    if (!deployment) throw new Error(`stealth address contracts are not verified on chain ${chainId}`);
    return deployment;
  };

  return {
    /** Where the singletons are and how they were verified; undefined = not available on this chain. */
    deployment,
    notes: STEALTH_PRIVACY_NOTES,

    /** The fixed EIP-712 message the wallet signs to create (or recover) the keys. Same keys on every chain. */
    keySetupTypedData: (account: `0x${string}`) => stealthKeysTypedData(account),
    /** Verifies the EOA signature, then derives the keys. The caller holds the secrets: wipe with wipeStealthKeys. */
    keysFromSignature: (account: `0x${string}`, signature: Hex): Promise<StealthKeys> => stealthKeysFromWalletSignature(account, signature),
    metaAddressUri: (metaAddress: Hex, label = 'robinhood') => formatStealthMetaAddressUri(metaAddress, label),
    parseMetaAddress: (input: string) => parseStealthMetaAddress(input).hex,

    /** Registered meta-address of an account (eth_call), or null. */
    lookupMetaAddress: (registrant: `0x${string}`) => {
      requireDeployment();
      return readStealthMetaAddress(rc, registrant);
    },

    /** registerKeys calldata. Publishing links the account to the meta-address publicly; it is optional. */
    buildRegisterTx(metaAddress: string): StealthUnsignedTx {
      const meta = parseStealthMetaAddress(metaAddress);
      return buildRegisterKeysTx(chainId, { stealthMetaAddress: meta.hex });
    },

    /**
     * Fresh stealth address for the recipient plus the two transactions to send. `asset` decides the transfer;
     * `announceAsset` (default false) also writes token and amount into the announcement metadata.
     */
    async prepareSend(to: { metaAddress: string } | { registrant: `0x${string}` }, asset: AnnouncedAsset & { kind: 'native' | 'erc20' }, opts: { announceAsset?: boolean } = {}): Promise<PreparedStealthSend> {
      requireDeployment();
      let metaInput: string;
      if ('registrant' in to) {
        const found = await readStealthMetaAddress(rc, to.registrant);
        if (!found) throw new Error(`${getAddress(to.registrant)} has no stealth meta-address in the registry`);
        metaInput = found;
      } else metaInput = to.metaAddress;
      const meta = parseStealthMetaAddress(metaInput);
      if (asset.amount <= 0n) throw new RangeError('amount must be positive');
      const g = generateStealthAddress(meta.hex);
      const transferTx: StealthUnsignedTx =
        asset.kind === 'native'
          ? { chainId, to: g.stealthAddress, data: '0x', value: asset.amount, description: `Send ${asset.amount} wei to a fresh stealth address` }
          : { chainId, to: getAddress(asset.token), data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [g.stealthAddress, asset.amount] }), value: 0n, description: `Send ${asset.amount} base units of ${getAddress(asset.token)} to a fresh stealth address` };
      const announceTx = buildAnnounceTx(chainId, { stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, metadata: buildAnnouncementMetadata(g.viewTag, opts.announceAsset ? asset : undefined) });
      return { stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, viewTag: g.viewTag, transferTx, announceTx, recipientMetaAddress: meta.hex };
    },

    /**
     * Same fresh stealth address as prepareSend, but one transaction through the Omega send contract, which takes
     * the Omega fee (live on Robinhood Chain 4663: OmegaTransferFeeRouter from the deployments file). Throws on a chain
     * without the contract; prepareSend works there and has no Omega fee.
     */
    async prepareSendViaOmega(to: { metaAddress: string } | { registrant: `0x${string}` }, asset: AnnouncedAsset & { kind: 'native' | 'erc20' }, fee: { maxFeeBps: number; nowMs?: number }, opts: { announceAsset?: boolean } = {}): Promise<PreparedStealthSendViaOmega> {
      requireDeployment();
      const router = feeWrapperDeployment(chainId).transferRouter;
      if (!router) throw new Error(`the Omega send contract is not deployed on chain ${chainId}`);
      let metaInput: string;
      if ('registrant' in to) {
        const found = await readStealthMetaAddress(rc, to.registrant);
        if (!found) throw new Error(`${getAddress(to.registrant)} has no stealth meta-address in the registry`);
        metaInput = found;
      } else metaInput = to.metaAddress;
      const meta = parseStealthMetaAddress(metaInput);
      if (asset.amount <= 0n) throw new RangeError('amount must be positive');
      const g = generateStealthAddress(meta.hex);
      const c = buildStealthSendViaOmega(chainId, router, { asset: asset.kind === 'native' ? null : asset.token, amount: asset.amount, stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, viewTag: g.viewTag, announceAsset: !!opts.announceAsset, maxFeeBps: fee.maxFeeBps, deadline: feeDeadline(fee.nowMs ?? Date.now()) });
      const w = wrapperFee(asset.amount, fee.maxFeeBps);
      return { stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, viewTag: g.viewTag, sendTx: { chainId, to: c.to, data: c.data, value: c.value, description: c.description }, router, maxFeeBps: fee.maxFeeBps, fee: w.fee, delivered: w.net, recipientMetaAddress: meta.hex };
    },

    /**
     * Reads announcements over a bounded range (public data) and keeps, locally, the ones this viewer can open.
     * Only the viewing key and spending PUBLIC key are needed.
     */
    async scan(viewer: StealthViewer, o: AnnouncementScanOptions): Promise<StealthPayments> {
      requireDeployment();
      const res = await scanAnnouncementLogs(rc, o);
      const mine = scanAnnouncements(res.announcements, viewer);
      const { announcements, ...meta } = res;
      return { payments: mine.matches, scan: { ...meta, total: announcements.length, viewTagHits: mine.viewTagHits } };
    },

    /** The private key of one stealth address, derived on demand. Sign with it, then wipe it. */
    stealthKeyFor: (payment: Pick<Announcement, 'stealthAddress' | 'ephemeralPubKey'>, keys: Pick<StealthKeys, 'spendingKey' | 'viewingKey'>): Uint8Array => computeStealthKey(payment, keys),
  };
}

export type StealthApi = ReturnType<typeof createStealthApi>;
