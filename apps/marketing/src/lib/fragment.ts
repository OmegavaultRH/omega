/**
 * Fragment → element id. A malformed escape (`#%E0%A4%A`) must not throw: an uncaught URIError in an effect unmounts
 * the whole page (MKT-01, redteam-apps-2026-12). Returns '' when the fragment cannot be decoded.
 * Kept apart from ./hash.ts so the entry bundle does not pull in keccak (only the simulated rooms need it).
 */
export function hashToId(hash: string): string {
  try {
    return decodeURIComponent(hash.replace(/^#/, ''));
  } catch {
    return '';
  }
}
