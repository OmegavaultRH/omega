/**
 * Host permission / content-script match pattern for exactly one granted site.
 * Chromium: `<origin>/*` (its match patterns accept a port). Firefox: match patterns have no port; a pattern with one
 * matches nothing, so the Firefox build uses `<scheme>://<host>/*` (every port of that host). The worker still checks
 * the exact origin, port included, against the grant list on every message (sender.ts classifyContent).
 */
const PORTLESS = typeof __OMEGA_BROWSER__ !== 'undefined' && __OMEGA_BROWSER__ === 'firefox';

export function matchPattern(origin: string, portless: boolean = PORTLESS): string {
  if (!portless) return `${origin}/*`;
  const u = new URL(origin);
  return `${u.protocol}//${u.hostname}/*`;
}
