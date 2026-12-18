import type { ReactNode } from 'react';

interface Props { id: string; no: string; kicker: string; title: ReactNode; lede?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }

/**
 * A chapter of the home page. Its head rises into place as it scrolls in, and the large chapter number drifts behind
 * it on its own (slower) layer. Both are CSS scroll-driven animations (`.rv`, `.ch-no`; see styles/motion.css): no
 * scroll listener, nothing at all under reduced motion.
 */
export function Chapter({ id, no, kicker, title, lede, aside, children, className }: Props) {
  return (
    <section id={id} className={`chapter ${className ?? ''}`} aria-labelledby={`${id}-h`}>
      <span className="ch-no" aria-hidden="true">{no}</span>
      <header className="chapter-head page">
        <div className="kicker rv"><span className="micro kicker-tag"><i aria-hidden="true" />Nº {no} · {kicker}</span>{aside ? <span className="micro muted">{aside}</span> : null}</div>
        <h2 id={`${id}-h`} className="display chapter-title rv">{title}</h2>
        {lede ? <div className="lede chapter-lede rv">{lede}</div> : null}
      </header>
      <div className="room rv-soft">{children}</div>
    </section>
  );
}
