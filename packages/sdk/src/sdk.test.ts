import { describe, expect, it } from 'vitest';
import { hexToBytes } from 'viem';
import { ROLE_DEVICE, createLocalVaultSigner, deviceKeyHash, mldsaKeygen, sealContainer, verifyVaultDigest } from '@omega/crypto';
import { ApiError, createOmegaSdk, createRevenueApiClient, detectNetwork, discoverCapabilities } from './index.ts';

describe('capabilities and network detection', () => {
  it('reports mainnet read-only, unknown chains unsupported', () => {
    const c = discoverCapabilities(4663);
    expect(c.supported && c.reads).toBe(true);
    expect(c.writes).toBe(false);
    expect(c.features.find((f) => f.id === 'hoodlock-read')?.availability).toBe('Live');
    expect(discoverCapabilities(1).supported).toBe(false);
    expect(detectNetwork(1)).toMatchObject({ supported: false, reason: 'unknown_chain' });
    expect(detectNetwork(4663, 'write')).toMatchObject({ supported: false, reason: 'read_only' });
    expect(detectNetwork(46630, 'write', true).supported).toBe(true);
    expect(() => createOmegaSdk({ chainId: 1 })).toThrow(/not in the Omega support matrix/);
  });
});

describe('transaction building', () => {
  const sdk = createOmegaSdk({ chainId: 46630 });
  it('revoke and canonical withdrawal produce real calldata, never sent', () => {
    const r = sdk.tx.buildRevoke('0x5fc5360d0400a0fd4f2af552add042d716f1d168', '0xcaf681a66d020601342297493863e78c959e5cb2');
    expect(r.data.slice(0, 10)).toBe('0x095ea7b3');
    const w = sdk.tx.buildCanonicalWithdrawal(1n, '0x000000000000000000000000000000000000dEaD');
    expect(w.to).toBe('0x0000000000000000000000000000000000000064');
    expect(sdk.wallet).toBeUndefined();
    expect(sdk.revenue.previewSplit(10_000n)).toEqual({ hoodlock: 4_000n, lockers: 5_000n, team: 1_000n, dust: 0n });
  });
  it('sendWithWallet refuses without wallet / on read-only chain', async () => {
    const main = createOmegaSdk({ chainId: 4663, wallet: { request: async () => null } });
    const tx = main.tx.buildRevoke('0x5fc5360d0400a0fd4f2af552add042d716f1d168', '0xcaf681a66d020601342297493863e78c959e5cb2');
    await expect(main.tx.sendWithWallet(tx, { epoch: 0, chainId: 4663, account: '0x0000000000000000000000000000000000000001' })).rejects.toThrow(/not allowed/);
    await expect(sdk.tx.sendWithWallet(tx, { epoch: 0, chainId: 46630, account: '0x0000000000000000000000000000000000000001' })).rejects.toThrow(/no wallet/);
  });
});

describe('vault integration (local signer only)', () => {
  it('builds canonical authorization and signs on-device after unlock', async () => {
    const seed = new Uint8Array(32).fill(5);
    const kp = mldsaKeygen(seed);
    const vault = '0x1000000000000000000000000000000000000001' as const;
    const container = sealContainer({ seed, passphrase: 'pw', role: ROLE_DEVICE, chainId: 46630, vault, kdf: { kind: 'scrypt', log2N: 10, r: 8, p: 1 }, allowWeakKdf: true });
    const signer = createLocalVaultSigner({ container, binding: { role: ROLE_DEVICE, chainId: 46630, vault, allowBelowPolicy: true }, publicKey: kp.publicKey, requestUnlock: async () => 'pw' });
    const sdk = createOmegaSdk({ chainId: 46630, vaultSigner: signer });
    const auth = sdk.vault.buildAuthorization({ chainId: 46630, vault: '0x1000000000000000000000000000000000000001' }, 'TRANSFER', { deviceKeyHash: deviceKeyHash(kp.publicKey), recipient: '0x000000000000000000000000000000000000bEEF', amount: 1n, nonce: 0n, expiry: 2_000_000_000n });
    expect(auth.action.actionType).toBe(1);
    expect(auth.summary).toContain('TRANSFER');
    const sig = await sdk.vault.sign(auth);
    expect(verifyVaultDigest(kp.publicKey, hexToBytes(auth.digest), sig)).toBe(true);
    expect(sdk.capabilities().vaultSigning).toBe(true);
    expect(() => sdk.vault.buildAuthorization({ chainId: 4663, vault }, 'TRANSFER', { deviceKeyHash: deviceKeyHash(kp.publicKey), recipient: vault, amount: 1n, nonce: 0n, expiry: 2_000_000_000n })).toThrow(/chain/);
    expect(() => sdk.vault.buildAuthorization({ chainId: 46630, vault }, 'TRANSFER', { deviceKeyHash: deviceKeyHash(kp.publicKey), recipient: vault, amount: 1n, nonce: 0n, expiry: 2_000_000_000n })).toThrow(/vault itself/);
    await expect(createOmegaSdk({ chainId: 46630 }).vault.sign(auth)).rejects.toThrow(/no local vault signer/);
  });
});

