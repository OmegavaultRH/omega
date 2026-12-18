/**
 * Red-team regression tests for the relay.
 */
import { describe, expect, it } from 'vitest';
import { TokenBuckets, perMinute, rateKey } from './ratelimit.ts';
import { SNARK_SCALAR_FIELD } from './context.ts';

describe('RT-01: context modulus', () => {
  it('uses the BN254 scalar field r (same r as the on-chain verifier)', () => {
    expect(SNARK_SCALAR_FIELD).toBe(21888242871839275222246405745257275088548364400416034343698204186575808495617n);
  });
});

describe('RT-14: rate-limit bucket overflow', () => {
  it('spraying new keys does not reset an already drained bucket', () => {
    let t = 1_000_000;
    const b = new TokenBuckets(2, 2 / 60_000, () => t, 100);
    expect(b.take('victim-or-attacker')).toBe(0);
    expect(b.take('victim-or-attacker')).toBe(0);
    expect(b.take('victim-or-attacker')).toBeGreaterThan(0); // drained
    for (let i = 0; i < 1_000; i++) b.take(`spray-${i}`); // fill past maxKeys
    expect(b.take('victim-or-attacker')).toBeGreaterThan(0); // still drained: no global reset
  });

  it('memory stays bounded under key spraying', () => {
    let t = 0;
    const b = perMinute(60, () => t);
    for (let i = 0; i < 25_000; i++) b.take(`k${i}`);
    expect(b.size).toBeLessThanOrEqual(10_000);
    t += 120_000; // everyone refilled: pruning frees space for new clients
    expect(b.take('late-client')).toBe(0);
  });

  it('IPv6 clients are keyed by /64 so rotating interface ids does not mint fresh buckets', () => {
    expect(rateKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(rateKey('2001:db8:1:2::1'));
    expect(rateKey('2001:db8:1:2::1')).not.toBe(rateKey('2001:db8:1:3::1'));
    expect(rateKey('::ffff:192.0.2.7')).toBe(rateKey('192.0.2.7'));
    expect(rateKey('192.0.2.7')).not.toBe(rateKey('192.0.2.8'));
    expect(rateKey('::1')).toBe(rateKey('0:0:0:0:0:0:0:1'));
  });
});
