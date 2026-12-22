/**
 * ERC-5564 Announcer and ERC-6538 Registry: addresses, calldata builders, reads and a bounded Announcement scanner.
 *
 * Both are permissionless singletons deployed with the deterministic CREATE2 deployer at the same address on every
 * chain. Verified on Robinhood Chain mainnet (4663) and testnet (46630) on 2026-12-14 with read-only eth_getCode /
 * eth_call: the runtime code equals Ethereum mainnet's byte for byte, except the Registry's two chain-dependent
 * immutables (chain id and cached EIP-712 domain separator); DOMAIN_SEPARATOR() and the entry type hash answer as
 * expected. Evidence and method: docs/privacy/stealth-addresses.md §"Deployment status".
 *
 * Nothing here signs or sends. Builders return calldata for the user's own wallet; the Registry entry is public and
 * links the registering account to its stealth meta-address on purpose (that is what a registry is for).
 */
import { decodeEventLog, encodeFunctionData, getAddress, pad, parseAbi, toEventSelector, toHex, type Hex } from 'viem';
import { finalizedCutoff, type ReadClient } from './read.ts';

export const ERC5564_ANNOUNCER_ADDRESS = '0x55649E01B5Df198D18D95b5cc5051630cfD45564' as const;
export const ERC6538_REGISTRY_ADDRESS = '0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538' as const;
export const STEALTH_SCHEME_SECP256K1 = 1n;

export const ERC5564_ANNOUNCER_ABI = parseAbi([
  'event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)',
  'function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)',
]);

export const ERC6538_REGISTRY_ABI = parseAbi([
  'event StealthMetaAddressSet(address indexed registrant, uint256 indexed schemeId, bytes stealthMetaAddress)',
  'event NonceIncremented(address indexed registrant, uint256 newNonce)',
  'function registerKeys(uint256 schemeId, bytes stealthMetaAddress)',
  'function registerKeysOnBehalf(address registrant, uint256 schemeId, bytes signature, bytes stealthMetaAddress)',
  'function incrementNonce()',
  'function stealthMetaAddressOf(address registrant, uint256 schemeId) view returns (bytes)',
  'function nonceOf(address registrant) view returns (uint256)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function ERC6538REGISTRY_ENTRY_TYPE_HASH() view returns (bytes32)',
]);

export const ANNOUNCEMENT_TOPIC = toEventSelector('Announcement(uint256,address,address,bytes,bytes)');
export const STEALTH_META_ADDRESS_SET_TOPIC = toEventSelector('StealthMetaAddressSet(address,uint256,bytes)');

/** EIP-712 domain of the ERC-6538 registry (for `registerKeysOnBehalf` signatures). */
export const ERC6538_EIP712 = {
  name: 'ERC6538Registry',
  version: '1.0',
  types: { Erc6538RegistryEntry: [{ name: 'schemeId', type: 'uint256' }, { name: 'stealthMetaAddress', type: 'bytes' }, { name: 'nonce', type: 'uint256' }] },
  primaryType: 'Erc6538RegistryEntry',
} as const;

export interface StealthDeployment {
  announcer: `0x${string}`;
  registry: `0x${string}`;
  /**
   * Earliest block with an Announcement on this chain at verification time (full history scanned, single-address
   * eth_getLogs). Scanning from here covers every announcement ever made. Undefined = not measured.
   */
  firstAnnouncementBlock?: bigint;
  firstRegistryEventBlock?: bigint;
  verifiedOn: string;
  evidence: string;
}

/** Chains where both singletons were found (read-only). Absent chain = not verified; do not assume. */
export const STEALTH_DEPLOYMENTS: Readonly<Record<number, StealthDeployment>> = {
  4663: {
    announcer: ERC5564_ANNOUNCER_ADDRESS,
    registry: ERC6538_REGISTRY_ADDRESS,
    firstAnnouncementBlock: 16_159_684n,
    firstRegistryEventBlock: 13_507_146n,
    verifiedOn: '2026-12-14',
    evidence: 'eth_getCode at latest (block 138,103,490) equals Ethereum mainnet runtime code (Registry: except chain-id/domain-separator immutables); DOMAIN_SEPARATOR() = 0xb4b19831…4cc7; 171 Announcement and 65 Registry logs in full history',
  },
  8453: {
    announcer: ERC5564_ANNOUNCER_ADDRESS,
    registry: ERC6538_REGISTRY_ADDRESS,
    verifiedOn: '2026-12-22',
    evidence: 'eth_getCode at block 73,776,625: the Announcer equals Ethereum mainnet runtime code byte for byte; the Registry differs only in its chain-dependent immutables; DOMAIN_SEPARATOR() = 0x91aeb405…5adf',
  },
  42161: {
    announcer: ERC5564_ANNOUNCER_ADDRESS,
    registry: ERC6538_REGISTRY_ADDRESS,
    verifiedOn: '2026-12-22',
    evidence: 'eth_getCode at block 535,759,628: the Announcer equals Ethereum mainnet runtime code byte for byte; the Registry differs only in its chain-dependent immutables (chain id 0xa4b1, DOMAIN_SEPARATOR() = 0xd5dcf520…2d49)',
  },
  46630: {
    announcer: ERC5564_ANNOUNCER_ADDRESS,
    registry: ERC6538_REGISTRY_ADDRESS,
    verifiedOn: '2026-12-14',
    evidence: 'eth_getCode at latest equals Ethereum mainnet runtime code (Registry: except chain-dependent immutables)',
  },
};

