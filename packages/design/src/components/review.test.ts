import { describe, expect, it } from 'vitest';
import { reviewReadiness, formatCountdown, type ReviewValues } from './review.ts';

const full: ReviewValues = {
  origin: 'app.omega.local',
  account: '0x7a3f…91c2',
  chain: 'Robinhood Chain · 4663',
  recipient: 'Omega Vault Ω-01',
  amount: '0.5000 ETH',
  balanceChange: [{ label: 'Wallet', value: '−0.5000 ETH' }],
  permissions: [],
  feeProvider: 'None',
  feeNetwork: '0.000021 ETH',
  feeOmega: '0.0000 ETH',
  slippage: 'Not applicable',
  minReceived: 'Not applicable',
  expiresAt: 10_000,
  signingMethod: 'Wallet signature (EIP-1193)',
};

describe('reviewReadiness', () => {
  it('ready when complete and fresh', () => {
    expect(reviewReadiness(full, 1_000)).toMatchObject({ ready: true, missing: [], expired: false, secondsLeft: 9 });
  });
  it('any missing field blocks', () => {
    const r = reviewReadiness({ ...full, feeNetwork: undefined }, 1_000);
    expect(r.ready).toBe(false);
    expect(r.missing).toEqual(['feeNetwork']);
    expect(reviewReadiness({ ...full, recipient: '  ' }, 0).missing).toEqual(['recipient']);
  });
  it('expired quote blocks', () => {
    const r = reviewReadiness(full, 10_000);
    expect(r).toMatchObject({ ready: false, expired: true, secondsLeft: 0 });
  });
  it('missing expiry blocks', () => {
    expect(reviewReadiness({ ...full, expiresAt: undefined }, 0).missing).toContain('expiresAt');
  });
  it('material change blocks until reviewed again', () => {
    expect(reviewReadiness(full, 0, true).ready).toBe(false);
  });
  it('countdown format', () => {
    expect(formatCountdown(42)).toBe('0:42');
    expect(formatCountdown(125)).toBe('2:05');
  });
});
