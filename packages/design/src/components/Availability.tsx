import { AVAILABILITY_LABELS, type AvailabilityLabel } from '@omega/domain/maturity';
import { cx } from './util.ts';

export { AVAILABILITY_LABELS, type AvailabilityLabel };

/** CSS-safe slug per registry label (`om-avail--live`, …). The label itself is printed unchanged. */
export const AVAILABILITY_KIND: Record<AvailabilityLabel, 'live' | 'launching-soon' | 'coming-soon'> = {
  Live: 'live',
  'Launching soon': 'launching-soon',
  'Coming soon': 'coming-soon',
};

export interface AvailabilityProps {
  /** A registry label from `@omega/domain/maturity` (`FeatureEntry.availability`). Nothing else can be printed. */
  label: AvailabilityLabel;
  /** Printed before the label, e.g. a feature name: "Vaults · Launching soon". */
  prefix?: string;
  /** Tooltip / accessible description, usually `FeatureEntry.availabilityText`. */
  title?: string;
  size?: 'sm' | 'md';
  className?: string;
}

/**
 * Feature availability stamp. Prints only the three registry labels, with the Stamp grammar as the mark:
 * Live = solid ink (works today on mainnet) · Launching soon = hatch (built, ships with its contract deployment) ·
 * Coming soon = dashed (ships with a later release step). No amber (that is for numbered findings) and no green.
 * Visually identical to the marketing site's `.avail[data-a]` stamp, so marketing can switch without a change.
 */
export function Availability({ label, prefix, title, size = 'md', className }: AvailabilityProps) {
  return (
    <span className={cx('om-avail', `om-avail--${AVAILABILITY_KIND[label]}`, size === 'sm' && 'om-avail--sm', className)} data-a={label} title={title}>
      {prefix ? `${prefix} · ` : ''}
      {label}
    </span>
  );
}