export function stealthDeployment(chainId: number): StealthDeployment | undefined {
  return STEALTH_DEPLOYMENTS[chainId];
}

function requireDeployment(chainId: number): StealthDeployment {
  const d = stealthDeployment(chainId);
  if (!d) throw new Error(`ERC-5564/6538 singletons are not verified on chain ${chainId}`);
  return d;
}

const isHexBytes = (h: string, n?: number) => /^0x([0-9a-fA-F]{2})*$/.test(h) && (n === undefined || h.length === 2 + 2 * n);

export interface StealthTx {
  chainId: number;
  to: `0x${string}`;
  data: Hex;
  value: 0n;
  description: string;
}

// ---- Announcement metadata (ERC-5564 recommended layout) ----

export const NATIVE_TOKEN_SENTINEL = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as const;
const ERC20_TRANSFER_SELECTOR = '0xa9059cbb';
const TRANSFER_FROM_SELECTOR = '0x23b872dd';

export type AnnouncedAsset =
  | { kind: 'native'; amount: bigint }
  | { kind: 'erc20'; token: `0x${string}`; amount: bigint }
  | { kind: 'erc721'; token: `0x${string}`; tokenId: bigint };

/**
 * Byte 0 = view tag (required). With `asset`, bytes 1..56 follow the ERC's layout: 4-byte selector (0xeeeeeeee for the
 * native coin), 20-byte token, 32-byte amount or token id. Without `asset` only the view tag is published: the transfer
 * itself already shows token and amount on chain, so the extra bytes only save the recipient a lookup.
 */
export function buildAnnouncementMetadata(viewTag: number, asset?: AnnouncedAsset): Hex {
  if (!Number.isInteger(viewTag) || viewTag < 0 || viewTag > 255) throw new RangeError('view tag must be one byte');
  const tag = viewTag.toString(16).padStart(2, '0');
  if (!asset) return `0x${tag}`;
  const word = (v: bigint) => {
    if (v < 0n || v >= 1n << 256n) throw new RangeError('amount out of uint256 range');
    return v.toString(16).padStart(64, '0');
  };
  switch (asset.kind) {
    case 'native':
      return `0x${tag}eeeeeeee${NATIVE_TOKEN_SENTINEL.slice(2).toLowerCase()}${word(asset.amount)}`;
    case 'erc20':
      return `0x${tag}${ERC20_TRANSFER_SELECTOR.slice(2)}${getAddress(asset.token).slice(2).toLowerCase()}${word(asset.amount)}`;
    case 'erc721':
      return `0x${tag}${TRANSFER_FROM_SELECTOR.slice(2)}${getAddress(asset.token).slice(2).toLowerCase()}${word(asset.tokenId)}`;
  }
}

export interface ParsedAnnouncementMetadata {
  viewTag?: number;
  selector?: Hex;
  token?: `0x${string}`;
  /** Amount (native/ERC-20) or token id (ERC-721), as the SENDER claims. Check the actual transfer. */
  value?: bigint;
}

export function parseAnnouncementMetadata(metadata: Hex): ParsedAnnouncementMetadata {
  if (!isHexBytes(metadata) || metadata.length < 4) return {};
  const out: ParsedAnnouncementMetadata = { viewTag: parseInt(metadata.slice(2, 4), 16) };
  if (metadata.length >= 2 + 2 * 57) {
    out.selector = `0x${metadata.slice(4, 12).toLowerCase()}` as Hex;
    out.token = getAddress(`0x${metadata.slice(12, 52)}`);
    out.value = BigInt(`0x${metadata.slice(52, 116)}`);
  }
  return out;
}

// ---- Calldata builders ----

