/**
 * Seller middleware (@omega/x402-seller) → this facilitator over HTTP → in-memory chains: the whole x402 round trip
 * for a signed authorization on both chains, a contract wallet, a direct transfer (version 1 header, as the Omega MCP
 * client sends it) and a replay.
 */
import { describe, expect, it } from 'vitest';
import { acceptOmegaStablecoins, b64decodeJson, b64encodeJson, paywallFetch, type PaymentRequirements } from '@omega/x402-seller';
import { NETWORKS } from './chains.ts';
import { eip3009Body, NOW, PAYER, registerWallet, SELLER, serve, setup, WALLET } from './testkit.ts';

const api = async (o: { token?: string } = {}) => {
  const s = setup();
  const fac = await serve({ facilitator: s.f, ...(o.token ? { authToken: o.token } : {}) });
  const accepts = acceptOmegaStablecoins({ payTo: SELLER, price: '0.01' });
  let served = 0;
  const handler = paywallFetch({ accepts, facilitatorUrl: fac.url, ...(o.token ? { facilitatorToken: o.token } : {}), description: 'quote' }, () => {
    served++;
    return Response.json({ quote: 'paid-content-xyz' });
  });
  return { ...s, accepts, handler, served: () => served };
};

const headerFor = async (s: ReturnType<typeof setup>, r: PaymentRequirements, o: Parameters<typeof eip3009Body>[2] = {}) => {
  const chain = s.chain(r.network === 'eip155:8453' ? 8453 : 4663);
  const b = await eip3009Body(chain, 2, { req: r as unknown as Record<string, unknown>, ...o });
  return b64encodeJson(b.paymentPayload);
};

describe('seller middleware with the facilitator', () => {
  for (const network of ['eip155:8453', 'eip155:4663']) {
    it(`402, then a signed ${network} payment is verified, served and settled`, async () => {
      const t = await api({ token: 'seller-token-0123456789abcdef' });
      const first = await t.handler(new Request('https://api.example.com/quote'));
      expect(first.status).toBe(402);
      const offered = (b64decodeJson(first.headers.get('payment-required')!) as { accepts: PaymentRequirements[] }).accepts;
      const option = offered.find((a) => a.network === network && !a.extra.assetTransferMethod)!;
      const r = await t.handler(new Request('https://api.example.com/quote', { headers: { 'payment-signature': await headerFor(t, option) } }));
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ quote: 'paid-content-xyz' });
      expect(b64decodeJson(r.headers.get('payment-response')!)).toMatchObject({ success: true, network, payer: PAYER.address, amount: '10000' });
      const chain = t.chain(network === 'eip155:8453' ? 8453 : 4663);
      expect(chain.balances.get(SELLER.toLowerCase())).toBe(10_000n);
    });
  }

  it('a contract wallet (ERC-1271) pays USDG on Robinhood Chain', async () => {
    const t = await api();
    t.hood.fund(WALLET, 100_000n);
    const w = registerWallet(t.hood, PAYER);
    const option = t.accepts.find((a) => a.network === 'eip155:4663' && !a.extra.assetTransferMethod)!;
    const auth = { from: WALLET, to: SELLER, value: 10_000n, validAfter: NOW - 5n, validBefore: NOW + 100n, nonce: ('0x' + '5e'.repeat(32)) as `0x${string}` };
    const digest = t.hood.digest(auth);
    const sig = await PAYER.sign({ hash: digest });
    await w.register(digest, sig);
    const r = await t.handler(new Request('https://api.example.com/quote', { headers: { 'payment-signature': await headerFor(t, option, { auth, signature: sig }) } }));
    expect(r.status).toBe(200);
    expect(b64decodeJson(r.headers.get('payment-response')!)).toMatchObject({ success: true, payer: WALLET });
  });

  it('a direct transfer proven by its hash (version 1 X-PAYMENT) pays once; the replay gets 402', async () => {
    const t = await api();
    const hash = t.base.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n });
    const header = b64encodeJson({ x402Version: 1, scheme: 'exact', network: 'base', payload: { transaction: hash, from: PAYER.address, to: SELLER, value: '10000', asset: NETWORKS[8453].token.address, assetTransferMethod: 'direct-transfer' } });
    const r = await t.handler(new Request('https://api.example.com/quote', { headers: { 'x-payment': header } }));
    expect(r.status).toBe(200);
    expect(b64decodeJson(r.headers.get('x-payment-response')!)).toMatchObject({ success: true, transaction: hash, network: 'base' });
    const again = await t.handler(new Request('https://api.example.com/quote', { headers: { 'x-payment': header } }));
    expect(again.status).toBe(402);
    expect(await again.text()).not.toContain('paid-content-xyz');
  });

  it('two concurrent requests with one direct transfer: one body delivered', async () => {
    const t = await api();
    const hash = t.hood.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n });
    const option = t.accepts.find((a) => a.network === 'eip155:4663' && a.extra.assetTransferMethod === 'direct-transfer')!;
    const header = b64encodeJson({ x402Version: 2, accepted: option, payload: { transaction: hash, from: PAYER.address } });
    const rs = await Promise.all([0, 1, 2].map(() => t.handler(new Request('https://api.example.com/quote', { headers: { 'payment-signature': header } }))));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 402, 402]);
  });
});
