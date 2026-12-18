import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, hashDomain, keccak256, pad, toFunctionSelector, toHex, type Hex } from 'viem';
import { getChain } from './chains.ts';
import type { ReadClient } from './read.ts';
import {
  ANNOUNCEMENT_TOPIC,
  buildAnnounceTx,
  buildAnnouncementMetadata,
  buildRegisterKeysTx,
  decodeAnnouncementLog,
  ERC5564_ANNOUNCER_ABI,
  ERC5564_ANNOUNCER_ADDRESS,
  ERC6538_EIP712,
  ERC6538_REGISTRY_ABI,
  ERC6538_REGISTRY_ADDRESS,
  parseAnnouncementMetadata,
  scanAnnouncementLogs,
  STEALTH_DEPLOYMENTS,
  STEALTH_META_ADDRESS_SET_TOPIC,
} from './stealth.ts';

// Synthetic values only.
const STEALTH = '0x00000000000000000000000000000000000000a1' as const;
const EPH = `0x02${'11'.repeat(32)}` as Hex;
const META = `0x02${'22'.repeat(32)}03${'33'.repeat(32)}` as Hex;

describe('ERC-5564 / ERC-6538 constants', () => {
  it('selectors and topics match the deployed bytecode (read on 4663, 2026-12-14)', () => {
    expect(toFunctionSelector('announce(uint256,address,bytes,bytes)')).toBe('0x4d1f9583');
    expect(toFunctionSelector('registerKeys(uint256,bytes)')).toBe('0x042c7aa3');
    expect(toFunctionSelector('registerKeysOnBehalf(address,uint256,bytes,bytes)')).toBe('0x428d3d0b');
    expect(toFunctionSelector('stealthMetaAddressOf(address,uint256)')).toBe('0x7aa8b5ad');
    expect(ANNOUNCEMENT_TOPIC).toBe('0x5f0eab8057630ba7676c49b4f21a0231414e79474595be8e4c432fbf6bf0f4e7');
    expect(STEALTH_META_ADDRESS_SET_TOPIC).toBe('0x4e739a47dfa4fd3cfa92f8fe760cebe125565927e5c422cb28e7aa388a067af9');
  });
  it('the registry EIP-712 domain reproduces DOMAIN_SEPARATOR() and the entry type hash read from 4663', () => {
    const ds = hashDomain({ domain: { name: ERC6538_EIP712.name, version: ERC6538_EIP712.version, chainId: 4663n, verifyingContract: ERC6538_REGISTRY_ADDRESS }, types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }] } });
    expect(ds).toBe('0xb4b198312994e495647cd27bed0033671c4d015953b9c93de02425b3ab9f4cc7');
    expect(keccak256(toHex('Erc6538RegistryEntry(uint256 schemeId,bytes stealthMetaAddress,uint256 nonce)'))).toBe('0xad167d3025c204a322703b7e9c41f6179d0d174570f484391f50080b960d41d6');
  });
  it('both chains list the singletons in the support matrix', () => {
    for (const id of [4663, 46630]) {
      expect(getChain(id)!.contracts.erc5564Announcer!.address).toBe(ERC5564_ANNOUNCER_ADDRESS.toLowerCase());
      expect(getChain(id)!.contracts.erc6538Registry!.address).toBe(ERC6538_REGISTRY_ADDRESS.toLowerCase());
      expect(STEALTH_DEPLOYMENTS[id]).toBeDefined();
    }
    expect(STEALTH_DEPLOYMENTS[31337]).toBeUndefined();
  });
});

