import { GlassBackdrop } from '@omega/design/glass';

/**
 * The page's background, back to front: the shared Omega Glass field (light pools, fine grid, the Ω watermark), then
 * three large glass panes that drift at different speeds as the page scrolls (parallax), then a slow light band.
 * Decorative only (aria-hidden). The drift is a CSS scroll-driven animation (styles/motion.css): no scroll listener,
 * and nothing moves under reduced motion.
 */
export function Field() {
  return (
    <>
      <GlassBackdrop />
      <div className="mk-panes" aria-hidden="true">
        <i className="mk-pane mk-pane--a" />
        <i className="mk-pane mk-pane--b" />
        <i className="mk-pane mk-pane--c" />
        <i className="mk-aurora" />
      </div>
    </>
  );
}
