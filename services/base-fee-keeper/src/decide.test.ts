import { describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';
import { checkQuote, feeBpsOf, gasOk, nextReadyAt, pickBatch, settlementIdFor, worthBridging, worthFlushing, type ForwarderQuote, type PendingReceipt } from './decide.ts';
import { KeeperEnv, NATIVE, policyFromEnv } from './config.ts';

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as Address;
const key = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const r = (n: number, asset: Address, amount: bigint, timestamp: number): PendingReceipt => ({ key: key(n), asset, amount, timestamp });
const NOW = 1_800_000_000;
const quote = (over: Partial<ForwarderQuote> = {}): ForwarderQuote => ({ outputAmount: 99_900_000n, exclusiveRelayer: '0x0000000000000000000000000000000000000000', quoteTimestamp: NOW - 60, fillDeadline: NOW + 2 * 3600, exclusivityDeadline: 0, ...over });

describe('pickBatch (refund window)', () => {
  const rs = [r(1, USDC, 10n, NOW - 7200), r(2, USDC, 20n, NOW - 3600 - 61), r(3, USDC, 40n, NOW - 3600 - 59), r(4, NATIVE, 5n, NOW - 9000)];

  it('takes only receipts older than the window plus margin, of the asked asset, oldest first', () => {
    const b = pickBatch(rs, USDC, NOW, 3600, 100, 60)!;
    expect(b.keys).toEqual([key(1), key(2)]);
    expect(b.total).toBe(30n);
    expect(b.notAfter).toBe(NOW - 3600 - 61);
    expect(b.notAfter).toBeLessThanOrEqual(NOW - 3600); // forwarder: notAfter <= block.timestamp - REFUND_WINDOW
  });

  it('returns null when nothing has cleared the window', () => {
    expect(pickBatch([r(3, USDC, 40n, NOW - 100)], USDC, NOW, 3600, 100)).toBeNull();
    expect(nextReadyAt([r(3, USDC, 40n, NOW - 100)], USDC, 3600, 60)).toBe(NOW - 100 + 3660);
  });

  it('caps the batch and never repeats a key', () => {
    const many = Array.from({ length: 10 }, (_, i) => r(i + 1, USDC, 1n, NOW - 9000 + i));
    const b = pickBatch([...many, many[0]!], USDC, NOW, 3600, 4)!;
    expect(b.keys).toHaveLength(4);
    expect(new Set(b.keys).size).toBe(4);
    expect(b.notAfter).toBe(NOW - 9000 + 3);
  });

  it('matches assets case-insensitively and ignores zero amounts', () => {
    const b = pickBatch([r(1, USDC.toLowerCase() as Address, 0n, NOW - 9000), r(2, USDC.toLowerCase() as Address, 7n, NOW - 9000)], USDC, NOW, 3600, 10)!;
    expect(b.keys).toEqual([key(2)]);
  });
});

describe('settlementIdFor (idempotency)', () => {
  it('is deterministic and independent of key order and case', () => {
    const a = settlementIdFor(USDC, [key(1), key(2)]);
    expect(settlementIdFor(USDC, [key(2), key(1)])).toBe(a);
    expect(settlementIdFor(USDC.toLowerCase() as Address, [key(1).toUpperCase().replace('0X', '0x') as Hex, key(2)])).toBe(a);
    expect(a).toBeGreaterThan(0n);
    expect(a < 2n ** 64n).toBe(true);
  });
  it('differs for another batch or asset', () => {
    const a = settlementIdFor(USDC, [key(1), key(2)]);
    expect(settlementIdFor(USDC, [key(1)])).not.toBe(a);
    expect(settlementIdFor(NATIVE, [key(1), key(2)])).not.toBe(a);
  });
});

describe('checkQuote (forwarder bounds + keeper ceiling)', () => {
  const amount = 100_000_000n; // 100 USDC
  it('accepts a normal quote and reports its fee', () => {
    expect(checkQuote(amount, quote(), NOW, 30)).toEqual({ ok: true, feeBps: 10 });
  });
  it('refuses output above the amount (OutputTooHigh)', () => {
    expect(checkQuote(amount, quote({ outputAmount: amount + 1n }), NOW, 30).ok).toBe(false);
  });
  it('enforces the forwarder 0.5% floor exactly (OutputTooLow)', () => {
    expect(checkQuote(amount, quote({ outputAmount: 99_500_000n }), NOW, 50)).toEqual({ ok: true, feeBps: 50 });
    const r1 = checkQuote(amount, quote({ outputAmount: 99_499_999n }), NOW, 50);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toMatch(/OutputTooLow/);
  });
  it('applies the keeper ceiling below the forwarder ceiling', () => {
    const c = checkQuote(amount, quote({ outputAmount: 99_600_000n }), NOW, 30);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.reason).toMatch(/40 bps is above the keeper ceiling 30/);
    expect(checkQuote(amount, quote({ outputAmount: 99_600_000n }), NOW, 50).ok).toBe(true);
  });
  it('refuses fill deadlines beyond 6 h or too close (BadDeadline)', () => {
    expect(checkQuote(amount, quote({ fillDeadline: NOW + 6 * 3600 + 1 }), NOW, 30).ok).toBe(false);
    expect(checkQuote(amount, quote({ fillDeadline: NOW + 6 * 3600 }), NOW, 30).ok).toBe(true);
    expect(checkQuote(amount, quote({ fillDeadline: NOW + 60 }), NOW, 30).ok).toBe(false);
    expect(checkQuote(amount, quote({ fillDeadline: NOW - 1 }), NOW, 30).ok).toBe(false);
  });
  it('refuses quotes from the future or older than 30 min minus headroom (StaleQuote)', () => {
    expect(checkQuote(amount, quote({ quoteTimestamp: NOW + 1 }), NOW, 30).ok).toBe(false);
    expect(checkQuote(amount, quote({ quoteTimestamp: NOW - 1500 }), NOW, 30).ok).toBe(true);
    expect(checkQuote(amount, quote({ quoteTimestamp: NOW - 1501 }), NOW, 30).ok).toBe(false);
    expect(checkQuote(amount, quote({ quoteTimestamp: NOW - 1801 }), NOW, 30).ok).toBe(false);
  });
  it('refuses a long exclusive relayer window', () => {
    expect(checkQuote(amount, quote({ exclusivityDeadline: 3 }), NOW, 30).ok).toBe(true);
    expect(checkQuote(amount, quote({ exclusivityDeadline: 601 }), NOW, 30).ok).toBe(false);
    expect(checkQuote(amount, quote({ exclusivityDeadline: NOW + 3600 }), NOW, 30).ok).toBe(false);
  });
  it('refuses zero amounts and zero output', () => {
    expect(checkQuote(0n, quote(), NOW, 30).ok).toBe(false);
    expect(checkQuote(amount, quote({ outputAmount: 0n }), NOW, 30).ok).toBe(false);
  });
  it('rounds fees up', () => {
    expect(feeBpsOf(10_000n, 9_999n)).toBe(1);
    expect(feeBpsOf(1_000_000n, 999_999n)).toBe(1);
    expect(feeBpsOf(1_000_000n, 1_000_000n)).toBe(0);
  });
});

