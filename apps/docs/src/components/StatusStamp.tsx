import type { Status } from '../data.ts';

/**
 * Feature-state stamp for the three availability words (Live, Launching soon, Coming soon). Uses .om-stamp printing
 * with a docs modifier that carries a distinct shape (see styles/docs.css): Live = solid ink cell, Launching soon =
 * double-rule cell, Coming soon = dashed frame. Colour is never the only signal; the printed word is always present.
 */
export function StatusStamp({ status, size = 'md' }: { status: Status; size?: 'sm' | 'md' }) {
  const mod = status === 'Live' ? 'live' : status === 'Launching soon' ? 'launching' : 'coming';
  return <span className={`om-stamp om-stamp--${size} docs-stamp docs-stamp--${mod}`}>{status}</span>;
}

export const STATUS_MEANING: Record<Status, string> = {
  Live: 'Works today on Robinhood Chain mainnet with your own wallet.',
  'Launching soon': 'Built. Opens when its Omega contracts are deployed.',
  'Coming soon': 'Opens after the remaining steps, such as a deployment or a store release.',
};
