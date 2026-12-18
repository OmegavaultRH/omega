import type { ReactNode } from 'react';

/** A vitrine: museum label on the left, the playable object on the right. Always labelled SIMULATION. */
export function Exhibit({ id, no, name, what, learn, finished, children }: { id: string; no: string; name: string; what: string; learn: string; finished: boolean; children: ReactNode }) {
  return (
    <section id={id} className="exhibit" aria-labelledby={`${id}-h`}>
      <aside className="ex-label">
        <p className="micro ex-no">{no}</p>
        <h2 id={`${id}-h`} className="display ex-name">{name}</h2>
        <span className="sim-stamp">Simulation · isolated</span>
        <p className="ex-what">{what}</p>
        <p className="ex-learn"><span className="micro">You will see</span>{learn}</p>
        <p className="micro ex-done" aria-live="polite">{finished ? '■ Finished on this device' : '□ Not finished'}</p>
      </aside>
      <div className="ex-object">{children}</div>
    </section>
  );
}
