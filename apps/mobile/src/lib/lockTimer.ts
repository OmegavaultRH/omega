/**
 * Session lock policy (docs/key-lifecycle.md §4): idle lock ≤ 5 min, absolute ≤ 30 min, lock on background after a
 * grace period (default 0 s = immediately). Users can choose SHORTER values, never longer. Pure; the screen layer
 * feeds it AppState transitions and touch activity.
 */
export const MAX_IDLE_MS = 5 * 60_000;
export const MAX_ABSOLUTE_MS = 30 * 60_000;
export const MAX_BACKGROUND_GRACE_MS = 60_000;

export interface LockPolicy {
  idleMs: number;
  absoluteMs: number;
  backgroundGraceMs: number;
}

export const DEFAULT_LOCK_POLICY: LockPolicy = { idleMs: MAX_IDLE_MS, absoluteMs: MAX_ABSOLUTE_MS, backgroundGraceMs: 0 };

export function clampPolicy(p: Partial<LockPolicy>): LockPolicy {
  const c = (v: number | undefined, d: number, max: number, min: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : d);
  return {
    idleMs: c(p.idleMs, DEFAULT_LOCK_POLICY.idleMs, MAX_IDLE_MS, 15_000),
    absoluteMs: c(p.absoluteMs, DEFAULT_LOCK_POLICY.absoluteMs, MAX_ABSOLUTE_MS, 60_000),
    backgroundGraceMs: c(p.backgroundGraceMs, DEFAULT_LOCK_POLICY.backgroundGraceMs, MAX_BACKGROUND_GRACE_MS, 0),
  };
}

export type LockReason = 'idle' | 'absolute' | 'background' | 'manual' | 'not_unlocked';

export class SessionLock {
  private unlockedAt: number | null = null;
  private lastActivity = 0;
  private backgroundedAt: number | null = null;
  private reason: LockReason = 'not_unlocked';
  policy: LockPolicy;
  constructor(policy: Partial<LockPolicy> = {}) {
    this.policy = clampPolicy(policy);
  }
  setPolicy(p: Partial<LockPolicy>) {
    this.policy = clampPolicy({ ...this.policy, ...p });
  }
  unlock(now: number) {
    this.unlockedAt = now;
    this.lastActivity = now;
    this.backgroundedAt = null;
  }
  lock(reason: LockReason = 'manual') {
    this.unlockedAt = null;
    this.backgroundedAt = null;
    this.reason = reason;
  }
  activity(now: number) {
    if (this.check(now)) this.lastActivity = now;
  }
  background(now: number) {
    if (this.unlockedAt === null) return;
    this.backgroundedAt = now;
    if (this.policy.backgroundGraceMs === 0) this.lock('background');
  }
  foreground(now: number) {
    if (this.backgroundedAt !== null && now - this.backgroundedAt >= this.policy.backgroundGraceMs) this.lock('background');
    this.backgroundedAt = null;
    this.check(now);
  }
  /** True if still unlocked at `now`; locks (and records why) otherwise. */
  check(now: number): boolean {
    if (this.unlockedAt === null) return false;
    if (now - this.unlockedAt >= this.policy.absoluteMs) {
      this.lock('absolute');
      return false;
    }
    if (now - this.lastActivity >= this.policy.idleMs) {
      this.lock('idle');
      return false;
    }
    return true;
  }
  get lockReason(): LockReason {
    return this.reason;
  }
  /** ms until the next automatic lock (for a countdown), or 0 when locked. */
  remaining(now: number): number {
    if (!this.check(now) || this.unlockedAt === null) return 0;
    return Math.max(0, Math.min(this.unlockedAt + this.policy.absoluteMs, this.lastActivity + this.policy.idleMs) - now);
  }
}