describe('revenue API client', () => {
  const summary = {
    apiVersion: '1',
    provenance: { source: 'onchain', chainId: 4663, fromBlock: '1', toBlock: '2', finalizedBlock: '2', generatedAt: '2026-12-14T00:00:00Z' },
    byAsset: [{ asset: { assetId: '4663:native', symbol: 'ETH', decimals: 18 }, realized: '10000', pending: '0', allocated: { hoodlock: '4000', lockers: '5000', team: '1000', dust: '0' }, byProduct: [{ product: 'swap', amount: '10000' }] }],
    fiat: null,
  };
  const fakeFetch = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    (async () => new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;
  it('not deployed by default', async () => {
    await expect(createRevenueApiClient().revenueSummary()).rejects.toMatchObject({ code: 'not_deployed' });
  });
  it('validates responses into bigint', async () => {
    const c = createRevenueApiClient({ baseUrl: 'https://api.example', fetch: fakeFetch(200, summary) });
    const s = await c.revenueSummary({ chainId: 4663 });
    expect(s.byAsset[0]!.allocated.lockers).toBe(5000n);
  });
  it('rejects invalid shapes and maps error schema + Retry-After', async () => {
    await expect(createRevenueApiClient({ baseUrl: 'https://api.example', fetch: fakeFetch(200, { ...summary, byAsset: [{ ...summary.byAsset[0], realized: '1.5' }] }) }).revenueSummary()).rejects.toMatchObject({ code: 'invalid_response' });
    const err = await createRevenueApiClient({ baseUrl: 'https://api.example', fetch: fakeFetch(429, { error: { code: 'rate_limited', message: 'slow down' } }, { 'retry-after': '30' }) }).meta().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect([err.status, err.code, err.retryAfterSeconds]).toEqual([429, 'rate_limited', 30]);
  });
});

describe('omegaContracts (live deployment)', () => {
  it('lists the live 4663 core addresses and leaves deferred parts out', async () => {
    const { omegaContracts } = await import('./sdk.ts');
    const c = omegaContracts(4663);
    expect(c.feeConfig).toBe('0x63380b032F05Cfe174beb0e70C843870C8F67aD2');
    expect(c.vaultFactory).toBe('0x7F9886a33174c28678Ada1AAc27CB648c80aa331');
    expect(c.transferFeeRouter).toBe('0xF18d216AEF44a8694242787539A1e3BBFB1Ff30b');
    expect(Object.keys(c)).toHaveLength(51); // agent wallet factory v1 + v2 + 1 rewards key (eligibility adapter) + 3 buyback keys (burn checker, $LOCK adapter, executor) + 19 core + swap router add-on (router, its fee sink = payments sink, its Pons venue) + 17 privacy add-on + second vault factory (factory, its verifier = core verifier) + Relay fee (wrapper, fee config, fee sink, Relay depository)
    expect(c.vaultFactoryV2).toBe('0x5ba37E1e0f05ccb07811c94ee0A69e72845aC152');
    expect(c.agentWalletFactory).toBe('0xB388A3E05E052eaa1341B77E15a5cE6c83981515');
    expect(c.agentWalletFactoryV2).toBe('0x396d40bFE294d2be2002d31DC8C7bC285E4480E6');
    expect(c.swapRouter).toBe("0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b");
    expect(c.buybackExecutor).toBe('0xAa22377DF1B3d715721e63a7213876aC79917af6');
    expect(c.burnVerifier).toBe('0x2289e5Ce0bDF0D4aACf1b0A577841ed8173aE401');
    expect(c.privacyPoolRegistry).toBe('0x45FEbFAE74530c2AC1bf13e59E1DD10dE5e22622');
    expect(omegaContracts(1)).toEqual({
      l1FeeConfig: '0x94A4c869f80da278305D91D6D46985E10A89CD82',
      l1AcrossFeeWrapper: '0x34205fC63e418e7a1C1E0561a3b048678e07bCBB',
      l1BridgeFeeWrapper: '0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB',
      l1FeeForwarder: '0xb1e0523d4Df8d48D58F9a3D6AA8D94ab9F135294',
    });
  });
});
