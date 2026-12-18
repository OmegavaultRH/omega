import { useId } from 'react';

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

/**
 * Stable id with an optional caller override. React's `useId` output changed across versions (`:r0:` in 18,
 * `«r0»` / `_r_0_` in 19), so everything outside [A-Za-z0-9_-] is stripped: the result is always safe in
 * `url(#…)`, `href="#…"` and CSS selectors.
 */
export function useStableId(prefix: string, override?: string): string {
  const id = useId().replace(/[^A-Za-z0-9_-]/g, '');
  return override ?? `${prefix}-${id}`;
}

/** True when a key event comes from a text-entry context (shortcuts must not fire). */
export function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  const tag = t.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable;
}