/** ERC5564Announcer.announce. Validates shapes only (curve checks live in @omega/crypto). */
export function buildAnnounceTx(chainId: number, p: { stealthAddress: `0x${string}`; ephemeralPublicKey: Hex; metadata: Hex; schemeId?: bigint }): StealthTx {
  const d = requireDeployment(chainId);
  const schemeId = p.schemeId ?? STEALTH_SCHEME_SECP256K1;
  if (schemeId === STEALTH_SCHEME_SECP256K1 && !isHexBytes(p.ephemeralPublicKey, 33)) throw new Error('scheme 1 ephemeral public key must be 33 bytes (compressed)');
  if (!isHexBytes(p.metadata) || p.metadata.length < 4) throw new Error('metadata must start with the one-byte view tag');
  const stealthAddress = getAddress(p.stealthAddress);
  return {
    chainId,
    to: d.announcer,
    value: 0n,
    data: encodeFunctionData({ abi: ERC5564_ANNOUNCER_ABI, functionName: 'announce', args: [schemeId, stealthAddress, p.ephemeralPublicKey, p.metadata] }),
    description: `Announce a stealth payment to ${stealthAddress} (public: lets the recipient find it)`,
  };
}

/** ERC6538Registry.registerKeys: publishes the caller's meta-address, publicly linked to the caller's account. */
export function buildRegisterKeysTx(chainId: number, p: { stealthMetaAddress: Hex; schemeId?: bigint }): StealthTx {
  const d = requireDeployment(chainId);
  const schemeId = p.schemeId ?? STEALTH_SCHEME_SECP256K1;
  if (schemeId === STEALTH_SCHEME_SECP256K1 && !isHexBytes(p.stealthMetaAddress, 66) && !isHexBytes(p.stealthMetaAddress, 33)) throw new Error('scheme 1 stealth meta-address must be 33 or 66 bytes');
  return {
    chainId,
    to: d.registry,
    value: 0n,
    data: encodeFunctionData({ abi: ERC6538_REGISTRY_ABI, functionName: 'registerKeys', args: [schemeId, p.stealthMetaAddress] }),
    description: 'Publish your stealth meta-address in the ERC-6538 registry (public, linked to this account)',
  };
}

// ---- Reads ----

/** Registered meta-address for (registrant, scheme), or null if none. eth_call only. */
export async function readStealthMetaAddress(rc: ReadClient, registrant: `0x${string}`, schemeId = STEALTH_SCHEME_SECP256K1, blockNumber?: bigint): Promise<Hex | null> {
  const d = requireDeployment(rc.chain.id);
  const r = (await rc.client.readContract({ address: d.registry, abi: ERC6538_REGISTRY_ABI, functionName: 'stealthMetaAddressOf', args: [getAddress(registrant), schemeId], ...(blockNumber !== undefined ? { blockNumber } : {}) })) as Hex;
  return r === '0x' ? null : r;
}

export async function readRegistryNonce(rc: ReadClient, registrant: `0x${string}`): Promise<bigint> {
  const d = requireDeployment(rc.chain.id);
  return (await rc.client.readContract({ address: d.registry, abi: ERC6538_REGISTRY_ABI, functionName: 'nonceOf', args: [getAddress(registrant)] })) as bigint;
}

// ---- Announcement scanner ----

export interface Announcement {
  schemeId: bigint;
  stealthAddress: `0x${string}`;
  /** Whoever called announce() (often the sender, or a contract acting for them). Public. */
  caller: `0x${string}`;
  ephemeralPubKey: Hex;
  metadata: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: number;
}

interface RawLog {
  address: string;
  topics: readonly Hex[];
  data: Hex;
  blockNumber: Hex | bigint | null;
  blockHash: Hex | null;
  transactionHash: Hex | null;
  logIndex: Hex | number | null;
  removed?: boolean;
}

/** Decodes one log; null for anything that is not a well-formed Announcement from `announcer`. */
export function decodeAnnouncementLog(l: RawLog, announcer: string = ERC5564_ANNOUNCER_ADDRESS): Announcement | null {
  if (l.removed || l.address.toLowerCase() !== announcer.toLowerCase() || l.topics[0] !== ANNOUNCEMENT_TOPIC || l.topics.length !== 4) return null;
  if (l.blockNumber == null || !l.blockHash || !l.transactionHash || l.logIndex == null) return null;
  try {
    const ev = decodeEventLog({ abi: ERC5564_ANNOUNCER_ABI, eventName: 'Announcement', topics: l.topics as [Hex, ...Hex[]], data: l.data, strict: true });
    const a = ev.args;
    return {
      schemeId: a.schemeId,
      stealthAddress: getAddress(a.stealthAddress),
      caller: getAddress(a.caller),
      ephemeralPubKey: a.ephemeralPubKey,
      metadata: a.metadata,
      blockNumber: BigInt(l.blockNumber),
      blockHash: l.blockHash,
      transactionHash: l.transactionHash,
      logIndex: Number(l.logIndex),
    };
  } catch {
    return null;
  }
}

