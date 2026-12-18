/**
 * Average-price check (red team round 4) for the extension's swap screen and review: the pool price versus its
 * 30-minute average, computed by @omega/chain (twap.ts). Same rule as the web app: a move against the user needs an
 * explicit "continue anyway"; an unreadable average is shown as such, never as fine.
 */
import { twapRowText, twapWarningText, type TwapCheck } from '@omega/chain';

/** Fields added to a job's display record, so the review sheet shows them (strings only: jobs store plain text). */
export function twapDisplay(t: TwapCheck | undefined): { priceCheck?: string; priceWarning?: string } {
  if (!t) return {};
  const w = twapWarningText(t);
  return { priceCheck: twapRowText(t), ...(w && w.tone === 'warn' ? { priceWarning: `${w.title}. ${w.body}` } : {}) };
}

export function twapAllows(t: TwapCheck | undefined, acknowledged: boolean): { allowed: boolean; reason: string | null } {
  if (!t || !t.needsConfirm || acknowledged) return { allowed: true, reason: null };
  return { allowed: false, reason: 'The price just moved against you. Read the warning and tick “Continue anyway”, or wait and get a new price.' };
}
