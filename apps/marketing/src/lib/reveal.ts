import { useEffect } from 'react';

/**
 * Scroll reveals (`.rv`, `.rv-soft`, `.rv-stagger`) are CSS scroll-driven animations where the browser supports
 * `animation-timeline: view()`. Elsewhere this hook marks html.rv-io and adds `.is-in` with one IntersectionObserver,
 * so the same reveal plays. Nothing runs when motion is off: the content is simply there.
 */
export function useRevealFallback(motion: boolean) {
  useEffect(() => {
    const html = document.documentElement;
    if (!motion || typeof IntersectionObserver === 'undefined' || (window.CSS?.supports?.('animation-timeline: view()') ?? false)) {
      html.classList.remove('rv-io');
      return;
    }
    html.classList.add('rv-io');
    const io = new IntersectionObserver((es) => {
      for (const e of es) if (e.isIntersecting) { e.target.classList.add('is-in'); io.unobserve(e.target); }
    }, { rootMargin: '0px 0px -8% 0px' });
    const seen = new WeakSet<Element>();
    const scan = () => document.querySelectorAll('.rv, .rv-soft, .rv-stagger').forEach((el) => { if (!seen.has(el)) { seen.add(el); io.observe(el); } });
    scan();
    let raf = 0;
    const mo = new MutationObserver(() => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; scan(); }); });
    mo.observe(document.getElementById('root') ?? document.body, { childList: true, subtree: true });
    return () => { io.disconnect(); mo.disconnect(); cancelAnimationFrame(raf); html.classList.remove('rv-io'); };
  }, [motion]);
}