export interface AnnouncementScanOptions {
  fromBlock: bigint;
  toBlock?: bigint;
  /** Blocks per eth_getLogs (default 1,000,000; the public RPC allowed 10,000,000 for one address on 2026-12-14). */
  pageSize?: bigint;
  maxPages?: number;
  /** Default false: stop at the finalized block, so a reorg cannot remove a payment already shown. */
  includeUnfinalized?: boolean;
  schemeId?: bigint;
  /** Only announcements whose stealthAddress is in this list (topic filter; for re-checking known addresses). */
  stealthAddresses?: readonly `0x${string}`[];
}

export interface AnnouncementScan {
  chainId: number;
  announcements: Announcement[];
  scannedFrom: bigint;
  /** Last block actually covered. Announcements after it are not included: say so in the UI. */
  scannedTo: bigint;
  cutoff: bigint;
  cutoffSource: 'finalized_tag' | 'depth_fallback' | 'explicit';
  complete: boolean;
  malformed: number;
  provider: string;
  observedAt: number;
  errors: string[];
}

/**
 * Bounded, read-only scan of Announcement logs. Pages over [fromBlock, cutoff], halves the page on provider range
 * errors, and stops at the first other error (reporting the covered range) instead of skipping a gap. The result
 * holds every announcement for the scheme: decide which are yours locally with the viewing key (@omega/crypto
 * scanAnnouncements). The RPC provider learns only that this client reads the public announcement list.
 */
export async function scanAnnouncementLogs(rc: ReadClient, opts: AnnouncementScanOptions): Promise<AnnouncementScan> {
  const d = requireDeployment(rc.chain.id);
  let pageSize = opts.pageSize ?? 1_000_000n;
  const maxPages = opts.maxPages ?? 200;
  if (pageSize < 1n) throw new RangeError('pageSize must be positive');
  let cutoff: bigint;
  let cutoffSource: AnnouncementScan['cutoffSource'];
  if (opts.includeUnfinalized) {
    cutoff = await rc.client.getBlockNumber();
    cutoffSource = 'explicit';
  } else {
    const f = await finalizedCutoff(rc);
    cutoff = f.block;
    cutoffSource = f.source;
  }
  if (opts.toBlock !== undefined && opts.toBlock < cutoff) cutoff = opts.toBlock;
  const schemeTopic = pad(toHex(opts.schemeId ?? STEALTH_SCHEME_SECP256K1), { size: 32 });
  const addrTopics = opts.stealthAddresses?.length ? opts.stealthAddresses.map((a) => pad(getAddress(a).toLowerCase() as Hex, { size: 32 })) : null;
  const announcements: Announcement[] = [];
  const errors: string[] = [];
  let malformed = 0;
  let from = opts.fromBlock;
  let scannedTo = opts.fromBlock - 1n;
  let pages = 0;
  let halvings = 0;
  while (from <= cutoff && pages < maxPages) {
    const to = from + pageSize - 1n < cutoff ? from + pageSize - 1n : cutoff;
    try {
      const page = (await rc.client.request({
        method: 'eth_getLogs',
        params: [{ address: d.announcer, fromBlock: toHex(from), toBlock: toHex(to), topics: [ANNOUNCEMENT_TOPIC, schemeTopic, addrTopics] }],
      } as never)) as RawLog[];
      for (const l of page) {
        const a = decodeAnnouncementLog(l, d.announcer);
        if (!a) malformed++;
        else if (a.blockNumber < from || a.blockNumber > to) malformed++; // provider returned out-of-range data
        else announcements.push(a);
      }
    } catch (e) {
      const msg = (e as Error).message;
      if (/only \d+ are allowed|block range|more than \d+ results|too many|limit exceeded|response size/i.test(msg) && pageSize > 1_000n && halvings < 10) {
        pageSize /= 2n;
        halvings++;
        continue;
      }
      errors.push(`logs ${from}-${to}: ${msg.slice(0, 200)}`);
      break;
    }
    scannedTo = to;
    pages++;
    from = to + 1n;
  }
  announcements.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
  return {
    chainId: rc.chain.id,
    announcements,
    scannedFrom: opts.fromBlock,
    scannedTo,
    cutoff,
    cutoffSource,
    complete: scannedTo >= cutoff && errors.length === 0,
    malformed,
    provider: rc.provider,
    observedAt: Date.now(),
    errors,
  };
}
