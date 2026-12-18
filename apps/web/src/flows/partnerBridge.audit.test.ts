/**
 * Security audit (2026-12-18) for the partner bridge routes (Across, Relay). Written as PoCs that passed while each
 * weakness was present; the fixed ones (M1, L1, L2) now assert the refusal and stay as regression tests.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { acrossQuoteFromResponse, bridgeAssetsTo, bridgeTokenPair, PARTNER_DESTINATIONS, relayQuoteFromResponse, type PartnerBridgeRequest } from '@omega/chain';
import { planAcross, planRelay } from './partnerBridge.ts';
import { bridgeRecipient } from './bridgeRecipient.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`../../../../packages/chain/src/fixtures/partner/${n}`, import.meta.url), 'utf8'));
const DEAD = '0x000000000000000000000000000000000000dEaD' as const;
const ATTACKER = '0x00000000000000000000000000000000000a77ac' as const;
const NOW_ACROSS = 1797277600_000;
const NOW_RELAY = 1797277760_000;
const ethReq: PartnerBridgeRequest = { originChainId: 4663, destinationChainId: 1, asset: 'ETH', amount: 100000000000000000n, depositor: DEAD, recipient: DEAD };

describe('AUDIT-M1 Relay: the binding minimum output is not fee-capped', () => {
  it('a Relay answer with minimumAmount = 1 wei passes the quote checks and every deposit check', () => {
    const raw = fx('relay-quote-eth-4663-1.json');
    raw.protocol.v2.orderData.output.payments[0].minimumAmount = '1';
    // Fixed: the binding minimum is capped (fee cap + 2% slippage).
    expect(() => relayQuoteFromResponse(ethReq, raw, NOW_RELAY)).toThrow(/pay less than/);
  });
});

describe('AUDIT-L1 Relay: unknown order fields are dropped, not refused', () => {
  it('destination calls in the order (orderData.output.calls) are silently accepted', () => {
    const raw = fx('relay-quote-eth-4663-1.json');
    raw.protocol.v2.orderData.output.calls = [{ to: ATTACKER, data: '0xdeadbeef', value: '0' }];
    expect(() => relayQuoteFromResponse(ethReq, raw, NOW_RELAY)).toThrow(/destination calls/);
  });

  it('refunds on another chain to the depositor address are accepted (a smart account may not exist there)', () => {
    const raw = fx('relay-quote-eth-4663-1.json');
    // Fixture already refunds on "ethereum" to the depositor; any chain slug is accepted.
    raw.protocol.v2.orderData.inputs[0].refunds[0].chainId = 'bsc';
    expect(() => relayQuoteFromResponse(ethReq, raw, NOW_RELAY)).toThrow(/third chain/);
  });
});

describe("AUDIT-I1 Relay: the review's API-attested order checks compare the request with itself", () => {
  it('planRelay builds relayOrder from q.request, so those three checks are always green', () => {
    const q = relayQuoteFromResponse(ethReq, fx('relay-quote-eth-4663-1.json'), NOW_RELAY);
    // Pretend the quote object was produced by a path that did not validate the order (e.g. a future refactor).
    const tampered = { ...q, request: { ...q.request } };
    const dep = planRelay(tampered, DEAD, undefined, NOW_RELAY).find((s) => s.id === 'partner_deposit')!;
    const attested = dep.checks.filter((c) => /attested/.test(c.label));
    expect(attested).toHaveLength(3);
    expect(attested.every((c) => c.ok)).toBe(true);
    // RelayQuote carries no order recipient at all, so there is nothing independent to compare against.
    expect('orderRecipient' in q).toBe(false);
  });
});

describe('AUDIT-L2 Across: exclusive relayer and exclusivity window come from the API unchecked', () => {
  it('an answer granting a stranger exclusivity until the fill deadline passes every deposit check', () => {
    const raw = fx('across-suggested-fees-weth-4663-1.json');
    raw.exclusiveRelayer = ATTACKER;
    raw.exclusivityDeadline = 4_294_967_295; // uint32 max: treated by the SpokePool as an absolute timestamp
    // Fixed: the quote is refused, and the deposit verifier carries its own exclusivity check.
    expect(() => acrossQuoteFromResponse(ethReq, raw, NOW_ACROSS)).toThrow(/exclusive window/);
    const ok = acrossQuoteFromResponse(ethReq, fx('across-suggested-fees-weth-4663-1.json'), NOW_ACROSS);
    const dep = planAcross(ok, DEAD, undefined, NOW_ACROSS).find((s) => s.id === 'partner_deposit')!;
    expect(dep.checks.some((c) => /exclusive relayer window/i.test(c.label) && c.ok)).toBe(true);
  });
});

describe('AUDIT-M2 partner routes default the recipient to the sender on every destination chain (fixed in BridgeRoutes: smart accounts must name a recipient; Relay left out for them)', () => {
  it('an empty recipient becomes the connected account with no smart-account check (Safe via WalletConnect)', () => {
    const SAFE = '0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe';
    expect(bridgeRecipient('', SAFE)).toEqual({ to: SAFE });
  });
});

describe('AUDIT-I2 new Across destinations vs live /available-routes (2026-12-18)', () => {
  it('pinned output tokens match the live API for every offered destination', () => {
    // From https://app.across.to/api/available-routes?originChainId=4663 fetched during the audit.
    const live: Record<number, { WETH?: string; USDC?: string }> = {
      1: { WETH: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
      10: { WETH: '0x4200000000000000000000000000000000000006', USDC: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85' },
      137: { WETH: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619', USDC: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359' },
      42161: { WETH: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' },
      43114: { USDC: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E' },
      324: { WETH: '0x5AEa5775959fBC2557Cc8789bC1bf90A239D9a91' },
      8453: { WETH: '0x4200000000000000000000000000000000000006', USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
      59144: { WETH: '0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f', USDC: '0x176211869cA2b568f2A7D4EE941E073a821EE1ff' },
      480: { WETH: '0x4200000000000000000000000000000000000006', USDC: '0x79A02482A880bCE3F13e09Da970dC34db4CD24d1' },
      57073: { WETH: '0x4200000000000000000000000000000000000006', USDC: '0x2D270e6886d130D724215A266106e6832161EAEd' },
      130: { WETH: '0x4200000000000000000000000000000000000006', USDC: '0x078D782b760474a361dDA0AF3839290b0EF57AD6' },
      56: { WETH: '0x2170Ed0880ac9A755fd29B2688956BD959F933F8' },
      999: { USDC: '0xb88339CB7199b77E23DB6E890353E22632Ba630f' },
      143: { USDC: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603' },
    };
    for (const { chainId } of PARTNER_DESTINATIONS) {
      const l = live[chainId]!;
      expect(l, `chain ${chainId} offered but has no live route`).toBeDefined();
      for (const asset of bridgeAssetsTo(chainId)) {
        const p = bridgeTokenPair({ originChainId: 4663, destinationChainId: chainId, asset });
        const want = p.outputSymbol === 'USDC' ? l.USDC : l.WETH;
        expect(p.outputToken.toLowerCase(), `${asset} → ${chainId}`).toBe(want!.toLowerCase());
      }
    }
  });

  it('asset filtering cannot be bypassed: an unoffered pair throws before any quote is built', () => {
    expect(() => bridgeTokenPair({ originChainId: 4663, destinationChainId: 43114, asset: 'ETH' })).toThrow();
    expect(() => bridgeTokenPair({ originChainId: 4663, destinationChainId: 56, asset: 'USDG' })).toThrow();
    expect(() => bridgeTokenPair({ originChainId: 4663, destinationChainId: 5042, asset: 'USDG' })).toThrow();
  });
});

describe('AUDIT-I3 Relay fails closed (with a misleading reason) for the 9 new destinations', () => {
  it('an otherwise valid Polygon order is refused because "polygon" is not in RELAY_CHAIN_SLUGS', () => {
    const r: PartnerBridgeRequest = { ...ethReq, destinationChainId: 137, asset: 'WETH' };
    const raw = fx('relay-quote-eth-4663-1.json');
    raw.protocol.v2.orderData.output.chainId = 'polygon';
    expect(() => relayQuoteFromResponse(r, raw, NOW_RELAY)).toThrow(/different destination chain/);
  });
});