describe('metadata', () => {
  it('view tag only by default', () => {
    expect(buildAnnouncementMetadata(0xab)).toBe('0xab');
    expect(parseAnnouncementMetadata('0xab')).toEqual({ viewTag: 0xab });
  });
  it('native, ERC-20 and ERC-721 layouts (57 bytes)', () => {
    const n = buildAnnouncementMetadata(1, { kind: 'native', amount: 10n ** 18n });
    expect((n.length - 2) / 2).toBe(57);
    expect(n.slice(0, 12)).toBe('0x01eeeeeeee');
    expect(parseAnnouncementMetadata(n)).toEqual({ viewTag: 1, selector: '0xeeeeeeee', token: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE', value: 10n ** 18n });
    const t = buildAnnouncementMetadata(2, { kind: 'erc20', token: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', amount: 5n });
    expect(parseAnnouncementMetadata(t)).toMatchObject({ viewTag: 2, selector: '0xa9059cbb', value: 5n });
    const nft = buildAnnouncementMetadata(3, { kind: 'erc721', token: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', tokenId: 7n });
    expect(parseAnnouncementMetadata(nft)).toMatchObject({ selector: '0x23b872dd', value: 7n });
  });
  it('rejects out-of-range view tags and amounts', () => {
    expect(() => buildAnnouncementMetadata(256)).toThrow();
    expect(() => buildAnnouncementMetadata(-1)).toThrow();
    expect(() => buildAnnouncementMetadata(1, { kind: 'native', amount: -1n })).toThrow();
    expect(parseAnnouncementMetadata('0x')).toEqual({});
  });
});

describe('calldata builders', () => {
  it('announce targets the singleton and round-trips', () => {
    const tx = buildAnnounceTx(4663, { stealthAddress: STEALTH, ephemeralPublicKey: EPH, metadata: '0x7f' });
    expect(tx.to).toBe(ERC5564_ANNOUNCER_ADDRESS);
    expect(tx.value).toBe(0n);
    expect(tx.data.slice(0, 10)).toBe('0x4d1f9583');
    const d = decodeFunctionData({ abi: ERC5564_ANNOUNCER_ABI, data: tx.data });
    expect(d.args).toEqual([1n, '0x00000000000000000000000000000000000000A1', EPH, '0x7f']);
  });
  it('announce refuses a wrong-size key, empty metadata and an unverified chain', () => {
    expect(() => buildAnnounceTx(4663, { stealthAddress: STEALTH, ephemeralPublicKey: `0x04${'11'.repeat(64)}`, metadata: '0x01' })).toThrow(/33 bytes/);
    expect(() => buildAnnounceTx(4663, { stealthAddress: STEALTH, ephemeralPublicKey: EPH, metadata: '0x' })).toThrow(/view tag/);
    expect(() => buildAnnounceTx(31337, { stealthAddress: STEALTH, ephemeralPublicKey: EPH, metadata: '0x01' })).toThrow(/not verified/);
  });
  it('registerKeys targets the registry', () => {
    const tx = buildRegisterKeysTx(4663, { stealthMetaAddress: META });
    expect(tx.to).toBe(ERC6538_REGISTRY_ADDRESS);
    expect(decodeFunctionData({ abi: ERC6538_REGISTRY_ABI, data: tx.data }).args).toEqual([1n, META]);
    expect(() => buildRegisterKeysTx(4663, { stealthMetaAddress: '0x1234' })).toThrow();
  });
});

const topicOf = (a: string) => pad(a.toLowerCase() as Hex, { size: 32 });
function annLog(block: bigint, i: number, over: Partial<{ address: string; topics: Hex[]; data: Hex }> = {}) {
  return {
    address: over.address ?? ERC5564_ANNOUNCER_ADDRESS.toLowerCase(),
    topics: over.topics ?? [ANNOUNCEMENT_TOPIC, pad('0x01', { size: 32 }), topicOf(STEALTH), topicOf('0x00000000000000000000000000000000000000c0')],
    data: over.data ?? encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [EPH, '0x7f']),
    blockNumber: toHex(block),
    blockHash: pad(toHex(block), { size: 32 }),
    transactionHash: pad(toHex(1000n + block), { size: 32 }),
    logIndex: toHex(i),
  };
}

function fakeClient(opts: { finalized: bigint; maxSpan?: bigint; logs: ReturnType<typeof annLog>[]; failFrom?: bigint }) {
  const calls: { from: bigint; to: bigint; filter: any }[] = [];
  const rc = {
    chain: getChain(4663)!,
    provider: 'fake',
    client: {
      getBlock: async () => ({ number: opts.finalized }),
      getBlockNumber: async () => opts.finalized + 100n,
      request: async ({ params }: any) => {
        const f = params[0];
        const from = BigInt(f.fromBlock);
        const to = BigInt(f.toBlock);
        calls.push({ from, to, filter: f });
        if (opts.maxSpan && to - from + 1n > opts.maxSpan) throw new Error(`query spans ${to - from + 1n} blocks, but only ${opts.maxSpan} are allowed for this request`);
        if (opts.failFrom !== undefined && to >= opts.failFrom) throw new Error('upstream timeout');
        return opts.logs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to);
      },
    },
  } as unknown as ReadClient;
  return { rc, calls };
}

describe('scanAnnouncementLogs (bounded, read-only)', () => {
  it('pages to the finalized cutoff with the scheme filter, sorts and decodes', async () => {
    const logs = [annLog(250n, 1), annLog(10n, 0), annLog(250n, 0), annLog(5000n, 0)];
    const { rc, calls } = fakeClient({ finalized: 400n, logs });
    const r = await scanAnnouncementLogs(rc, { fromBlock: 0n, pageSize: 100n });
    expect(r.complete).toBe(true);
    expect(r.scannedTo).toBe(400n);
    expect(r.cutoffSource).toBe('finalized_tag');
    expect(r.announcements.map((a) => [a.blockNumber, a.logIndex])).toEqual([[10n, 0], [250n, 0], [250n, 1]]); // 5000 is past the cutoff
    expect(r.announcements[0]).toMatchObject({ schemeId: 1n, stealthAddress: '0x00000000000000000000000000000000000000A1', ephemeralPubKey: EPH, metadata: '0x7f' });
    expect(calls).toHaveLength(5);
    expect(calls[0]!.filter.address).toBe(ERC5564_ANNOUNCER_ADDRESS);
    expect(calls[0]!.filter.topics.slice(0, 2)).toEqual([ANNOUNCEMENT_TOPIC, pad('0x01', { size: 32 })]);
  });

  it('halves the page when the provider limits the span', async () => {
    const { rc, calls } = fakeClient({ finalized: 9_999n, maxSpan: 2_500n, logs: [annLog(9_000n, 0)] });
    const r = await scanAnnouncementLogs(rc, { fromBlock: 0n, pageSize: 10_000n });
    expect(r.complete).toBe(true);
    expect(r.announcements).toHaveLength(1);
    expect(calls.filter((c) => c.to - c.from + 1n > 2_500n).length).toBeGreaterThan(0);
  });

  it('stops at the first hard error and reports the covered range (no silent gap)', async () => {
    const { rc } = fakeClient({ finalized: 1_000n, logs: [annLog(50n, 0), annLog(700n, 0)], failFrom: 500n });
    const r = await scanAnnouncementLogs(rc, { fromBlock: 0n, pageSize: 200n });
    expect(r.complete).toBe(false);
    expect(r.scannedTo).toBe(399n);
    expect(r.announcements).toHaveLength(1);
    expect(r.errors[0]).toMatch(/upstream timeout/);
  });

  it('respects maxPages and toBlock', async () => {
    const { rc } = fakeClient({ finalized: 1_000n, logs: [] });
    const r = await scanAnnouncementLogs(rc, { fromBlock: 0n, toBlock: 900n, pageSize: 100n, maxPages: 3 });
    expect(r.scannedTo).toBe(299n);
    expect(r.cutoff).toBe(900n);
    expect(r.complete).toBe(false);
  });

  it('counts malformed or foreign logs instead of returning them', async () => {
    const logs = [annLog(1n, 0, { address: '0x00000000000000000000000000000000000000ff' }), annLog(2n, 0, { data: '0x1234' }), annLog(3n, 0, { topics: [ANNOUNCEMENT_TOPIC] }), annLog(4n, 0)];
    const { rc } = fakeClient({ finalized: 10n, logs });
    const r = await scanAnnouncementLogs(rc, { fromBlock: 0n });
    expect(r.announcements).toHaveLength(1);
    expect(r.malformed).toBe(3);
  });

  it('decodeAnnouncementLog ignores removed (reorged) logs', () => {
    expect(decodeAnnouncementLog({ ...annLog(1n, 0), removed: true } as never)).toBeNull();
  });
});
