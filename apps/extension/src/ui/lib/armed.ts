/**
 * Arming delay for buttons that sign or approve (red team RT3-EXT-03). An approval window can be opened by a website at
 * any moment and Chrome focuses it, so a click (or the second half of a double-click) meant for the page could land on
 * "Approve". The button therefore stays disabled until the request has been on screen, in a focused and visible
 * window, for APPROVE_ARM_MS; losing focus or being hidden starts the wait again (like the browser's own dialog delay).
 */
import { useEffect, useState } from 'react';

export const APPROVE_ARM_MS = 800;

export interface ArmInput {
  /** When the current content was first shown in a focused, visible window (null: not yet). */
  shownAt: number | null;
  focused: boolean;
  hidden: boolean;
}

/** Pure rule: armed only when focused, visible and shown for at least APPROVE_ARM_MS. */
export function armState(s: ArmInput, now: number): { armed: boolean; waitMs: number } {
  if (s.shownAt === null || !s.focused || s.hidden) return { armed: false, waitMs: APPROVE_ARM_MS };
  if (now < s.shownAt) return { armed: false, waitMs: APPROVE_ARM_MS }; // clock moved back: start over
  const waited = now - s.shownAt;
  return waited >= APPROVE_ARM_MS ? { armed: true, waitMs: 0 } : { armed: false, waitMs: APPROVE_ARM_MS - waited };
}

/**
 * True once the content identified by `key` has been shown for APPROVE_ARM_MS in a focused, visible window. `ready`
 * false (still loading) keeps it disarmed. A new key, a blur or a hide disarms and restarts the wait.
 */
export function useArmed(key: string, ready = true): boolean {
  const [armed, setArmed] = useState(false);
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    const restart = () => setEpoch((n) => n + 1);
    window.addEventListener('blur', restart);
    window.addEventListener('focus', restart);
    document.addEventListener('visibilitychange', restart);
    return () => {
      window.removeEventListener('blur', restart);
      window.removeEventListener('focus', restart);
      document.removeEventListener('visibilitychange', restart);
    };
  }, []);
  useEffect(() => {
    setArmed(false);
    if (!ready) return;
    const shownAt = Date.now();
    let timer = 0;
    const check = () => {
      const st = armState({ shownAt, focused: document.hasFocus(), hidden: document.visibilityState === 'hidden' }, Date.now());
      if (st.armed) setArmed(true);
      else if (document.hasFocus() && document.visibilityState !== 'hidden') timer = window.setTimeout(check, st.waitMs);
    };
    timer = window.setTimeout(check, APPROVE_ARM_MS);
    return () => window.clearTimeout(timer);
  }, [key, ready, epoch]);
  return armed;
}
