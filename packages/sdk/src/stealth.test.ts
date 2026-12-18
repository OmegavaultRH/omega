/** End-to-end stealth flow against a fake read client. Synthetic keys; no network; nothing is signed on chain. */
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, erc20Abi, pad, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ANNOUNCEMENT_TOPIC, buildStealthSendViaOmega, decodeFeeWrapperCall, ERC5564_ANNOUNCER_ABI, ERC5564_ANNOUNCER_ADDRESS, getChain, type ReadClient } from '@omega/chain';
import { generateStealthAddress, stealthKeysFromSecrets, wipe } from '@omega/crypto';
import { analyzeTransaction } from '@omega/security';
import { createStealthApi, STEALTH_PRIVACY_NOTES, viewerOf, wipeStealthKeys } from './index.ts';

const recipient = privateKeyToAccount(`0x${'42'.repeat(32)}`); // synthetic
const sender = '0x1111111111111111111111111111111111111111' as const;
const TOKEN = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;

function logFor(block: bigint, stealthAddress: string, eph: Hex, metadata: Hex) {
  return {
    address: ERC5564_ANNOUNCER_ADDRESS.toLowerCase(),
    topics: [ANNOUNCEMENT_TOPIC, pad('0x01', { size: 32 }), pad(stealthAddress.toLowerCase() as Hex, { size: 32 }), pad(sender, { size: 32 })],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [eph, metadata]),
    blockNumber: toHex(block),
    blockHash: pad(toHex(block), { size: 32 }),
    transactionHash: pad(toHex(block + 7n), { size: 32 }),
    logIndex: '0x0',
  };
}

function fakeRc(state: { registry: Record<string, Hex>; logs: ReturnType<typeof logFor>[] }): ReadClient {
  return {
    chain: getChain(4663)!,
    provider: 'fake',
    client: {
      getBlock: async () => ({ number: 1_000n }),
      getBlockNumber: async () => 1_100n,
      readContract: async ({ functionName, args }: any) => {
        if (functionName !== 'stealthMetaAddressOf') throw new Error('unexpected read');
        return state.registry[String(args[0]).toLowerCase()] ?? '0x';
      },
      request: async ({ params }: any) => state.logs.filter((l) => BigInt(l.blockNumber) >= BigInt(params[0].fromBlock) && BigInt(l.blockNumber) <= BigInt(params[0].toBlock)),
    },
  } as unknown as ReadClient;
}