describe('thresholds', () => {
  const p = policyFromEnv(KeeperEnv.parse({}));
  it('defaults: bridge >= 0.01 ETH / 25 USDC, flush >= 0.0005 ETH / 1 USDC, fee <= 30 bps', () => {
    expect(p.minBridge.ETH).toBe(10n ** 16n);
    expect(p.minBridge.WETH).toBe(10n ** 16n);
    expect(p.minBridge.USDC).toBe(25_000_000n);
    expect(p.minFlush.USDC).toBe(1_000_000n);
    expect(p.maxFeeBps).toBe(30);
  });
  it('waits below the minimum batch and bridges at it', () => {
    expect(worthBridging(24_999_999n, p.minBridge.USDC).action).toBe('wait');
    expect(worthBridging(25_000_000n, p.minBridge.USDC).action).toBe('bridge');
    expect(worthBridging(0n, 0n).action).toBe('wait');
  });
  it('flushes only non-zero balances at or above the flush minimum', () => {
    expect(worthFlushing(0n, 0n)).toBe(false);
    expect(worthFlushing(999_999n, p.minFlush.USDC)).toBe(false);
    expect(worthFlushing(1_000_000n, p.minFlush.USDC)).toBe(true);
  });
  it('refuses a keeper fee ceiling above the forwarder ceiling', () => {
    expect(() => KeeperEnv.parse({ KEEPER_MAX_FEE_BPS: '51' })).toThrow();
  });
  it('gas guard', () => {
    expect(gasOk(p.maxGasWei, p.maxGasWei)).toBe(true);
    expect(gasOk(p.maxGasWei + 1n, p.maxGasWei)).toBe(false);
  });
  it('never reads the private key into the parsed config', () => {
    const e = KeeperEnv.parse({});
    expect(Object.keys(e)).not.toContain('KEEPER_PRIVATE_KEY');
  });
});
