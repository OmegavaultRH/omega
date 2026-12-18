import { describe, expect, it } from 'vitest';
import { clampPolicy, SessionLock, MAX_IDLE_MS, MAX_ABSOLUTE_MS } from '../src/lib/lockTimer';

describe('session lock', () => {
  it('policies can be shorter, never longer', () => {
    expect(clampPolicy({ idleMs: 60 * 60_000, absoluteMs: 24 * 3600_000 })).toMatchObject({ idleMs: MAX_IDLE_MS, absoluteMs: MAX_ABSOLUTE_MS });
    expect(clampPolicy({ idleMs: 60_000 }).idleMs).toBe(60_000);
    expect(clampPolicy({ idleMs: 1 }).idleMs).toBe(15_000);
  });
  it('locks after idle timeout; activity extends', () => {
    const s = new SessionLock({ idleMs: 60_000 });
    s.unlock(0);
    s.activity(50_000);
    expect(s.check(100_000)).toBe(true);
    expect(s.check(110_000)).toBe(false);
    expect(s.lockReason).toBe('idle');
  });
  it('absolute timeout wins over activity', () => {
    const s = new SessionLock();
    s.unlock(0);
    for (let t = 0; t < MAX_ABSOLUTE_MS; t += 60_000) s.activity(t);
    expect(s.check(MAX_ABSOLUTE_MS)).toBe(false);
    expect(s.lockReason).toBe('absolute');
  });
  it('locks immediately on background by default', () => {
    const s = new SessionLock();
    s.unlock(0);
    s.background(1_000);
    expect(s.check(1_001)).toBe(false);
    expect(s.lockReason).toBe('background');
  });
  it('grace period: short trip stays unlocked, long trip locks', () => {
    const s = new SessionLock({ backgroundGraceMs: 30_000 });
    s.unlock(0);
    s.background(1_000);
    s.foreground(10_000);
    expect(s.check(10_001)).toBe(true);
    s.background(20_000);
    s.foreground(60_000);
    expect(s.check(60_001)).toBe(false);
  });
  it('activity cannot revive a locked session; remaining() counts down', () => {
    const s = new SessionLock({ idleMs: 60_000 });
    s.unlock(0);
    expect(s.remaining(10_000)).toBe(50_000);
    s.lock();
    s.activity(10_001);
    expect(s.check(10_002)).toBe(false);
    expect(s.remaining(10_002)).toBe(0);
  });
});
