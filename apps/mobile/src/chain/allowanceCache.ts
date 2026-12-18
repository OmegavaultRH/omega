/** In-memory cache of the last allowance scan (shared by Security and Risk review). Not persisted. */
import type { AllowanceScan } from '@omega/security';
let last: AllowanceScan | null = null;
export const setLastScan = (s: AllowanceScan | null) => {
  last = s;
};
export const getLastScan = () => last;
