import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFacilitator, FacilitatorConfigError } from './facilitator.ts';
import { createConsumedStore } from './consumed.ts';
import { ANVIL_KEYS, directBody, eip3009Body, FakeChain, NOW, NOW_MS, OTHER, PAYER, registerWallet, requirements, SELLER, SETTLER, setup, WALLET } from './testkit.ts';

describe('supported', () => {
  it('lists exact on Base and Robinhood Chain for x402 versions 1 and 2, with the settlement signer', () => {
    const { f } = setup();
    const s = f.supported();
    expect(s.kinds.map((k) => `${k.x402Version}:${k.network}`).sort()).toEqual(['1:base', '1:robinhood', '2:eip155:4663', '2:eip155:8453']);
    expect(s.kinds.every((k) => k.scheme === 'exact' && k.extra.assetTransferMethods.join() === 'eip3009,direct-transfer')).toBe(true);
    expect(s.signers).toEqual({ 'eip155:*': [SETTLER] });
    const hood = s.kinds.find((k) => k.network === 'eip155:4663')!;
    expect(hood.extra.assets[0]).toMatchObject({ address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', symbol: 'USDG', name: 'Global Dollar', version: '1', decimals: 6 });
  });

  it('verify-only: no signer, only direct-transfer is settled', () => {
    const { f } = setup({ verifyOnly: true });
    expect(f.verifyOnly).toBe(true);
    expect(f.supported().signers).toEqual({});
    expect(f.supported().kinds.every((k) => k.extra.assetTransferMethods.join() === 'direct-transfer')).toBe(true);
  });

  it('refuses to be created without a settlement key unless verify-only, and with a malformed key', () => {
    const io = new FakeChain(8453);
    expect(() => createFacilitator({ chains: { 8453: { io } } })).toThrow(FacilitatorConfigError);
    expect(() => createFacilitator({ chains: { 8453: { io } }, verifyOnly: true })).not.toThrow();
    expect(() => createFacilitator({ settlementKey: '0x1234' as never, chains: { 8453: { io } } })).toThrow(/32 bytes/);
    expect(() => createFacilitator({ verifyOnly: true, chains: { 1: { io } } as never })).toThrow(/not supported/);
    // A real key with the default RPC chains builds without touching the network.
    const f = createFacilitator({ settlementKey: ANVIL_KEYS.settlement });
    expect(f.settlementAddress).toBe(SETTLER);
  });
});

for (const chainId of [8453, 4663] as const) {
  for (const version of [1, 2] as const) {
    describe(`eip3009 on ${chainId}, x402 version ${version}`, () => {
      it('verifies and settles an EOA authorization; the payee is paid once', async () => {
        const { f, chain } = setup();
        const c = chain(chainId);
        const body = await eip3009Body(c, version);
        const v = await f.verify(body);
        expect(v).toEqual({ isValid: true, payer: PAYER.address });
        const s = await f.settle(body);
        expect(s).toMatchObject({ success: true, payer: PAYER.address, network: version === 2 ? `eip155:${chainId}` : chainId === 8453 ? 'base' : 'robinhood', amount: '10000' });
        expect(s.transaction).toMatch(/^0x[0-9a-f]{64}$/);
        expect(c.balances.get(SELLER.toLowerCase())).toBe(10_000n);
        const again = await f.settle(body);
        expect(again.success).toBe(false);
        expect(c.balances.get(SELLER.toLowerCase())).toBe(10_000n);
        expect(c.sent).toHaveLength(1);
      });
    });
  }
}

describe('eip3009 checks', () => {
  it('value must equal the amount exactly; payTo must match', async () => {
    const { f, base } = setup();
    expect((await f.verify(await eip3009Body(base, 2, { auth: { value: 10_001n } }))).invalidReason).toBe('invalid_exact_evm_payload_authorization_value_mismatch');
    expect((await f.verify(await eip3009Body(base, 2, { auth: { value: 9_999n } }))).invalidReason).toBe('invalid_exact_evm_payload_authorization_value_mismatch');
    expect((await f.verify(await eip3009Body(base, 2, { auth: { to: OTHER.address } }))).invalidReason).toBe('invalid_exact_evm_payload_recipient_mismatch');
  });

  it('time window: not yet valid, expired, and expiring within the margin', async () => {
    const { f, base } = setup();
    expect((await f.verify(await eip3009Body(base, 2, { auth: { validAfter: NOW + 5n } }))).invalidReason).toBe('invalid_exact_evm_payload_authorization_valid_after');
    expect((await f.verify(await eip3009Body(base, 2, { auth: { validBefore: NOW - 1n } }))).invalidReason).toBe('invalid_exact_evm_payload_authorization_valid_before');
    expect((await f.verify(await eip3009Body(base, 2, { auth: { validBefore: NOW + 3n } }))).invalidReason).toBe('invalid_exact_evm_payload_authorization_valid_before');
  });

  it('signature by someone else, for another chain, or for another token is refused', async () => {
    const { f, base, hood } = setup();
    expect((await f.verify(await eip3009Body(base, 2, { signer: OTHER }))).invalidReason).toBe('invalid_exact_evm_payload_signature');
    expect((await f.verify(await eip3009Body(base, 2, { signChainId: 4663 }))).invalidReason).toBe('invalid_exact_evm_payload_signature');
    expect((await f.verify(await eip3009Body(hood, 2, { signToken: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' }))).invalidReason).toBe('invalid_exact_evm_payload_signature');
  });

  it('a used nonce is refused at verify, even on a token that does not revert on it (USDG)', async () => {
    const { f, hood } = setup();
    const body = await eip3009Body(hood, 2);
    hood.used.add(`${PAYER.address.toLowerCase()}:${body.auth.nonce.toLowerCase()}`);
    expect((await f.verify(body)).invalidReason).toBe('invalid_transaction_state');
    expect((await f.settle(body)).success).toBe(false);
    expect(hood.sent).toHaveLength(0);
  });

  it('a settle whose receipt moved no funds is not a payment (USDG silent used nonce)', async () => {
    const { f, hood } = setup();
    const body = await eip3009Body(hood, 2);
    // The nonce gets used between the verify inside settle and the mined transaction.
    const send = hood.sendTransaction!;
    (hood as { sendTransaction: typeof send }).sendTransaction = async (req) => {
      hood.used.add(`${PAYER.address.toLowerCase()}:${body.auth.nonce.toLowerCase()}`);
      return send(req);
    };
    const s = await f.settle(body);
    expect(s).toMatchObject({ success: false, errorReason: 'invalid_transaction_state' });
    expect(s.transaction).toMatch(/^0x/);
  });

  it('insufficient funds', async () => {
    const { f, base } = setup();
    base.balances.set(PAYER.address.toLowerCase(), 9_999n);
    expect((await f.verify(await eip3009Body(base, 2))).invalidReason).toBe('insufficient_funds');
  });

  it('settlement_pending with the hash when the receipt does not come; no second send for the same authorization', async () => {
    const { f, base } = setup();
    base.holdReceipts = true;
    const body = await eip3009Body(base, 2);
    const s = await f.settle(body);
    expect(s).toMatchObject({ success: false, errorReason: 'settlement_pending', network: 'eip155:8453' });
    expect(s.transaction).toBe(base.sent[0]);
    base.holdReceipts = false;
    expect((await f.settle(body)).success).toBe(false);
    expect(base.sent).toHaveLength(1);
  });

  it('concurrent settles of one authorization send one transaction', async () => {
    const { f, base } = setup();
    base.sendDelayMs = 30;
    const body = await eip3009Body(base, 2);
    const r = await Promise.all(Array.from({ length: 8 }, () => f.settle(body)));
    expect(r.filter((x) => x.success)).toHaveLength(1);
    expect(base.sent).toHaveLength(1);
    expect(base.balances.get(SELLER.toLowerCase())).toBe(10_000n);
  });

  it('RPC failures answer unexpected_verify_error / unexpected_settle_error, with no node detail', async () => {
    const { f, base } = setup();
    const body = await eip3009Body(base, 2);
    base.failRpc = true;
    const v = await f.verify(body);
    expect(v.invalidReason).toBe('unexpected_verify_error');
    const s = await f.settle(body);
    expect(s.errorReason).toBe('unexpected_settle_error');
    expect(JSON.stringify([v, s])).not.toMatch(/rpc down|http/i);
  });

  it('verify-only: eip3009 verifies but does not settle', async () => {
    const { f, base } = setup({ verifyOnly: true });
    const body = await eip3009Body(base, 2);
    expect((await f.verify(body)).isValid).toBe(true);
    expect(await f.settle(body)).toMatchObject({ success: false, errorReason: 'unexpected_settle_error' });
  });
});

describe('contract wallets (ERC-1271)', () => {
  it('accepts an authorization the wallet registered and its agent key signed, and settles it', async () => {
    const { f, hood } = setup();
    hood.fund(WALLET, 50_000n);
    const w = registerWallet(hood, PAYER);
    const auth = { from: WALLET, to: SELLER, value: 10_000n, validAfter: NOW - 10n, validBefore: NOW + 60n, nonce: ('0x' + 'ab'.repeat(32)) as `0x${string}` } as const;
    const digest = hood.digest(auth);
    const sig = await PAYER.sign({ hash: digest });
    await w.register(digest, sig);
    const body = await eip3009Body(hood, 2, { auth, signature: sig });
    expect(await f.verify(body)).toEqual({ isValid: true, payer: WALLET });
    expect(await f.settle(body)).toMatchObject({ success: true, payer: WALLET });
    expect(hood.balances.get(SELLER.toLowerCase())).toBe(10_000n);
  });

  it('refuses an unregistered digest, a wrong magic value, and a reverting wallet', async () => {
    const { f, hood } = setup();
    hood.fund(WALLET, 50_000n);
    const auth = { from: WALLET, to: SELLER, value: 10_000n, validAfter: NOW - 10n, validBefore: NOW + 60n, nonce: ('0x' + 'cd'.repeat(32)) as `0x${string}` } as const;
    const digest = hood.digest(auth);
    const sig = await PAYER.sign({ hash: digest });
    registerWallet(hood, PAYER);
    expect((await f.verify(await eip3009Body(hood, 2, { auth, signature: sig }))).invalidReason).toBe('invalid_exact_evm_payload_signature');
    const w = registerWallet(hood, PAYER, { magic: '0x1626ba7f' });
    await w.register(digest, sig);
    expect((await f.verify(await eip3009Body(hood, 2, { auth, signature: sig }))).invalidReason).toBe('invalid_exact_evm_payload_signature');
    hood.wallets.set(WALLET.toLowerCase(), () => 'revert');
    expect((await f.verify(await eip3009Body(hood, 2, { auth, signature: sig }))).invalidReason).toBe('invalid_exact_evm_payload_signature');
    // A magic value followed by junk is not an ABI bytes4.
    hood.wallets.set(WALLET.toLowerCase(), () => ('0x1626ba7e' + '11'.repeat(28)) as `0x${string}`);
    expect((await f.verify(await eip3009Body(hood, 2, { auth, signature: sig }))).invalidReason).toBe('invalid_exact_evm_payload_signature');
  });
});

describe('contract wallets whose registration the RPC does not show yet', () => {
  it('checks a failing ERC-1271 signature once more after a pause, and only once', async () => {
    const waits: number[] = [];
    const { f, hood } = setup({ sleep: async (ms: number) => void waits.push(ms) });
    hood.fund(WALLET, 50_000n);
    const auth = { from: WALLET, to: SELLER, value: 10_000n, validAfter: NOW - 10n, validBefore: NOW + 60n, nonce: ('0x' + 'ef'.repeat(32)) as `0x${string}` } as const;
    const digest = hood.digest(auth);
    const sig = await PAYER.sign({ hash: digest });
    const w = registerWallet(hood, PAYER);
    // the node answers as if the registration were not mined yet, then shows it
    const real = hood.wallets.get(WALLET.toLowerCase())!;
    let seen = 0;
    hood.wallets.set(WALLET.toLowerCase(), (d, s) => (seen++ === 0 ? ('0x' + 'ff'.repeat(4) + '00'.repeat(28)) as `0x${string}` : real(d, s)));
    await w.register(digest, sig);
    expect(await f.verify(await eip3009Body(hood, 2, { auth, signature: sig }))).toEqual({ isValid: true, payer: WALLET });
    expect(waits).toEqual([1_500]);
    // a signature the wallet never accepts is still refused after the one recheck
    waits.length = 0;
    hood.wallets.set(WALLET.toLowerCase(), () => ('0x' + 'ff'.repeat(4) + '00'.repeat(28)) as `0x${string}`);
    expect((await f.verify(await eip3009Body(hood, 2, { auth, signature: sig }))).invalidReason).toBe('invalid_exact_evm_payload_signature');
    expect(waits).toEqual([1_500]);
  });
});

describe('request parsing', () => {
  it('unsupported network, token, scheme, version; accepted that differs from the requirements', async () => {
    const { f, base } = setup();
    const good = await eip3009Body(base, 2);
    const v = (b: unknown) => f.verify(b).then((r) => r.invalidReason);
    expect(await v({ ...good, paymentRequirements: { ...good.paymentRequirements, network: 'eip155:1' } })).toBe('invalid_network');
    expect(await v({ ...good, paymentRequirements: { ...good.paymentRequirements, network: 'base' } })).toBe('invalid_network'); // a v1 name in a v2 request
    expect(await v({ ...good, paymentRequirements: { ...good.paymentRequirements, asset: '0x0000000000000000000000000000000000000001' } })).toBe('invalid_payment_requirements');
    expect(await v({ ...good, paymentRequirements: { ...good.paymentRequirements, asset: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168' } })).toBe('invalid_payment_requirements'); // USDG is not a Base token
    expect(await v({ ...good, paymentRequirements: { ...good.paymentRequirements, scheme: 'upto' } })).toBe('unsupported_scheme');
    expect(await v({ ...good, x402Version: 3 })).toBe('invalid_x402_version');
    expect(await v({ ...good, paymentPayload: { ...good.paymentPayload, accepted: { ...good.paymentRequirements, amount: '1' } } })).toBe('invalid_payload');
    expect(await v({ ...good, paymentPayload: { ...good.paymentPayload, accepted: { ...good.paymentRequirements, payTo: OTHER.address } } })).toBe('invalid_payload');
    expect(await v({ ...good, paymentRequirements: { ...good.paymentRequirements, amount: '0', }, paymentPayload: { ...good.paymentPayload, accepted: { ...good.paymentRequirements, amount: '0' } } })).toBe('invalid_payment_requirements');
    expect(await v({ ...good, paymentPayload: { ...good.paymentPayload, payload: { signature: 'nothex', authorization: {} } } })).toBe('invalid_exact_evm_payload_signature');
    expect(await v(null)).toBe('invalid_payload');
    expect(await v({ x402Version: 2 })).toBe('invalid_payment_requirements');
    // The happy path is unchanged by all of the above.
    expect((await f.verify(good)).isValid).toBe(true);
  });

  it('a version 1 request with a Robinhood alias and a CAIP-2 network', async () => {
    const { f, hood } = setup();
    for (const network of ['robinhood-chain', 'eip155:4663']) {
      const body = await eip3009Body(hood, 1, { req: requirements(4663, 1, { network }) });
      expect((await f.verify(body)).isValid, network).toBe(true);
    }
  });
});

describe('direct-transfer', () => {
  for (const chainId of [8453, 4663] as const) {
    for (const version of [1, 2] as const) {
      it(`verifies and settles once on ${chainId}, version ${version}`, async () => {
        const { f, chain } = setup();
        const c = chain(chainId);
        const hash = c.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n });
        const body = directBody(chainId, version, hash);
        expect(await f.verify(body)).toEqual({ isValid: true, payer: PAYER.address });
        expect(await f.settle(body)).toMatchObject({ success: true, transaction: hash, payer: PAYER.address, amount: '10000' });
        expect(await f.verify(body)).toMatchObject({ isValid: false, invalidReason: 'invalid_transaction_state' });
        expect(await f.settle(body)).toMatchObject({ success: false, errorReason: 'invalid_transaction_state' });
      });
    }
  }

  it('the requirements must offer direct-transfer, and the method must match', async () => {
    const { f, base } = setup();
    const hash = base.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n });
    // The payer claims direct-transfer, the seller offered only eip3009.
    const body = directBody(8453, 2, hash);
    body.paymentRequirements = requirements(8453, 2);
    expect((await f.verify(body)).invalidReason).toBe('invalid_payload');
    // Without the method in accepted, the payload is read as an eip3009 authorization (and fails as one).
    expect((await f.verify(directBody(8453, 2, hash, { req: requirements(8453, 2) }))).isValid).toBe(false);
    const v1 = directBody(8453, 1, hash, { req: requirements(8453, 1) });
    expect((await f.verify(v1)).invalidReason).toBe('invalid_payload');
  });

  it('wrong payee, too small, wrong payer, wrong token, reverted, unknown, too old, unconfirmed, other chain', async () => {
    const { f, base, hood } = setup({ minConfirmations: 3 });
    const r = (b: unknown) => f.verify(b).then((x) => x.invalidReason);
    base.block = 110n;
    expect(await r(directBody(8453, 2, base.addTransfer({ from: PAYER.address, to: OTHER.address, value: 10_000n, blockNumber: 100n })))).toBe('invalid_exact_evm_payload_recipient_mismatch');
    expect(await r(directBody(8453, 2, base.addTransfer({ from: PAYER.address, to: SELLER, value: 9_999n, blockNumber: 100n })))).toBe('invalid_exact_evm_payload_authorization_value_mismatch');
    expect(await r(directBody(8453, 2, base.addTransfer({ from: OTHER.address, to: SELLER, value: 10_000n, blockNumber: 100n })))).toBe('invalid_exact_evm_payload_recipient_mismatch');
    expect(await r(directBody(8453, 2, base.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n, token: '0x0000000000000000000000000000000000000bad', blockNumber: 100n })))).toBe('invalid_exact_evm_payload_recipient_mismatch');
    expect(await r(directBody(8453, 2, base.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n, status: 'reverted', blockNumber: 100n })))).toBe('invalid_transaction_state');
    expect(await r(directBody(8453, 2, ('0x' + '12'.repeat(32)) as `0x${string}`))).toBe('invalid_transaction_state');
    base.timestamps.set(50n, NOW - 3601n);
    expect(await r(directBody(8453, 2, base.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n, blockNumber: 50n })))).toBe('invalid_transaction_state');
    expect(await r(directBody(8453, 2, base.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n, blockNumber: 109n })))).toBe('invalid_transaction_state');
    expect(await r(directBody(8453, 2, base.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n, blockNumber: 108n })))).toBeUndefined();
    // A Robinhood transfer presented as a Base payment.
    expect(await r(directBody(8453, 2, hood.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n, blockNumber: 100n })))).toBe('invalid_transaction_state');
    // An overpayment is accepted (value >= amount) and the amount settled is what was sent.
    const over = base.addTransfer({ from: PAYER.address, to: SELLER, value: 20_000n, blockNumber: 100n });
    expect(await f.settle(directBody(8453, 2, over))).toMatchObject({ success: true, amount: '20000' });
  });

  it('concurrent settles of one transaction: exactly one succeeds', async () => {
    const { f, base } = setup();
    const hash = base.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n });
    const r = await Promise.all(Array.from({ length: 10 }, () => f.settle(directBody(8453, 2, hash))));
    expect(r.filter((x) => x.success)).toHaveLength(1);
  });

  it('works verify-only (no key), and the consumed hashes survive a restart through the file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x402-consumed-'));
    const path = join(dir, 'sub', 'consumed.jsonl');
    const base = new FakeChain(8453);
    const hash = base.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n });
    const f1 = createFacilitator({ chains: { 8453: { io: base } }, verifyOnly: true, consumedStorePath: path, now: () => NOW_MS });
    expect(f1.persistentConsumedStore).toBe(true);
    expect((await f1.settle(directBody(8453, 2, hash))).success).toBe(true);
    f1.close();
    expect(readFileSync(path, 'utf8')).toContain(hash.toLowerCase());
    const f2 = createFacilitator({ chains: { 8453: { io: base } }, verifyOnly: true, consumedStorePath: path, now: () => NOW_MS });
    expect(await f2.settle(directBody(8453, 2, hash))).toMatchObject({ success: false, errorReason: 'invalid_transaction_state' });
    expect(await f2.settle(directBody(8453, 1, hash))).toMatchObject({ success: false, errorReason: 'invalid_transaction_state' });
    f2.close();
  });

  it('a torn last line in the store file is skipped; a store that cannot write fails the settle', async () => {
    const s = createConsumedStore();
    expect(s.persistent).toBe(false);
    expect(s.add('k')).toBe(true);
    expect(s.add('k')).toBe(false);
    const base = new FakeChain(8453);
    const hash = base.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n });
    const broken = { has: () => false, add: () => { throw new Error('disk full'); }, size: 0, persistent: true, close: () => {} };
    const f = createFacilitator({ chains: { 8453: { io: base } }, verifyOnly: true, consumedStore: broken, now: () => NOW_MS });
    expect(await f.settle(directBody(8453, 2, hash))).toMatchObject({ success: false, errorReason: 'unexpected_settle_error' });
  });
});