describe('stealth SDK flow', () => {
  it('setup → register → send (by registry lookup) → scan → derive key on demand', async () => {
    const state = { registry: {} as Record<string, Hex>, logs: [] as ReturnType<typeof logFor>[] };
    const api = createStealthApi(fakeRc(state));
    expect(api.deployment?.announcer).toBe(ERC5564_ANNOUNCER_ADDRESS);

    // Recipient: wallet signs the fixed message; keys come back the same every time.
    const sig = await recipient.signTypedData(api.keySetupTypedData(recipient.address));
    const keys = await api.keysFromSignature(recipient.address, sig);
    const again = await api.keysFromSignature(recipient.address, await recipient.signTypedData(api.keySetupTypedData(recipient.address)));
    expect(again.stealthMetaAddress).toBe(keys.stealthMetaAddress);
    expect(api.metaAddressUri(keys.stealthMetaAddress)).toBe(`st:robinhood:${keys.stealthMetaAddress}`);
    const reg = api.buildRegisterTx(keys.stealthMetaAddress);
    expect(analyzeTransaction({ from: recipient.address, ...reg }, { chainId: 4663, now: Date.now() }).findings.some((f) => f.category === 'stealth_registration')).toBe(true);
    state.registry[recipient.address.toLowerCase()] = keys.stealthMetaAddress; // as if the registration were mined

    // Sender: ERC-20 payment found through the registry.
    const prep = await api.prepareSend({ registrant: recipient.address }, { kind: 'erc20', token: TOKEN, amount: 25n });
    expect(prep.recipientMetaAddress).toBe(keys.stealthMetaAddress);
    expect(decodeFunctionData({ abi: erc20Abi, data: prep.transferTx.data }).args).toEqual([prep.stealthAddress, 25n]);
    const ann = decodeFunctionData({ abi: ERC5564_ANNOUNCER_ABI, data: prep.announceTx.data }).args;
    expect(ann[3]).toBe(`0x${prep.viewTag.toString(16).padStart(2, '0')}`); // view tag only, by default
    const native = await api.prepareSend({ metaAddress: keys.stealthMetaAddress }, { kind: 'native', amount: 10n ** 15n }, { announceAsset: true });
    expect(native.transferTx).toMatchObject({ to: native.stealthAddress, value: 10n ** 15n, data: '0x' });
    expect(native.stealthAddress).not.toBe(prep.stealthAddress);

    // Chain: both announcements among others' traffic.
    const other = stealthKeysFromSecrets(new Uint8Array(32).fill(7), new Uint8Array(32).fill(9));
    for (let i = 0; i < 40; i++) {
      const g = generateStealthAddress(other.stealthMetaAddress);
      state.logs.push(logFor(BigInt(10 + i), g.stealthAddress, g.ephemeralPublicKey, `0x${g.viewTag.toString(16).padStart(2, '0')}`));
    }
    const nAnn = decodeFunctionData({ abi: ERC5564_ANNOUNCER_ABI, data: native.announceTx.data }).args;
    state.logs.push(logFor(500n, ann[1], ann[2], ann[3]), logFor(600n, nAnn[1], nAnn[2], nAnn[3]), logFor(2_000n, ann[1], ann[2], ann[3]) /* past finalized */);

    // Recipient: scan needs only the viewer (no spending key).
    const viewer = viewerOf(keys);
    const found = await api.scan(viewer, { fromBlock: 0n });
    expect(found.payments.map((p) => p.stealthAddress)).toEqual([prep.stealthAddress, native.stealthAddress]);
    expect(found.scan.total).toBe(42);
    expect(found.scan.complete).toBe(true);
    const sk = api.stealthKeyFor(found.payments[0]!, keys);
    expect(privateKeyToAccount(toHex(sk)).address).toBe(prep.stealthAddress);
    wipe(sk);
    wipeStealthKeys(keys);
    expect(keys.spendingKey.every((b) => b === 0)).toBe(true);
  });

  it('refuses unknown registrants, bad meta-addresses and foreign signatures', async () => {
    const api = createStealthApi(fakeRc({ registry: {}, logs: [] }));
    await expect(api.prepareSend({ registrant: sender }, { kind: 'native', amount: 1n })).rejects.toThrow(/no stealth meta-address/);
    await expect(api.prepareSend({ metaAddress: '0x1234' }, { kind: 'native', amount: 1n })).rejects.toThrow();
    const sig = await recipient.signTypedData(api.keySetupTypedData(recipient.address));
    await expect(api.keysFromSignature(sender, sig)).rejects.toThrow();
  });

  it('through Omega: one call to the live Omega send contract on 4663 (fee capped by maxFeeBps); the router call round-trips', async () => {
    const api = createStealthApi(fakeRc({ registry: {}, logs: [] }));
    const keys = stealthKeysFromSecrets(new Uint8Array(32).fill(3), new Uint8Array(32).fill(5));
    const LIVE_ROUTER = '0xF18d216AEF44a8694242787539A1e3BBFB1Ff30b'; // OmegaTransferFeeRouter, contracts/deployments/4663/omega.json
    const p = await api.prepareSendViaOmega({ metaAddress: keys.stealthMetaAddress }, { kind: 'native', amount: 10_000n }, { maxFeeBps: 10, nowMs: 1_000_000 });
    expect(p.router.toLowerCase()).toBe(LIVE_ROUTER.toLowerCase());
    expect(p.sendTx.to.toLowerCase()).toBe(LIVE_ROUTER.toLowerCase());
    expect(p.sendTx.value).toBe(10_000n);
    expect(p.fee).toBe(10n);
    expect(p.delivered).toBe(9_990n);
    expect(decodeFeeWrapperCall(p.sendTx.data)).toMatchObject({ fn: 'sendStealth', amount: 10_000n, maxFeeBps: 10 });
    expect(() => buildStealthSendViaOmega(1, undefined, { asset: null, amount: 1n, stealthAddress: p.stealthAddress, ephemeralPublicKey: p.ephemeralPublicKey, viewTag: p.viewTag, maxFeeBps: 10, deadline: 1n })).toThrow(/not deployed/);
    const ROUTER = '0x00000000000000000000000000000000000fee01' as const; // synthetic
    const g = generateStealthAddress(keys.stealthMetaAddress);
    const c = buildStealthSendViaOmega(4663, ROUTER, { asset: null, amount: 10_000n, stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, viewTag: g.viewTag, maxFeeBps: 10, deadline: 1_000n });
    const d = decodeFeeWrapperCall(c.data);
    expect(d).toMatchObject({ fn: 'sendStealth', amount: 10_000n, maxFeeBps: 10 });
    expect(c.value).toBe(10_000n);
  });

  it('privacy notes state the limits without overclaiming', () => {
    const text = JSON.stringify(STEALTH_PRIVACY_NOTES).toLowerCase();
    for (const banned of ['anonymous', 'untraceable', 'invisible', 'quantum-proof']) expect(text).not.toContain(banned);
    expect(text).toContain('viewing key');
    expect(text).toContain('amount');
  });
});
