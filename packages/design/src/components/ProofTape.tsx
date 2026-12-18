import { cx } from './util.ts';

export type TapeStage = 'final' | 'pending' | 'unknown' | 'finding' | 'info';

export interface TapeEvent {
  id: string;
  /** Printed time ("14:02") or '—' when unknown. */
  time: string;
  label: string;
  stage: TapeStage;
  block?: string;
  href?: string;
  linkLabel?: string;
  /** For `finding`: the marker number. */
  finding?: number;
}

export interface ProofTapeProps {
  events: readonly TapeEvent[];
  title?: string;
  /** Printed at the right of the header, e.g. "NEWEST LAST · DEMO TIMES". */
  meta?: string;
  /** Mark the newest row as freshly printed (one-time print reveal; removed under reduced motion). */
  printNewest?: boolean;
  emptyText?: string;
  className?: string;
}

const STAGE_WORD: Record<TapeStage, string> = {
  final: 'Confirmed',
  pending: 'Waiting to confirm',
  unknown: 'Unknown',
  finding: 'Warning',
  info: 'Saved',
};

const numbered = (e: TapeEvent): boolean => e.stage === 'finding' && e.finding !== undefined;

/**
 * Stage mark per row. Amber is reserved for numbered findings: a `finding` row without a `finding` number
 * (e.g. a rejection printed in a demo) gets the ink outline mark, and its label carries the meaning.
 */
export function tapeMark(e: Pick<TapeEvent, 'stage' | 'finding'>): 'ink' | 'hatch' | 'dotted' | 'signal' | 'outline' {
  switch (e.stage) {
    case 'final':
      return 'ink';
    case 'pending':
      return 'hatch';
    case 'unknown':
      return 'dotted';
    case 'finding':
      return e.finding !== undefined ? 'signal' : 'outline';
    default:
      return 'outline';
  }
}

/** Event log printed line by line, newest last. Stage stamp: ink ■ final · hatched ▨ pending · dotted ⬚ unknown. */
export function ProofTape({ events, title = 'Activity log', meta, printNewest, emptyText = 'Nothing here yet.', className }: ProofTapeProps) {
  return (
    <section className={cx('om-tape', className)} aria-label={title}>
      <header className="om-tape__h">
        <span>{title}</span>
        {meta ? <span>{meta}</span> : null}
      </header>
      {events.length === 0 ? (
        <p className="om-tape__empty">{emptyText}</p>
      ) : (
        <ol className="om-tape__list">
          {events.map((e, i) => (
            <li key={e.id} className={cx('om-tape__row', `is-${e.stage}`, printNewest && i === events.length - 1 && 'is-new')}>
              <time className="om-tape__time">{e.time}</time>
              <span className="om-tape__label">
                {/* The " · " separates the numbered badge from the text; it is never printed on its own. */}
                {numbered(e) ? (
                  <>
                    <b className="om-tape__finding">Warning {String(e.finding).padStart(2, '0')}</b>
                    {' · '}
                  </>
                ) : null}
                {e.label}
                {e.block ? <span className="om-tape__block"> · block {e.block}</span> : null}
                {e.href ? (
                  <>
                    {' '}
                    <a className="om-link" href={e.href} target="_blank" rel="noreferrer noopener">
                      {e.linkLabel ?? 'Explorer'}
                    </a>
                  </>
                ) : null}
              </span>
              <span className={cx('om-tape__stamp', `om-cell--${tapeMark(e)}`)} role="img" aria-label={numbered(e) ? `${STAGE_WORD.finding} ${e.finding}` : STAGE_WORD[e.stage]} />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
