import { cx } from './util.ts';

export interface MissionItem {
  id: string;
  label: string;
  done: boolean;
  /** How completion was established. Printed next to done items. */
  verification?: 'on-chain' | 'local' | 'self-reported';
  /** Opens the step. */
  onOpen?: () => void;
}

export interface MissionListProps {
  title: string;
  items: readonly MissionItem[];
  /** e.g. "Describes setup, not safety." */
  caveat?: string;
  className?: string;
  /** Heading level for the title, to fit the page outline. Default 3. */
  headingLevel?: 2 | 3 | 4;
}

/** Factual setup checklist ("3 of 5 set up"). Not a score, no streaks, no rewards. */
export function MissionList({ title, items, caveat = 'Describes setup steps completed, not how safe your assets are.', className, headingLevel = 3 }: MissionListProps) {
  const H = `h${headingLevel}` as 'h3';
  const done = items.filter((i) => i.done).length;
  return (
    <section className={cx('om-missions', className)} aria-label={title}>
      <header className="om-missions__h">
        <H className="om-missions__title">{title}</H>
        <span className="om-missions__count om-data">
          {done} of {items.length} set up
        </span>
      </header>
      <div className="om-missions__bar" aria-hidden="true">
        {items.map((i) => (
          <span key={i.id} className={i.done ? 'om-cell--ink' : 'om-cell--outline'} />
        ))}
      </div>
      <ol className="om-missions__list">
        {items.map((i, n) => (
          <li key={i.id} className={cx('om-missions__item', i.done && 'is-done')}>
            <span className="om-missions__n om-data">{String(n + 1).padStart(2, '0')}</span>
            <span className={cx('om-missions__box', i.done ? 'om-cell--ink' : 'om-cell--outline')} aria-hidden="true" />
            {i.onOpen ? (
              <button type="button" className="om-missions__label om-linkbtn" onClick={i.onOpen}>
                {i.label}
              </button>
            ) : (
              <span className="om-missions__label">{i.label}</span>
            )}
            <span className="om-missions__state om-micro">{i.done ? `Done${i.verification ? ' · ' + i.verification : ''}` : 'Not set up'}</span>
          </li>
        ))}
      </ol>
      {caveat ? <p className="om-missions__caveat">{caveat}</p> : null}
    </section>
  );
}
